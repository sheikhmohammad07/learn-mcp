import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../scripts/migrate";
import { configureConnectorLogin, connectorRoleName } from "../scripts/connector-role";
import { TEST_EMBEDDING_MODEL, testEmbedding } from "../src/embeddings";
import { findProductsByMeaning, replacePolicyDocument, searchPolicyPassages } from "../src/retrieval";
import { forTenant } from "../src/tenant-db";

const companyA = "tenant-a";
const companyB = "tenant-b";

async function addPolicy(
  client: Client,
  orgId: string,
  documentId: string,
  title: string,
  rules: Array<{ line: number; content: string }>,
) {
  await forTenant({ client, orgId }, async (tx) => {
    await tx.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title, source_file, content)
       VALUES ($1, $2, $3, NULL, $4)
       ON CONFLICT (org_id, document_id) DO UPDATE SET
         title = EXCLUDED.title,
         content = EXCLUDED.content`,
      [orgId, documentId, title, rules.map((rule) => `${rule.line}. ${rule.content}`).join("\n")],
    );
    await tx.query("DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
    for (const rule of rules) {
      await tx.query(
        `INSERT INTO public.policy_passages
           (org_id, document_id, line, content, embedding, embedding_model, updated_at)
         VALUES ($1, $2, $3, $4, $5::vector, $6, now())`,
        [orgId, documentId, rule.line, rule.content, JSON.stringify(testEmbedding(rule.content)), TEST_EMBEDDING_MODEL],
      );
    }
  });
}

async function addProduct(client: Client, orgId: string, sku: string, name: string, description: string) {
  await forTenant({ client, orgId }, async (tx) => {
    const category = await tx.query<{ id: string }>(
      `INSERT INTO public.categories (org_id, category_name) VALUES ($1, $2)
       ON CONFLICT (org_id, category_name) DO UPDATE SET category_name = EXCLUDED.category_name
       RETURNING category_id::text AS id`,
      [orgId, "Search fixtures"],
    );
    const categoryId = category.rows[0]?.id;
    if (!categoryId) throw new Error("The search fixture category was not saved.");
    await tx.query(
      `INSERT INTO public.products
         (org_id, product_sku, product_name, category_id, list_price, description,
          description_embedding, description_embedding_model)
       VALUES ($1, $2, $3, $4::bigint, $5::numeric, $6, $7::vector, $8)
       ON CONFLICT (org_id, product_sku) DO UPDATE SET
         -- The company seed copies the demo catalog, so P-101 already exists in
         -- its "Shipping" category; move it so the fixture owns every column it
         -- asserts on.
         category_id = EXCLUDED.category_id,
         description = EXCLUDED.description,
         description_embedding = EXCLUDED.description_embedding,
         description_embedding_model = EXCLUDED.description_embedding_model`,
      [
        orgId, sku, name, categoryId, "10.00", description,
        JSON.stringify(testEmbedding(description)), TEST_EMBEDDING_MODEL,
      ],
    );
  });
}

let client: Client;
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !/learn_mcp_test/.test(new URL(connectionString).pathname)) {
    throw new Error("TEST_DATABASE_URL must target the disposable learn_mcp_test database.");
  }
  client = new Client({ connectionString });
  client.on("error", () => console.error("Test database connection reported an error."));
  await client.connect();
  await applyMigrations(client);
  await configureConnectorLogin(client, "integration-test-connector-password-0123456789");

  await addPolicy(client, companyA, "discounts", "Discounts", [
    { line: 1, content: "New customers get 10 percent off their first order." },
    { line: 2, content: "Any larger discount needs a manager's written approval." },
  ]);
  await addPolicy(client, companyB, "discounts", "Discounts", [
    { line: 1, content: "New customers get 15 percent off their first order." },
    { line: 2, content: "Any larger discount needs a manager's written approval." },
  ]);

  await addProduct(client, companyA, "P-101", "Packing Tape", "General-purpose packing tape for sealing cartons and wrapping pallets.");
  await addProduct(client, companyA, "P-301", "Water Bottle", "Reusable stainless-steel water bottle for everyday hydration.");
  await addProduct(client, companyB, "B-101", "Secret Tape", "Company B confidential adhesive tape for internal use only.");
}, 60_000);
afterAll(async () => { if (client) await client.end(); });

describe("search by meaning under row-level security", () => {
  it("returns only the signed-in company's policy passages, with their line", async () => {
    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      const result = await forTenant({ client, orgId: companyA }, (tx) =>
        searchPolicyPassages(
          tx,
          companyA,
          testEmbedding("Can a new customer get a discount on a first order?"),
          TEST_EMBEDDING_MODEL,
        ));

      expect(result.abstained).toBe(false);
      expect(result.passages.length).toBeGreaterThan(0);
      expect(result.passages.every((passage) => passage.documentId === "discounts")).toBe(true);
      expect(result.passages[0]).toMatchObject({ title: "Discounts", line: 1 });
      expect(result.passages[0]?.content).toContain("10 percent");
      expect(JSON.stringify(result)).not.toContain("15 percent");
    } finally {
      await client.query("RESET ROLE");
    }
  });

  it("abstains when the company's policies do not cover the question", async () => {
    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      const result = await forTenant({ client, orgId: companyA }, (tx) =>
        searchPolicyPassages(tx, companyA, testEmbedding("What is the capital of France?"), TEST_EMBEDDING_MODEL));
      expect(result.abstained).toBe(true);
      expect(result.passages).toEqual([]);
      expect(result.message).toMatch(/do not cover/);
    } finally {
      await client.query("RESET ROLE");
    }
  });

  it("finds products by description for this company and not another company's catalog", async () => {
    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      const result = await forTenant({ client, orgId: companyA }, (tx) =>
        findProductsByMeaning(tx, companyA, testEmbedding("confidential adhesive tape"), TEST_EMBEDDING_MODEL));
      expect(result.matches.length).toBeGreaterThan(0);
      expect(result.matches[0]).toMatchObject({ sku: "P-101", name: "Packing Tape", category: "Search fixtures" });
      expect(JSON.stringify(result)).not.toContain("confidential");
      expect(JSON.stringify(result)).not.toContain("B-101");
    } finally {
      await client.query("RESET ROLE");
    }
  });
});

function testPolicyDocument(documentId: string, title: string, rules: Array<{ line: number; content: string }>) {
  return {
    documentId,
    title,
    sourceFile: null,
    content: [`# ${title}`, "", ...rules.map((rule) => `${rule.line}. ${rule.content}`)].join("\n"),
    model: TEST_EMBEDDING_MODEL,
    rules,
    embeddings: rules.map((rule) => testEmbedding(rule.content)),
  };
}

