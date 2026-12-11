import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  cosineSimilarity,
  createEmbedder,
  embedTexts,
  EMBEDDING_DIMENSIONS,
  REAL_EMBEDDING_MODEL,
  TEST_EMBEDDING_MODEL,
  testEmbedding,
} from "../src/embeddings";
import {
  findProductsByMeaning,
  POLICY_ABSTAIN_MESSAGE,
  POLICY_RESULT_LIMIT,
  policySimilarityThreshold,
  PRODUCT_EMPTY_MESSAGE,
  productSimilarityThreshold,
  searchPolicyPassages,
  splitPolicyRules,
} from "../src/retrieval";
import { forTenant } from "../src/tenant-db";

function vector(slot = 0): number[] {
  return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, index) => (index === slot ? 1 : 0));
}

function runnerReturning(data: unknown, shape?: unknown) {
  return { run: async () => ({ data, shape }) };
}

describe("embedding model responses", () => {
  it("accepts exactly 1,024 finite numbers per text", async () => {
    const vectors = await embedTexts(runnerReturning([vector(0), vector(1)], [2, EMBEDDING_DIMENSIONS]), ["a", "b"]);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(vectors[1]?.[1]).toBe(1);
  });

  it("fails loudly when a vector is shorter than 1,024 numbers", async () => {
    await expect(embedTexts(runnerReturning([vector().slice(0, 1023)]), ["short"])).rejects.toThrow(/1,024|1024/);
  });

  it("fails loudly when a vector is not 1,024 numbers", async () => {
    await expect(embedTexts(runnerReturning([[...vector(), 1]]), ["long"])).rejects.toThrow(/1,024|1024/);
  });

  it("fails loudly when the model returns no data", async () => {
    await expect(embedTexts({ run: async () => undefined }, ["a"])).rejects.toThrow(/returned no data/);
  });

  it("fails loudly when a vector contains a non-finite number", async () => {
    const broken = vector();
    broken[10] = Number.NaN;
    await expect(embedTexts(runnerReturning([broken]), ["broken"])).rejects.toThrow(/non-finite/);
  });

  it("returns one vector for each text, including none", async () => {
    await expect(embedTexts(runnerReturning([]), [])).resolves.toEqual([]);
  });
});

describe("embedder selection", () => {
  it("runs offline with the test embedder in unit tests", () => {
    expect(env.EMBEDDINGS).toBe("test");
    const embedder = createEmbedder(env.AI, env.EMBEDDINGS);
    expect(embedder.model).toBe(TEST_EMBEDDING_MODEL);
  });

  it("selects bge-m3 by default and refuses to run without the AI binding", () => {
    expect(() => createEmbedder(undefined, undefined)).toThrow(/AI binding/);
    expect(createEmbedder(env.AI, undefined).model).toBe(REAL_EMBEDDING_MODEL);
  });

  it("rejects an unknown EMBEDDINGS value", () => {
    expect(() => createEmbedder(undefined, "something-else")).toThrow(/EMBEDDINGS/);
  });
});

describe("deterministic test embedder", () => {
  it("always produces the same 1,024-number vector for the same text", () => {
    const first = testEmbedding("Can a customer get a refund?");
    const second = testEmbedding("Can a customer get a refund?");
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first).toEqual(second);
    expect(Math.hypot(...first)).toBeCloseTo(1, 10);
  });

  it("treats a synonym and its phrase as the same meaning", () => {
    expect(cosineSimilarity(testEmbedding("PO"), testEmbedding("purchase order"))).toBeCloseTo(1, 10);
  });

  it("scores a related rule higher than an unrelated one", () => {
    const question = testEmbedding("Can a customer get a refund?");
    const returnRule = testEmbedding("Customers may return unused stock within 30 days of delivery.");
    const creditRule = testEmbedding("Invoices are due on 30-day terms.");
    expect(cosineSimilarity(question, returnRule)).toBeGreaterThan(cosineSimilarity(question, creditRule));
  });

  it("refuses text with no letters or numbers", () => {
    expect(() => testEmbedding("???")).toThrow(/at least one letter or number/);
  });
});

