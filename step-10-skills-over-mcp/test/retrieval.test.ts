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
  findProducts,
  findProductsByMeaning,
  POLICY_ABSTAIN_MESSAGE,
  POLICY_DOCUMENT_TOO_LARGE_MESSAGE,
  POLICY_RESULT_LIMIT,
  policySimilarityThreshold,
  productSearchTerms,
  PRODUCT_EMPTY_MESSAGE,
  productSimilarityThreshold,
  replacePolicyDocument,
  searchProductsByWords,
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
      // The word search: the fake scores rows the same way the SQL does, so a
      // hybrid result can be checked without a database.
      if (sql.includes("unnest($3::text[])")) {
        const [orgId, phrase, tokens, limit] = values as [string, string, string[], number];
        const rows = products
          .filter((product) => product.orgId === tenant && product.orgId === orgId)
          .map((product) => {
            const sku = product.sku.toLowerCase();
            const name = product.name.toLowerCase();
            const description = product.description.toLowerCase();
            const codeHit = tokens.some((token) => sku.includes(token));
            const phraseHit = phrase.length > 0 && (sku === phrase || name.includes(phrase));
            const score =
              (sku === phrase ? 1000 : 0)
              + (codeHit ? 100 : 0)
              + (phraseHit ? 50 : 0)
              + tokens.filter((token) => name.includes(token)).length * 5
              + tokens.filter((token) => description.includes(token)).length;
            const matched = sku === phrase || phraseHit || codeHit
              || tokens.some((token) => sku.includes(token) || name.includes(token) || description.includes(token));
            return { product, score, matched };
          })
          .filter((entry) => entry.matched && entry.score > 0)
          .sort((left, right) => right.score - left.score || left.product.name.localeCompare(right.product.name))
          .slice(0, limit)
          .map(({ product, score }) => ({
            product_id: product.productId,
            product_sku: product.sku,
            product_name: product.name,
            list_price: product.price,
            category_name: product.category,
            description: product.description,
            score,
          }));
        return { rows, rowCount: rows.length };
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

const codeCatalog: StoredProduct[] = [
  {
    orgId: "company-a", productId: "31", sku: "P-201", name: "Desk Organizer", price: "18.00", category: "Office",
    description: "Desktop organizer with compartments for pens, clips and small office supplies.",
    model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("Desktop organizer with compartments for pens, clips and small office supplies."),
  },
  {
    orgId: "company-a", productId: "32", sku: "P-303", name: "Glass Jar Set", price: "16.00", category: "Housewares",
    description: "Set of glass jars with lids for storing dry goods and leftovers.",
    model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("Set of glass jars with lids for storing dry goods and leftovers."),
  },
  {
    orgId: "company-b", productId: "41", sku: "B-201", name: "Other Organizer", price: "20.00", category: "Office",
    description: "Company B desk organizer for internal use only.",
    model: TEST_EMBEDDING_MODEL, embedding: testEmbedding("Company B desk organizer for internal use only."),
  },
];

describe("search by words beside search by meaning", () => {
  it("keeps useful words from a product question and drops one-letter fragments", () => {
    const { phrase, tokens } = productSearchTerms("What is product code P-201 used for?");
    expect(tokens).toContain("201");
    expect(tokens).not.toContain("p");
    expect(tokens).not.toContain("for");
    // A long question is not a product name, so it must not be used as one.
    expect(productSearchTerms("Do we stock SKU P-102, and what is it for?").phrase).toBe("");
    // A short one may be a name or a code, and both are worth matching.
    expect(phrase).toBe("what is product code p-201 used for?");
    expect(productSearchTerms("packing tape").phrase).toBe("packing tape");
    expect(productSearchTerms("P-102").phrase).toBe("p-102");
  });

  it("finds a product by its code when search by meaning finds nothing", async () => {
    const client = productSearchClient(codeCatalog);
    const question = "What is product code P-201 used for?";
    const vector = testEmbedding(question);

    const byMeaning = await forTenant({ orgId: "company-a", client }, (tx) =>
      findProductsByMeaning(tx, "company-a", vector, TEST_EMBEDDING_MODEL));
    expect(byMeaning.matches).toEqual([]);

    const byWords = await forTenant({ orgId: "company-a", client }, (tx) =>
      searchProductsByWords(tx, "company-a", question, 5));
    expect(byWords.matches.map((match) => match.sku)).toEqual(["P-201"]);
    // A word match carries no similarity; matchedBy says how it was found.
    expect(byWords.matches[0]).toMatchObject({ name: "Desk Organizer", matchedBy: "words", similarity: 0 });
  });

  it("searches words only inside the signed-in company", async () => {
    const client = productSearchClient(codeCatalog);
    const result = await forTenant({ orgId: "company-b", client }, (tx) =>
      searchProductsByWords(tx, "company-b", "product code P-201", 5));
    expect(result.matches.map((match) => match.sku)).toEqual(["B-201"]);
    expect(JSON.stringify(result)).not.toContain("P-201");
  });

  it("merges both lists so a code question returns the code's product first", async () => {
    const client = productSearchClient(codeCatalog);
    const question = "What is product code P-201 used for?";
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      findProducts(tx, "company-a", testEmbedding(question), TEST_EMBEDDING_MODEL, question, 5));

    expect(result.matches[0]).toMatchObject({ sku: "P-201", matchedBy: "words" });
    expect(result.message).toContain("by meaning and by words");
  });

  it("still returns the right product for a plain description question", async () => {
    const client = productSearchClient(codeCatalog);
    const question = "something to hold pens and clips on a desk";
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      findProducts(tx, "company-a", testEmbedding(question), TEST_EMBEDDING_MODEL, question, 5));

    expect(result.matches.map((match) => match.sku)).toEqual(["P-201"]);
    expect(["both", "meaning", "words"]).toContain(result.matches[0]?.matchedBy);
  });

  it("says so when neither search finds anything", async () => {
    const client = productSearchClient(codeCatalog);
    const question = "weather forecast for tomorrow";
    const result = await forTenant({ orgId: "company-a", client }, (tx) =>
      findProducts(tx, "company-a", testEmbedding(question), TEST_EMBEDDING_MODEL, question, 5));
    expect(result.matches).toEqual([]);
    expect(result.message).toBe(PRODUCT_EMPTY_MESSAGE);
  });
});

