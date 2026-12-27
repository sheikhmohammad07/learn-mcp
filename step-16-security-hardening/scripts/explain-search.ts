/**
 * Show the plan PostgreSQL chooses for the two searches, at the current data
 * size and, optionally, at a synthetic size.
 *
 * It runs the exact SQL the tools run (imported from src/retrieval.ts), as the
 * least-privileged connector role with the company set, so row-level security
 * is part of the plan as it is in production. The owner connection only sets
 * up the synthetic rows, runs ANALYZE and vacuums them away again.
 */

import { Client } from "pg";
import { readSetting, requireSetting } from "./database-config";
import { connectorRoleName } from "./connector-role";
import { EMBEDDING_DIMENSIONS, REAL_EMBEDDING_MODEL } from "../src/embeddings";
import {
  POLICY_RESULT_LIMIT,
  POLICY_SEARCH_SQL,
  policySimilarityThreshold,
  PRODUCT_SEARCH_SQL,
  productSimilarityThreshold,
} from "../src/retrieval";

type Options = {
  rows: number;
  database: string;
  orgId: string;
};

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Total Time"?: number;
  Plans?: PlanNode[];
};

type Explained = {
  timeMs: number;
  rows: number;
  nodeTypes: string[];
  indexNames: string[];
  usesHnsw: boolean;
  plan: PlanNode;
};

/** The document id of the synthetic rows, so any leftovers are easy to remove. */
const BENCHMARK_DOCUMENT_ID = "explain-bench";

function parseOptions(argv: string[]): Options {
  const numberArg = argv.find((entry) => entry.startsWith("--rows="))?.slice("--rows=".length);
  const rows = numberArg === undefined ? 10_000 : Number(numberArg);
  if (!Number.isInteger(rows) || rows < 0) {
    throw new Error("--rows must be a whole number of synthetic passages, or 0 for the current data only.");
  }
  return {
    rows,
    database: argv.find((entry) => entry.startsWith("--database="))?.slice("--database=".length) ?? "DATABASE_URL",
    orgId: argv.find((entry) => entry.startsWith("--org="))?.slice("--org=".length) ?? "",
  };
}

/**
 * The connector's connection string, built from the owner's URL and the
 * connector password. Neon has no superuser, so the owner cannot `SET ROLE`
 * the connector; connecting as the connector is also closer to production.
 */
async function connectorConnectionString(databaseSetting: string): Promise<string | undefined> {
  // DATABASE_URL → "", DATABASE_URL_HYPERDRIVE_ENTERPRISE_STOCKROOM → "_HYPERDRIVE_..."
  const suffix = databaseSetting.replace(/^PRODUCTION_/, "").replace(/^DATABASE_URL/, "");
  if (databaseSetting.startsWith("PRODUCTION_")) {
    return readSetting(`PRODUCTION_CONNECTOR_URL${suffix}`);
  }
  const password = await readSetting(`CONNECTOR_DATABASE_PASSWORD${suffix}`);
  if (!password) return undefined;
  const ownerUrl = new URL(await requireSetting(databaseSetting));
  ownerUrl.username = connectorRoleName;
  ownerUrl.password = password;
  return ownerUrl.toString();
}

/**
 * Run a function on the reader connection inside a transaction that carries the
 * company and pgvector's iterative scan, then roll the transaction back. This
 * is the setting the tool's request makes; `SET LOCAL` needs a transaction.
 */
async function withTenant<T>(client: Client, orgId: string, run: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
    return await run();
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

/**
 * A deterministic vector with a strong shared direction, so synthetic rows sit
 * in a realistic similarity band instead of pointing in random directions.
 * The same formula runs in SQL below; the seed is the row number.
 */
function benchmarkVector(seed: number): number[] {
  return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, index) =>
    1 + 0.5 * ((seed * 1_103_515_245 + index * 12_345) % 1000) / 1000,
  );
}