describe("policy splitting", () => {
  const policy = [
    "# Discounts",
    "",
    "1. Sales representatives may give a new customer up to 10 percent off a first order.",
    "",
    "2) A repeat customer may receive up to 15 percent off a reorder.",
    "",
    "Anything else is guidance, not a rule.",
  ].join("\n");

  it("makes one passage per numbered rule on its physical line", () => {
    expect(splitPolicyRules(policy)).toEqual({
      title: "Discounts",
      rules: [
        { line: 3, content: "Sales representatives may give a new customer up to 10 percent off a first order." },
        { line: 5, content: "A repeat customer may receive up to 15 percent off a reorder." },
      ],
    });
  });

  it("keeps the same line numbers when the file uses CRLF", () => {
    const rules = splitPolicyRules(policy.replace(/\n/g, "\r\n")).rules;
    expect(rules.map((rule) => rule.line)).toEqual([3, 5]);
  });

  it("rejects a document with no title or no numbered rules", () => {
    expect(() => splitPolicyRules("1. A rule without a title.")).toThrow(/title/);
    expect(() => splitPolicyRules("# Notes\n\nJust prose.")).toThrow(/numbered rules/);
    expect(() => splitPolicyRules("   ")).toThrow(/empty/);
  });

  it("rejects a document over 20,000 characters", () => {
    expect(() => splitPolicyRules(`# Long\n\n1. ${"a".repeat(20_000)}`)).toThrow(/20,000|20000/);
  });

  it("rejects more than 200 rules", () => {
    const tooMany = ["# Many", "", ...Array.from({ length: 201 }, (_, index) => `${index + 1}. Rule ${index + 1}.`)].join("\n");
    expect(() => splitPolicyRules(tooMany)).toThrow(/201 rules/);
  });

  it("rejects a single rule over 4,000 characters and names its line", () => {
    expect(() => splitPolicyRules(`# Long\n\n1. ${"a".repeat(4_001)}`)).toThrow(/line 3/);
  });
});

describe("similarity thresholds", () => {
  it("keeps a separate, visible threshold for each model", () => {
    expect(policySimilarityThreshold(TEST_EMBEDDING_MODEL)).toBe(0.3);
    expect(policySimilarityThreshold(REAL_EMBEDDING_MODEL)).toBe(0.5);
    expect(productSimilarityThreshold(TEST_EMBEDDING_MODEL)).toBe(0.15);
    expect(productSimilarityThreshold(REAL_EMBEDDING_MODEL)).toBe(0.35);
  });

  it("refuses a model it has no threshold for instead of guessing one", () => {
    expect(() => policySimilarityThreshold("someone-elses-model")).toThrow(/threshold/);
    expect(() => productSimilarityThreshold("someone-elses-model")).toThrow(/threshold/);
  });
});

// A tiny database that applies the same filters the real SQL does, including
// row-level security, so a wrong company or model parameter is caught.
type StoredPassage = {
  orgId: string;
  documentId: string;
  title: string;
  line: number;
  content: string;
  model: string;
  embedding: number[];
};

function passageSearchClient(passages: StoredPassage[]) {
  let tenant: string | null = null;
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("set_config('app.tenant_id'")) {
        tenant = String(values[0]);
        return { rows: [], rowCount: 0 };
      }
      if (/from\s+public\.policy_passages/i.test(sql)) {
        const [orgId, literal, model, threshold] = values as [string, string, string, number];
        const vector = JSON.parse(literal) as number[];
        const rows = passages
          .filter((passage) => passage.orgId === tenant && passage.orgId === orgId && passage.model === model)
          .map((passage) => ({ ...passage, similarity: cosineSimilarity(vector, passage.embedding) }))
          .filter((passage) => passage.similarity >= threshold)
          .sort((left, right) => right.similarity - left.similarity)
          .slice(0, POLICY_RESULT_LIMIT)
          .map((passage) => ({
            document_id: passage.documentId,
            title: passage.title,
            line: passage.line,
            content: passage.content,
            similarity: passage.similarity,
          }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { client: client as never, queries };
}

const companyAPassages: StoredPassage[] = [
  {
    orgId: "company-a", documentId: "discounts", title: "Discounts", line: 1,
    content: "New customers get 10 percent off a first order.",
    model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("New customers get 10 percent off a first order."),
  },
  {
    orgId: "company-b", documentId: "discounts", title: "Discounts", line: 2,
    content: "New customers get 15 percent off a first order.",
    model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("New customers get 15 percent off a first order."),
  },
  {
    orgId: "company-a", documentId: "returns", title: "Returns", line: 1,
    content: "Returns are accepted within 30 days.",
    model: REAL_EMBEDDING_MODEL, embedding: testEmbedding("Returns are accepted within 30 days."),
  },
];

describe("policy search", () => {
  it("returns only the signed-in company's passages, with a document, line and similarity", async () => {
    const { client, queries } = passageSearchClient(companyAPassages);
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      searchPolicyPassages(
        tx,
        "company-a",
        testEmbedding("Can a new customer get a discount on a first order?"),
        TEST_EMBEDDING_MODEL,
      ));

    expect(result.abstained).toBe(false);
    expect(result.passages).toHaveLength(1);
    expect(result.passages[0]).toMatchObject({ documentId: "discounts", title: "Discounts", line: 1 });
    expect(result.passages[0]?.content).toBe("New customers get 10 percent off a first order.");
    expect(result.passages[0]?.similarity).toBeGreaterThan(0.5);
    expect(JSON.stringify(result)).not.toContain("15 percent");
    expect(JSON.stringify(result)).not.toContain("Returns are accepted");

    const search = queries.find(({ sql }) => /from\s+public\.policy_passages/i.test(sql));
    expect(search?.sql).toMatch(/p\.org_id = \$1/);
    expect(search?.sql).toMatch(/p\.embedding_model = \$3/);
    expect(search?.sql).toMatch(/LIMIT 3/);
    expect(search?.values.slice(0, 4)).toEqual(["company-a", expect.any(String), TEST_EMBEDDING_MODEL, 0.3]);
  });

  it("abstains when nothing reaches the threshold", async () => {
    const { client } = passageSearchClient(companyAPassages);
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      searchPolicyPassages(tx, "company-a", testEmbedding("What is the capital of France?"), TEST_EMBEDDING_MODEL));

    expect(result.abstained).toBe(true);
    expect(result.passages).toEqual([]);
    expect(result.message).toBe(POLICY_ABSTAIN_MESSAGE);
    expect(result.message).toMatch(/do not cover/);
  });

  it("returns at most three passages", async () => {
    const many = Array.from({ length: 5 }, (_, index): StoredPassage => ({
      orgId: "company-a", documentId: "discounts", title: "Discounts", line: index + 1,
      content: "New customers get 10 percent off a first order.",
      model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("New customers get 10 percent off a first order."),
    }));
    const { client } = passageSearchClient(many);
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      searchPolicyPassages(tx, "company-a", testEmbedding("discount for a new customer"), TEST_EMBEDDING_MODEL));
    expect(result.passages).toHaveLength(POLICY_RESULT_LIMIT);
  });

  it("refuses a vector of the wrong width before it reaches the database", async () => {
    const { client } = passageSearchClient(companyAPassages);
    await expect(forTenant({ orgId: "company-a", client }, (tx) =>
      searchPolicyPassages(tx, "company-a", [0.1, 0.2], TEST_EMBEDDING_MODEL)))
      .rejects.toThrow(/1,024|1024/);
  });
});

