import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { readSetting, requireSetting } from "./database-config";
import { workersAiRunner } from "./workers-ai-runner";
import { createEmbedder, type Embedder } from "../src/embeddings";
import {
  findProducts,
  findProductsByMeaning,
  policySimilarityThreshold,
  searchProductsByWords,
  searchPolicyPassages,
} from "../src/retrieval";
import { forTenant } from "../src/tenant-db";

type CompanySlot = "shared" | "enterprise";

type Expectation = "abstain" | { documentId: string; line: number };

type Question = {
  id: string;
  company: CompanySlot;
  question: string;
  expect: Expectation;
};

type ProductQuestion = {
  id: string;
  company: CompanySlot;
  question: string;
  expectSku: string;
};

type EvalSet = {
  questions: Question[];
  products: ProductQuestion[];
};

type Options = {
  model: "bge-m3" | "test";
  threshold?: number;
  gate: boolean;
  minFound: number;
  minAbstained: number;
  minProductHits: number;
  sharedOrgId: string;
  enterpriseOrgId: string;
  sharedConnectionString: string;
  enterpriseConnectionString: string;
};

/** Below this similarity the search reports nothing, so the eval never uses it. */
const NO_THRESHOLD = -1;

function numberArg(argv: string[], name: string): number | undefined {
  const raw = argv.find((entry) => entry.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number, for example --${name}=10.`);
  return value;
}

function stringArg(argv: string[], name: string): string | undefined {
  return argv.find((entry) => entry.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function parseOptions(argv: string[]): Promise<Options> {
  const model = stringArg(argv, "model") ?? "test";
  if (model !== "bge-m3" && model !== "test") {
    throw new Error(`Unknown --model=${model}. Use test or bge-m3.`);
  }
  const threshold = numberArg(argv, "threshold");
  if (threshold !== undefined && (threshold < -1 || threshold > 1)) {
    throw new Error("--threshold must be between -1 and 1.");
  }

  return {
    model,
    threshold,
    gate: argv.includes("--gate"),
    minFound: numberArg(argv, "min-found") ?? 10,
    minAbstained: numberArg(argv, "min-abstained") ?? 2,
    minProductHits: numberArg(argv, "min-product-hits") ?? 3,
    sharedOrgId: stringArg(argv, "shared-org")
      ?? await setting("EVAL_SHARED_ORG_ID", "EMBED_SHARED_ORG_ID") ?? "demo-stockroom",
    enterpriseOrgId: stringArg(argv, "enterprise-org")
      ?? await setting("EVAL_ENTERPRISE_ORG_ID", "EMBED_ENTERPRISE_ORG_ID") ?? "demo-stockroom",
    sharedConnectionString: stringArg(argv, "shared-db") ?? await requireSetting("DATABASE_URL"),
    enterpriseConnectionString: stringArg(argv, "enterprise-db")
      ?? await requireSetting("DATABASE_URL_HYPERDRIVE_ENTERPRISE_STOCKROOM"),
  };
}

/** Reads the first setting found in the environment or the git-ignored vars file. */
async function setting(...names: string[]): Promise<string | undefined> {
  for (const name of names) {
    const value = await readSetting(name);
    if (value) return value;
  }
  return undefined;
}

async function makeEmbedder(model: "bge-m3" | "test"): Promise<Embedder> {
  if (model === "test") return createEmbedder(undefined, "test");
  // The real model is only used in a measured run on this machine; CI never
  // needs a token because it uses the test embedder.
  const accountId = await requireSetting("CLOUDFLARE_ACCOUNT_ID");
  const token = await requireSetting("WORKERS_AI_API_TOKEN");
  return createEmbedder(workersAiRunner(accountId, token), "bge-m3");
}

type PolicyRow = {
  id: string;
  company: CompanySlot;
  expect: string;
  nearest: string;
  top: string;
  found: boolean;
  abstained: boolean;
};

type ProductRow = {
  id: string;
  expect: string;
  meaning: string;
  words: string;
  hybrid: string;
};

function expectationKey(expect: Expectation): string {
  return expect === "abstain" ? "abstain" : `${expect.documentId}:${expect.line}`;
}

/** "discounts:3" when the expected passage was inside the top three. */
function hitKey(passages: Array<{ documentId: string; line: number }>): string {
  return passages.map((passage) => `${passage.documentId}:${passage.line}`).join(" | ") || "(none)";
}

function hit(passages: Array<{ documentId: string; line: number }>, expect: Expectation): boolean {
  return expect !== "abstain"
    && passages.some((passage) => passage.documentId === expect.documentId && passage.line === expect.line);
}

function skuHit(matches: Array<{ sku: string }>, expectSku: string): boolean {
  return matches.some((match) => match.sku === expectSku);
}

function mark(found: boolean): string {
  return found ? "yes" : "NO";
}

async function main() {
  const options = await parseOptions(process.argv.slice(2));
  const embedder = await makeEmbedder(options.model);
  const threshold = options.threshold ?? policySimilarityThreshold(embedder.model);

  const evalSet = JSON.parse(await readFile(new URL("../evals/retrieval.json", import.meta.url), "utf8")) as EvalSet;
  const clients: Record<CompanySlot, Client> = {
    shared: new Client({ connectionString: options.sharedConnectionString }),
    enterprise: new Client({ connectionString: options.enterpriseConnectionString }),
  };
  await clients.shared.connect();
  await clients.enterprise.connect();

  try {
    // Fail with a clear message instead of a table of abstains when the
    // passages were embedded with a different model than this run.
    for (const slot of ["shared", "enterprise"] as const) {
      const orgId = slot === "shared" ? options.sharedOrgId : options.enterpriseOrgId;
      const stored = await forTenant({ orgId, client: clients[slot] }, (tx) =>
        tx.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.policy_passages WHERE org_id = $1 AND embedding_model = $2",
          [orgId, embedder.model],
        ));
      if (Number(stored.rows[0]?.count ?? 0) === 0) {
        throw new Error(
          `The ${slot} company has no ${embedder.model} passages. Run \`npm run embed\` with EMBEDDINGS=${options.model} first.`,
        );
      }
    }

    const policyRows: PolicyRow[] = [];
    for (const item of evalSet.questions) {
      const orgId = item.company === "shared" ? options.sharedOrgId : options.enterpriseOrgId;
      const client = clients[item.company];
      const [vector] = await embedder.embed([item.question]);
      if (!vector) throw new Error(`Could not embed the question ${item.id}.`);

      // Two runs per question: the nearest passage whatever the threshold, to
      // see how far from the line the answer sits, and the search as the tool
      // runs it, to see whether it answers or abstains.
      const nearest = await forTenant({ orgId, client }, (tx) =>
        searchPolicyPassages(tx, orgId, vector, embedder.model, NO_THRESHOLD));
      const answered = await forTenant({ orgId, client }, (tx) =>
        searchPolicyPassages(tx, orgId, vector, embedder.model, threshold));

      policyRows.push({
        id: item.id,
        company: item.company,
        expect: expectationKey(item.expect),
        nearest: nearest.passages[0] ? `${nearest.passages[0].similarity.toFixed(3)} ${nearest.passages[0].documentId}:${nearest.passages[0].line}` : "(none)",
        top: hitKey(answered.passages),
        found: item.expect === "abstain" ? !answered.abstained : hit(answered.passages, item.expect),
        abstained: answered.abstained,
      });
    }

    console.log(`\nPolicy questions — model ${embedder.model}, threshold ${threshold.toFixed(2)}\n`);
    console.table(policyRows.map((row) => ({
      id: row.id,
      company: row.company,
      expect: row.expect,
      nearest: row.nearest,
      top: row.top,
      found: row.found,
      abstained: row.abstained,
    })));

    const answerable = policyRows.filter((row) => row.expect !== "abstain");
    const offTopic = policyRows.filter((row) => row.expect === "abstain");
    const foundCount = answerable.filter((row) => row.found).length;
    const abstainCount = offTopic.filter((row) => row.abstained).length;
    console.log(`Found in the top three: ${foundCount}/${answerable.length}`);
    console.log(`Correct abstentions: ${abstainCount}/${offTopic.length}`);

    const productRows: ProductRow[] = [];
    for (const item of evalSet.products) {
      const orgId = item.company === "shared" ? options.sharedOrgId : options.enterpriseOrgId;
      const client = clients[item.company];
      const [vector] = await embedder.embed([item.question]);
      if (!vector) throw new Error(`Could not embed the question ${item.id}.`);

      const byMeaning = await forTenant({ orgId, client }, (tx) =>
        findProductsByMeaning(tx, orgId, vector, embedder.model, 5));
      const byWords = await forTenant({ orgId, client }, (tx) =>
        searchProductsByWords(tx, orgId, item.question, 5));
      const hybrid = await forTenant({ orgId, client }, (tx) =>
        findProducts(tx, orgId, vector, embedder.model, item.question, 5));

      productRows.push({
        id: item.id,
        expect: item.expectSku,
        meaning: mark(skuHit(byMeaning.matches, item.expectSku)),
        words: mark(skuHit(byWords.matches, item.expectSku)),
        hybrid: mark(skuHit(hybrid.matches, item.expectSku)),
      });
    }

    console.log("\nProduct-code questions — the expected SKU inside the top five\n");
    console.table(productRows);
    const hybridHits = productRows.filter((row) => row.hybrid === "yes").length;
    const meaningHits = productRows.filter((row) => row.meaning === "yes").length;
    const wordHits = productRows.filter((row) => row.words === "yes").length;
    console.log(`Search by meaning: ${meaningHits}/${productRows.length} · search by words: ${wordHits}/${productRows.length} · hybrid: ${hybridHits}/${productRows.length}`);

    if (!options.gate) return;

    const failures: string[] = [];
    if (foundCount < options.minFound) {
      failures.push(`found in the top three is ${foundCount}/${answerable.length}, below the gate of ${options.minFound}`);
    }
    if (abstainCount < options.minAbstained) {
      failures.push(`correct abstentions are ${abstainCount}/${offTopic.length}, below the gate of ${options.minAbstained}`);
    }
    if (hybridHits < options.minProductHits) {
      failures.push(`hybrid product hits are ${hybridHits}/${productRows.length}, below the gate of ${options.minProductHits}`);
    }
    if (failures.length > 0) {
      throw new Error(`Retrieval got worse: ${failures.join("; ")}.`);
    }
    console.log("\nGate passed.");
  } finally {
    await clients.shared.end().catch(() => undefined);
    await clients.enterprise.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The retrieval eval failed.");
  process.exitCode = 1;
});