type StoredDocument = {
  orgId: string;
  documentId: string;
  title: string;
  sourceFile: string | null;
  content: string;
  version: number;
};

type StoredDocumentPassage = { line: number; content: string; model: string; embedding: string };

function documentWriteClient() {
  let tenant: string | null = null;
  const documents = new Map<string, StoredDocument>();
  const passages = new Map<string, StoredDocumentPassage[]>();
  const writes: string[] = [];
  const key = (orgId: string, documentId: string) => `${orgId}:${documentId}`;
  const client = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes("set_config('app.tenant_id'")) {
        tenant = String(values[0]);
        return { rows: [], rowCount: 0 };
      }
      if (/^\s*insert\s+into\s+public\.policy_documents/i.test(sql)) {
        const [orgId, documentId, title, sourceFile, content] = values as [string, string, string, string | null, string];
        // Model forced row-level security: another company's row is invisible
        // and a write carrying it is refused.
        if (tenant === null || orgId !== tenant) {
          throw new Error("new row violates row-level security policy for table \"policy_documents\"");
        }
        const existing = documents.get(key(orgId, documentId));
        const version = existing ? existing.version + (existing.content === content ? 0 : 1) : 1;
        documents.set(key(orgId, documentId), { orgId, documentId, title, sourceFile, content, version });
        writes.push("document");
        return { rows: [{ version }], rowCount: 1 };
      }
      if (/^\s*delete\s+from\s+public\.policy_passages/i.test(sql)) {
        const [orgId, documentId] = values as [string, string];
        passages.delete(key(orgId, documentId));
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*insert\s+into\s+public\.policy_passages/i.test(sql)) {
        const [orgId, documentId, line, content, embedding, model] = values as [string, string, number, string, string, string];
        if (tenant === null || orgId !== tenant) {
          throw new Error("new row violates row-level security policy for table \"policy_passages\"");
        }
        const list = passages.get(key(orgId, documentId)) ?? [];
        list.push({ line, content, model, embedding });
        passages.set(key(orgId, documentId), list);
        writes.push("passage");
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { client: client as never, documents, passages, writes };
}

function policyDocumentWrite(orgId: string, content: string, documentId = "discounts", title = "Discounts") {
  const parsed = splitPolicyRules(content);
  return {
    orgId,
    document: {
      documentId,
      title,
      sourceFile: null,
      content,
      model: TEST_EMBEDDING_MODEL,
      rules: parsed.rules,
      embeddings: parsed.rules.map((rule) => testEmbedding(rule.content)),
    },
  };
}

const firstDiscountPolicy = [
  "# Discounts",
  "",
  "1. New customers get 10 percent off a first order.",
  "2. Any larger discount needs a manager's written approval.",
].join("\n");