type StoredProduct = {
  orgId: string;
  productId: string;
  sku: string;
  name: string;
  price: string;
  category: string;
  description: string;
  model: string;
  embedding: number[];
};

function productSearchClient(products: StoredProduct[]) {
  let tenant: string | null = null;
  const client = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes("set_config('app.tenant_id'")) {
        tenant = String(values[0]);
        return { rows: [], rowCount: 0 };
      }
      if (/from\s+public\.products/i.test(sql)) {
        const [orgId, literal, model, threshold, limit] = values as [string, string, string, number, number];
        const vector = JSON.parse(literal) as number[];
        const rows = products
          .filter((product) => product.orgId === tenant && product.orgId === orgId && product.model === model)
          .map((product) => ({ ...product, similarity: cosineSimilarity(vector, product.embedding) }))
          .filter((product) => product.similarity >= threshold)
          .sort((left, right) => right.similarity - left.similarity)
          .slice(0, limit)
          .map((product) => ({
            product_id: product.productId,
            product_sku: product.sku,
            product_name: product.name,
            list_price: product.price,
            category_name: product.category,
            description: product.description,
            similarity: product.similarity,
          }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return client as never;
}

const catalog: StoredProduct[] = [
  {
    orgId: "company-a", productId: "11", sku: "P-101", name: "Packing Tape", price: "4.50", category: "Shipping",
    description: "General-purpose packing tape for sealing cartons and wrapping pallets.",
    model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("General-purpose packing tape for sealing cartons and wrapping pallets."),
  },
  {
    orgId: "company-b", productId: "22", sku: "B-101", name: "Secret Tape", price: "99.00", category: "Shipping",
    description: "Company B confidential adhesive tape for internal use only.",
    model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("Company B confidential adhesive tape for internal use only."),
  },
];

describe("product search", () => {
  it("returns this company's products by description and never another company's", async () => {
    const client = productSearchClient(catalog);
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      findProductsByMeaning(tx, "company-a", testEmbedding("confidential adhesive tape"), TEST_EMBEDDING_MODEL));

    expect(result.matches.map((match) => match.sku)).toEqual(["P-101"]);
    expect(JSON.stringify(result)).not.toContain("confidential");
    expect(result.matches[0]).toMatchObject({ name: "Packing Tape", price: "4.50", category: "Shipping" });
  });

  it("says so when nothing in the catalog matches", async () => {
    const client = productSearchClient(catalog);
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      findProductsByMeaning(tx, "company-a", testEmbedding("weather forecast"), TEST_EMBEDDING_MODEL));
    expect(result.matches).toEqual([]);
    expect(result.message).toBe(PRODUCT_EMPTY_MESSAGE);
  });
});