async function explain(
  client: Client,
  sql: string,
  params: unknown[],
): Promise<Explained> {
  const result = await client.query<{ "QUERY PLAN": Array<{ Plan: PlanNode; "Execution Time": number }> }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
    params,
  );
  const plan = result.rows[0]?.["QUERY PLAN"]?.[0];
  if (!plan) throw new Error("PostgreSQL returned no plan.");
  const nodeTypes: string[] = [];
  const indexNames: string[] = [];
  const walk = (node: PlanNode) => {
    nodeTypes.push(node["Node Type"]);
    if (node["Index Name"]) indexNames.push(node["Index Name"]);
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(plan.Plan);
  return {
    timeMs: plan["Execution Time"],
    rows: plan.Plan["Actual Rows"] ?? 0,
    nodeTypes,
    indexNames,
    // A bitmap scan of the primary key is not the vector index, so look for an
    // HNSW index by name rather than for any index at all.
    usesHnsw: indexNames.some((name) => name.endsWith("_hnsw")),
    plan: plan.Plan,
  };
}

/** A one-line plan tree: node, relation, rows and time. */
function formatPlan(node: PlanNode, depth = 0): string {
  const relation = node["Relation Name"] ?? node["Index Name"] ?? "";
  const rows = node["Actual Rows"] ?? 0;
  const time = (node["Actual Total Time"] ?? 0).toFixed(2);
  const line = `${"  ".repeat(depth)}${node["Node Type"]}${relation ? ` on ${relation}` : ""} (${rows} rows, ${time} ms)`;
  return [line, ...(node.Plans ?? []).map((child) => formatPlan(child, depth + 1))].join("\n");
}

function describe(explained: Explained): string {
  return `${explained.usesHnsw ? "vector index" : "no vector index"} · ${explained.timeMs.toFixed(2)} ms · ${explained.rows} rows`;
}

async function tableSizes(client: Client): Promise<{ heap: number; index: number }> {
  const result = await client.query<{ heap: string; index: string }>(
    `SELECT pg_table_size('public.policy_passages')::text AS heap,
            pg_relation_size('public.policy_passages_embedding_hnsw')::text AS index`,
  );
  return { heap: Number(result.rows[0]?.heap ?? 0), index: Number(result.rows[0]?.index ?? 0) };
}