describe("policy document writes", () => {
  it("stores one passage per rule with the document version", async () => {
    const { client, documents, passages } = documentWriteClient();
    const { orgId, document } = policyDocumentWrite("company-a", firstDiscountPolicy);
    const result = await forTenant({ orgId, client }, (tx) => replacePolicyDocument(tx, orgId, document));

    expect(result).toEqual({ documentId: "discounts", title: "Discounts", version: 1, passageCount: 2 });
    expect(documents.get("company-a:discounts")?.version).toBe(1);
    expect(passages.get("company-a:discounts")?.map((passage) => passage.line)).toEqual([3, 4]);
    expect(passages.get("company-a:discounts")?.every((passage) => passage.model === TEST_EMBEDDING_MODEL)).toBe(true);
  });

  it("replaces the old passages and bumps the version when the text changes", async () => {
    const { client, passages } = documentWriteClient();
    const first = policyDocumentWrite("company-a", firstDiscountPolicy);
    await forTenant({ orgId: first.orgId, client }, (tx) => replacePolicyDocument(tx, first.orgId, first.document));

    const shorter = "# Discounts\n\n1. New customers get 5 percent off a first order.";
    const second = policyDocumentWrite("company-a", shorter);
    const result = await forTenant({ orgId: second.orgId, client }, (tx) => replacePolicyDocument(tx, second.orgId, second.document));

    expect(result.version).toBe(2);
    expect(result.passageCount).toBe(1);
    expect(passages.get("company-a:discounts")?.map((passage) => passage.content)).toEqual([
      "New customers get 5 percent off a first order.",
    ]);
  });

  it("keeps the version when the same text is written again", async () => {
    const { client } = documentWriteClient();
    const first = policyDocumentWrite("company-a", firstDiscountPolicy);
    await forTenant({ orgId: first.orgId, client }, (tx) => replacePolicyDocument(tx, first.orgId, first.document));
    const again = await forTenant({ orgId: first.orgId, client }, (tx) => replacePolicyDocument(tx, first.orgId, first.document));
    expect(again.version).toBe(1);
    expect(again.passageCount).toBe(2);
  });

  it("refuses embeddings that do not match the rules before writing anything", async () => {
    const { client, writes } = documentWriteClient();
    const { orgId, document } = policyDocumentWrite("company-a", firstDiscountPolicy);
    await expect(forTenant({ orgId, client }, (tx) =>
      replacePolicyDocument(tx, orgId, { ...document, embeddings: [document.embeddings[0]!] })))
      .rejects.toThrow(/does not match/);
    expect(writes).toEqual([]);
  });

  it("refuses a vector of the wrong width before writing anything", async () => {
    const { client, writes } = documentWriteClient();
    const { orgId, document } = policyDocumentWrite("company-a", firstDiscountPolicy);
    await expect(forTenant({ orgId, client }, (tx) =>
      replacePolicyDocument(tx, orgId, { ...document, embeddings: [[0.1, 0.2], document.embeddings[1]!] })))
      .rejects.toThrow(/1,024|1024/);
    expect(writes).toEqual([]);
  });

  it("refuses an oversized document with a clear message", async () => {
    const { client, writes } = documentWriteClient();
    const { orgId, document } = policyDocumentWrite("company-a", firstDiscountPolicy);
    await expect(forTenant({ orgId, client }, (tx) =>
      replacePolicyDocument(tx, orgId, { ...document, content: "a".repeat(20_001) })))
      .rejects.toThrow(POLICY_DOCUMENT_TOO_LARGE_MESSAGE);
    expect(writes).toEqual([]);
  });

  it("cannot write another company's document even with a guessed ID", async () => {
    const { client, documents } = documentWriteClient();
    const companyB = policyDocumentWrite("company-b", "# Discounts\n\n1. Company B gets 15 percent off.");
    await forTenant({ orgId: companyB.orgId, client }, (tx) =>
      replacePolicyDocument(tx, companyB.orgId, companyB.document));

    const companyA = policyDocumentWrite("company-a", firstDiscountPolicy);
    const result = await forTenant({ orgId: companyA.orgId, client }, (tx) =>
      replacePolicyDocument(tx, companyA.orgId, companyA.document));

    expect(result.version).toBe(1);
    expect(documents.get("company-a:discounts")?.version).toBe(1);
    expect(documents.get("company-b:discounts")?.content).toContain("15 percent");

    // A write labelled company B from inside company A's transaction is
    // refused by row-level security, not silently redirected.
    await expect(forTenant({ orgId: companyA.orgId, client }, (tx) =>
      replacePolicyDocument(tx, companyB.orgId, { ...companyB.document, title: "Stolen" })))
      .rejects.toThrow(/row-level security/);
    expect(documents.get("company-b:discounts")?.title).toBe("Discounts");
  });
});
