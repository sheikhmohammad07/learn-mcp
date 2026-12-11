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
import { splitPolicyRules } from "../src/retrieval";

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