/** Remove the synthetic rows, including any left behind by an interrupted run. */
async function removeBenchmark(client: Client, orgId: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
      [orgId, BENCHMARK_DOCUMENT_ID],
    );
    await client.query(
      "DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2",
      [orgId, BENCHMARK_DOCUMENT_ID],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function kilobytes(bytes: number): string {
  return `${(bytes / 1024).toFixed(2)} kB`;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const ownerUrl = await requireSetting(options.database);
  const owner = new Client({ connectionString: ownerUrl });
  owner.on("error", () => console.error("Explain connection reported an error."));
  await owner.connect();

  const connectorUrl = await connectorConnectionString(options.database);
  const reader = connectorUrl ? new Client({ connectionString: connectorUrl }) : owner;
  if (reader !== owner) {
    reader.on("error", () => console.error("Explain connection reported an error."));
    await reader.connect();
  }

  try {
    const version = await owner.query<{ version: string }>("SELECT version() AS version");
    const index = await owner.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'policy_passages_embedding_hnsw'",
    );
    if (index.rows.length === 0) {
      throw new Error("The HNSW index is missing. Run `npm run db:migrate` first.");
    }

    const orgId = options.orgId || await readSetting("EMBED_SHARED_ORG_ID") || "demo-stockroom";
    const modelRow = await owner.query<{ model: string }>(
      `SELECT embedding_model AS model FROM public.policy_passages
        WHERE org_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`,
      [orgId],
    );
    const model = modelRow.rows[0]?.model ?? REAL_EMBEDDING_MODEL;
    const policyThreshold = policySimilarityThreshold(model);
    const productThreshold = productSimilarityThreshold(model);
    const vector = JSON.stringify(benchmarkVector(1));

    console.log(version.rows[0]?.version ?? "PostgreSQL");
    console.log(`Company ${orgId} · model ${model}`);
    console.log(reader === owner
      ? "Plans run as the database owner; add CONNECTOR_DATABASE_PASSWORD to see them as the connector.\n"
      : `Plans run as ${connectorRoleName}, the role the Worker uses.\n`);

    // 1. The real data.
    const counts = await owner.query<{ passages: string; products: string }>(
      `SELECT (SELECT count(*)::text FROM public.policy_passages WHERE org_id = $1) AS passages,
              (SELECT count(*)::text FROM public.products WHERE org_id = $1 AND description_embedding_model = $2) AS products`,
      [orgId, model],
    );
    console.log(`At the current size: ${counts.rows[0]?.passages ?? 0} policy passages, ${counts.rows[0]?.products ?? 0} product descriptions`);

    const policy = await withTenant(reader, orgId, () =>
      explain(reader, POLICY_SEARCH_SQL, [orgId, vector, model, policyThreshold]));
    console.log(`\nPolicy search: ${describe(policy)}`);
    console.log(formatPlan(policy.plan));

    const product = await withTenant(reader, orgId, () =>
      explain(reader, PRODUCT_SEARCH_SQL, [orgId, vector, model, productThreshold, 5]));
    console.log(`\nProduct search: ${describe(product)}`);
    console.log(formatPlan(product.plan));
    console.log(`\n(The result rows come from a synthetic question vector, so they are not meaningful answers.)`);

    if (options.rows === 0) return;

    // 2. A synthetic size. The rows are committed so the connector can see
    // them, then deleted and the table vacuumed. PostgreSQL keeps the pages a
    // rollback frees, and a leftover page count would make the next run read
    // free space as if it were data.
    console.log(`\nAt a synthetic size of ${options.rows.toLocaleString("en-US")} passages (removed afterwards)`);
    try {
      await removeBenchmark(owner, orgId);
      const before = await tableSizes(owner);

      await owner.query("BEGIN");
      try {
        await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        await owner.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title, content, version)
           VALUES ($1, $2, 'Explain benchmark', 'Synthetic passages for EXPLAIN only.', 1)`,
          [orgId, BENCHMARK_DOCUMENT_ID],
        );
        const inserted = await owner.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           SELECT $1, $2, g,
                  left(repeat('Synthetic policy rule text for the storage estimate. ', 5), 200),
                  (SELECT array_agg((1 + 0.5 * (mod(g::bigint * 1103515245 + i * 12345, 1000)::float8 / 1000.0))::real)
                     FROM generate_series(1, $3) AS i)::vector,
                  $4
             FROM generate_series(1, $5) AS g`,
          [orgId, BENCHMARK_DOCUMENT_ID, EMBEDDING_DIMENSIONS, model, options.rows],
        );
        await owner.query("COMMIT");
        const insertedRows = inserted.rowCount ?? 0;
        await owner.query("ANALYZE public.policy_passages");

        const after = await tableSizes(owner);
        const heapBytes = after.heap - before.heap;
        const indexBytes = after.index - before.index;

        const withIndex = await withTenant(reader, orgId, () =>
          explain(reader, POLICY_SEARCH_SQL, [orgId, vector, model, policyThreshold]));
        console.log(`  planner's choice:  ${describe(withIndex)}`);

        const sequential = await withTenant(reader, orgId, async () => {
          await reader.query("SET LOCAL enable_indexscan = off");
          return explain(reader, POLICY_SEARCH_SQL, [orgId, vector, model, policyThreshold]);
        });
        console.log(`  index disabled:    ${describe(sequential)}`);

        console.log(`\n  Storage for ${insertedRows.toLocaleString("en-US")} passages with 200 characters of text each:`);
        console.log(`    table (heap and TOAST): ${megabytes(heapBytes)} · ${kilobytes(heapBytes / insertedRows)} per passage`);
        console.log(`    HNSW index:             ${megabytes(indexBytes)} · ${kilobytes(indexBytes / insertedRows)} per passage`);
        console.log(`    one vector in a row:    ${kilobytes(EMBEDDING_DIMENSIONS * 4)} (${EMBEDDING_DIMENSIONS} numbers × 4 bytes)`);
        console.log("  HNSW grows in large page chunks, so its per-passage figure only settles at tens of thousands of rows;");
        console.log("  read the 10,000-row run for a cost estimate, not the small one.");
        console.log(`  The search returns at most ${POLICY_RESULT_LIMIT} passages.`);
      } catch (error) {
        await owner.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    } finally {
      // Rewrite the table and its indexes from the rows that really exist, so
      // the page count the planner sees stays honest between runs.
      await removeBenchmark(owner, orgId);
      await owner.query("VACUUM (FULL, ANALYZE) public.policy_passages");
    }
  } finally {
    if (reader !== owner) await reader.end();
    await owner.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The EXPLAIN run failed.");
  process.exitCode = 1;
});