describe("policy document writes under row-level security", () => {
  it("adds a document, then replaces its passages in one transaction", async () => {
    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      const first = await forTenant({ client, orgId: companyA }, (tx) =>
        replacePolicyDocument(tx, companyA, testPolicyDocument("handbook", "Handbook", [
          { line: 3, content: "Representatives greet every customer by name." },
          { line: 4, content: "Representatives log every call on the same day." },
        ])));
      expect(first).toMatchObject({ documentId: "handbook", version: 1, passageCount: 2 });

      const second = await forTenant({ client, orgId: companyA }, (tx) =>
        replacePolicyDocument(tx, companyA, testPolicyDocument("handbook", "Handbook", [
          { line: 3, content: "Representatives greet every customer by name." },
        ])));
      expect(second).toMatchObject({ version: 2, passageCount: 1 });

      const rows = await forTenant({ client, orgId: companyA }, (tx) =>
        tx.query<{ line: number; content: string; embedding_model: string }>(
          `SELECT line, content, embedding_model
             FROM public.policy_passages
            WHERE org_id = $1 AND document_id = $2
            ORDER BY line`,
          [companyA, "handbook"],
        ));
      expect(rows.rows).toEqual([{
        line: 3,
        content: "Representatives greet every customer by name.",
        embedding_model: TEST_EMBEDDING_MODEL,
      }]);
    } finally {
      await client.query("RESET ROLE");
    }
  });

  it("keeps the same document ID separate for each company", async () => {
    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      await forTenant({ client, orgId: companyA }, (tx) =>
        replacePolicyDocument(tx, companyA, testPolicyDocument("handbook", "Handbook", [
          { line: 3, content: "Company A representatives greet every customer by name." },
        ])));
      await forTenant({ client, orgId: companyB }, (tx) =>
        replacePolicyDocument(tx, companyB, testPolicyDocument("handbook", "Handbook", [
          { line: 3, content: "Company B representatives ask for a purchase order first." },
        ])));

      const aRows = await forTenant({ client, orgId: companyA }, (tx) =>
        tx.query<{ content: string }>(
          "SELECT content FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
          [companyA, "handbook"],
        ));
      const bRows = await forTenant({ client, orgId: companyB }, (tx) =>
        tx.query<{ content: string }>(
          "SELECT content FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
          [companyB, "handbook"],
        ));

      expect(aRows.rows.map((row) => row.content)).toEqual(["Company A representatives greet every customer by name."]);
      expect(bRows.rows.map((row) => row.content)).toEqual(["Company B representatives ask for a purchase order first."]);
    } finally {
      await client.query("RESET ROLE");
    }
  });
});
