import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { readSetting, requireSetting } from "./database-config";
import { forTenant } from "../src/tenant-db";
import { embedTexts, REAL_EMBEDDING_MODEL, type EmbeddingModelRunner } from "../src/embeddings";
import { splitPolicyRules, type PolicyRule } from "../src/retrieval";

type Company = {
  readonly name: "shared" | "enterprise";
  readonly orgId: string;
};

type CompanySlot = Company & { readonly connectionString: string };

type LoadedPolicy = {
  documentId: string;
  sourceFile: string;
  title: string;
  content: string;
  rules: PolicyRule[];
};

type ProductRow = {
  product_id: string;
  description: string;
};

type Options = {
  production: boolean;
  dryRun: boolean;
  sharedOrgId?: string;
  enterpriseOrgId?: string;
};

const MAX_EMBEDDING_BATCH = 100;

function parseOptions(argv: string[]): Options {
  const options: Options = { production: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--production") {
      options.production = true;
      continue;
    }
    if (argument === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (argument === "--shared-org" || argument === "--enterprise-org") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`Pass a company ID after ${argument}.`);
      if (argument === "--shared-org") options.sharedOrgId = value;
      else options.enterpriseOrgId = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown option ${argument}. Use --production, --dry-run, --shared-org <id> or --enterprise-org <id>.`);
  }
  return options;
}

function validOrgId(value: string, source: string): string {
  const orgId = value.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) {
    throw new Error(`${source} must be a company ID of letters, digits, hyphens or underscores.`);
  }
  return orgId;
}

async function companyId(name: "shared" | "enterprise", fromFlag: string | undefined): Promise<string> {
  if (fromFlag) return validOrgId(fromFlag, `--${name}-org`);
  const configured = (await readSetting(`EMBED_${name.toUpperCase()}_ORG_ID`)) || "demo-stockroom";
  return validOrgId(configured, `EMBED_${name.toUpperCase()}_ORG_ID`);
}

async function readPolicies(company: Company): Promise<LoadedPolicy[]> {
  const directory = fileURLToPath(new URL(`../fixtures/policies/${company.name}/`, import.meta.url));
  const files = (await readdir(directory)).filter((file) => file.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`No policy documents found in fixtures/policies/${company.name}/.`);

  const documents: LoadedPolicy[] = [];
  for (const file of files) {
    const documentId = basename(file, ".md");
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(documentId)) {
      throw new Error(`The file ${file} must use a lowercase document ID such as "credit-terms.md".`);
    }
    const content = await readFile(join(directory, file), "utf8");
    const parsed = splitPolicyRules(content);
    documents.push({
      documentId,
      sourceFile: `fixtures/policies/${company.name}/${file}`,
      content,
      ...parsed,
    });
  }
  return documents;
}

async function embedMany(runner: EmbeddingModelRunner, texts: string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let index = 0; index < texts.length; index += MAX_EMBEDDING_BATCH) {
    vectors.push(...await embedTexts(runner, texts.slice(index, index + MAX_EMBEDDING_BATCH)));
  }
  return vectors;
}

/**
 * A Workers AI client for this machine. The token is read from the git-ignored
 * .migration.vars, and is named WORKERS_AI_API_TOKEN so Wrangler never picks it
 * up for a deploy.
 */
function workersAiRunner(accountId: string, token: string): EmbeddingModelRunner {
  return {
    async run(model, input) {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      const body = await response.json().catch(() => null) as
        | { result?: unknown; success?: boolean; errors?: Array<{ message?: string }> }
        | null;
      if (!response.ok || !body || body.success === false) {
        const detail = body?.errors?.map((error) => error.message).filter(Boolean).join("; ") || `HTTP ${response.status}`;
        throw new Error(`Workers AI request for ${model} failed: ${detail}`);
      }
      return body.result;
    },
  };
}

async function loadCompany(
  slot: CompanySlot,
  documents: LoadedPolicy[],
  runner: EmbeddingModelRunner,
  model: string,
): Promise<void> {
  const client = new Client({ connectionString: slot.connectionString });
  client.on("error", () => console.error(`${slot.name} database connection reported an error.`));
  await client.connect();
  try {
    // Embed before the transaction: no network call should hold a database
    // transaction open while other requests wait.
    const embeddedDocuments: Array<LoadedPolicy & { vectors: number[][] }> = [];
    for (const document of documents) {
      const vectors = await embedMany(runner, document.rules.map((rule) => rule.content));
      embeddedDocuments.push({ ...document, vectors });
    }

    const products = await forTenant({ client, orgId: slot.orgId }, (tx) =>
      tx.query<ProductRow>(
        `SELECT product_id::text AS product_id, description
           FROM public.products
          WHERE org_id = $1 AND description IS NOT NULL AND btrim(description) <> ''
          ORDER BY product_id`,
        [slot.orgId],
      ));
    const productVectors = await embedMany(runner, products.rows.map((product) => product.description));

    await forTenant({ client, orgId: slot.orgId }, async (tx) => {
      for (const document of embeddedDocuments) {
        const saved = await tx.query<{ version: number }>(
          `INSERT INTO public.policy_documents
             (org_id, document_id, title, source_file, content, version, updated_at)
           VALUES ($1, $2, $3, $4, $5, 1, now())
           ON CONFLICT (org_id, document_id) DO UPDATE SET
             title = EXCLUDED.title,
             source_file = EXCLUDED.source_file,
             content = EXCLUDED.content,
             version = CASE
               WHEN public.policy_documents.content IS DISTINCT FROM EXCLUDED.content
               THEN public.policy_documents.version + 1
               ELSE public.policy_documents.version
             END,
             updated_at = CASE
               WHEN public.policy_documents.content IS DISTINCT FROM EXCLUDED.content
               THEN now()
               ELSE public.policy_documents.updated_at
             END
           RETURNING version`,
          [slot.orgId, document.documentId, document.title, document.sourceFile, document.content],
        );
        const version = saved.rows[0]?.version;
        if (!version) throw new Error(`The document ${document.documentId} was not saved.`);

        await tx.query(
          "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
          [slot.orgId, document.documentId],
        );
        for (const [index, rule] of document.rules.entries()) {
          await tx.query(
            `INSERT INTO public.policy_passages
               (org_id, document_id, line, content, embedding, embedding_model, updated_at)
             VALUES ($1, $2, $3, $4, $5::vector, $6, now())`,
            [slot.orgId, document.documentId, rule.line, rule.content, JSON.stringify(document.vectors[index]), model],
          );
        }
        console.log(`${slot.name}/${document.documentId}: version ${version}, ${document.rules.length} passages`);
      }

      for (const [index, product] of products.rows.entries()) {
        await tx.query(
          `UPDATE public.products
              SET description_embedding = $3::vector,
                  description_embedding_model = $4
            WHERE org_id = $1 AND product_id = $2::bigint`,
          [slot.orgId, product.product_id, JSON.stringify(productVectors[index]), model],
        );
      }
    });

    console.log(`${slot.name}: ${embeddedDocuments.length} documents and ${products.rows.length} product descriptions embedded with ${model}.`);
  } finally {
    await client.end();
  }
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const sharedOrgId = await companyId("shared", options.sharedOrgId);
  const enterpriseOrgId = await companyId("enterprise", options.enterpriseOrgId);
  const companies: Company[] = [
    { name: "shared", orgId: sharedOrgId },
    { name: "enterprise", orgId: enterpriseOrgId },
  ];

  if (options.dryRun) {
    for (const company of companies) {
      const documents = await readPolicies(company);
      console.log(`${company.name} (${company.orgId}): ${documents.length} documents, no database or model call`);
      for (const document of documents) {
        console.log(`  ${document.documentId}: ${document.rules.length} rules on lines ${document.rules.map((rule) => rule.line).join(", ")}`);
      }
    }
    return;
  }

  const slots: CompanySlot[] = [
    {
      ...companies[0]!,
      connectionString: options.production
        ? await requireSetting("PRODUCTION_DATABASE_URL")
        : await requireSetting("DATABASE_URL"),
    },
    {
      ...companies[1]!,
      connectionString: options.production
        ? await requireSetting("PRODUCTION_DATABASE_URL_HYPERDRIVE_ENTERPRISE_STOCKROOM")
        : await requireSetting("DATABASE_URL_HYPERDRIVE_ENTERPRISE_STOCKROOM"),
    },
  ];

  const accountId = await requireSetting("CLOUDFLARE_ACCOUNT_ID");
  const token = await requireSetting("WORKERS_AI_API_TOKEN");
  const runner = workersAiRunner(accountId, token);

  for (const slot of slots) {
    const documents = await readPolicies(slot);
    await loadCompany(slot, documents, runner, REAL_EMBEDDING_MODEL);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "The policy embed run failed.");
    process.exitCode = 1;
  });
}
