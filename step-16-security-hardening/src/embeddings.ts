/**
 * Embeddings for search by meaning.
 *
 * The same model must embed both the stored passages and the question, because
 * two models place the same meaning in different coordinate systems. Each row
 * stores its model name, and every search filters on it.
 */

/** bge-m3 makes 1,024 numbers, which is also the width of the vector columns. */
export const EMBEDDING_DIMENSIONS = 1024;

/** The model the Worker and `npm run embed` use in production. */
export const REAL_EMBEDDING_MODEL = "@cf/baai/bge-m3";

/** The offline model used by tests and CI; it never calls Workers AI. */
export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";

/** The largest batch Workers AI accepts for a text-embedding model. */
const MAX_BATCH_SIZE = 100;

/** The smallest thing this module needs from the Worker's `AI` binding. */
export type EmbeddingModelRunner = {
  run(model: string, input: { text: string[] }): Promise<unknown>;
};

export type Embedder = {
  /** Stored beside every vector so a search can filter on it. */
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
};

/** A model problem the caller may explain to the user; never a crash page. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/**
 * Call a Workers AI text-embedding model and refuse anything that is not
 * exactly 1,024 finite numbers per text. A short vector silently breaks the
 * distance calculation, so it is better to fail the request loudly here.
 */
export async function embedTexts(
  runner: EmbeddingModelRunner,
  texts: string[],
  model: string = REAL_EMBEDDING_MODEL,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (texts.length > MAX_BATCH_SIZE) {
    throw new RangeError(`Embed at most ${MAX_BATCH_SIZE} texts at a time; received ${texts.length}.`);
  }
  if (texts.some((text) => typeof text !== "string" || text.trim().length === 0)) {
    throw new RangeError("Every text to embed must be a non-empty string.");
  }

  const response = await runner.run(model, { text: texts });
  return readEmbeddings(response, texts.length, model);
}

function readEmbeddings(response: unknown, expected: number, model: string): number[][] {
  if (!response || typeof response !== "object" || !("data" in response)) {
    throw new EmbeddingError(`The embedding model ${model} returned no data. Check the AI binding and model name.`);
  }
  const { data, shape } = response as { data?: unknown; shape?: unknown };
  if (!Array.isArray(data)) {
    throw new EmbeddingError(`The embedding model ${model} did not return a list of vectors.`);
  }
  if (data.length !== expected) {
    throw new EmbeddingError(`The embedding model ${model} returned ${data.length} vectors for ${expected} texts.`);
  }
  if (shape !== undefined && (!Array.isArray(shape) || shape[0] !== expected || shape[1] !== EMBEDDING_DIMENSIONS)) {
    throw new EmbeddingError(`The embedding model ${model} reported an unexpected shape; it must be [${expected}, ${EMBEDDING_DIMENSIONS}].`);
  }

  return data.map((vector, index) => {
    if (!Array.isArray(vector)) {
      throw new EmbeddingError(`The embedding model ${model} returned a non-vector value for text ${index + 1}.`);
    }
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        `The embedding model ${model} returned ${vector.length} numbers for text ${index + 1}; ` +
        `it must return exactly ${EMBEDDING_DIMENSIONS}. Check the model and the vector column width.`,
      );
    }
    if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new EmbeddingError(`The embedding model ${model} returned a non-finite number for text ${index + 1}.`);
    }
    return vector as number[];
  });
}

/**
 * Pick the real or the deterministic test embedder from the `EMBEDDINGS` var.
 * Tests and CI set it to "test" and need no network and no Cloudflare login.
 */
export function createEmbedder(runner: EmbeddingModelRunner | undefined, selection: string | undefined): Embedder {
  const choice = (selection ?? "bge-m3").trim().toLowerCase();
  if (choice === "bge-m3") {
    if (!runner) throw new EmbeddingError("The AI binding is required to embed with bge-m3.");
    return {
      model: REAL_EMBEDDING_MODEL,
      embed: (texts) => embedTexts(runner, texts, REAL_EMBEDDING_MODEL),
    };
  }
  if (choice === "test") {
    return {
      model: TEST_EMBEDDING_MODEL,
      embed: async (texts) => texts.map(testEmbedding),
    };
  }
  throw new EmbeddingError(`Unsupported EMBEDDINGS value "${selection}". Use "bge-m3" or "test".`);
}

/** Cosine similarity of two vectors: 1 is the same direction, 0 is unrelated. */
export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length !== right.length) throw new RangeError("Cosine similarity needs two vectors of the same width.");
  let dot = 0;
  let leftLength = 0;
  let rightLength = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    dot += a * b;
    leftLength += a * a;
    rightLength += b * b;
  }
  if (leftLength === 0 || rightLength === 0) return 0;
  return dot / Math.sqrt(leftLength * rightLength);
}

// A few common ways people phrase the same rule. This is deliberately small:
// it is a stand-in for bge-m3 in tests, not a replacement for it.
const testSynonyms: Readonly<Record<string, string>> = {
  po: "purchase order",
  pos: "purchase order",
  buy: "purchase",
  bought: "purchase",
  buys: "purchase",
  refund: "return",
  refunds: "return",
  refunded: "return",
  reimburse: "return",
  reimbursed: "return",
  overdue: "late",
  shipment: "shipping",
  shipments: "shipping",
  ship: "shipping",
  shipped: "shipping",
};

// Function words carry no meaning for matching. In a bag-of-words test
// embedder they would make every text look slightly related, which is the
// opposite of the abstaining a real model should do.
const testStopWords = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can",
  "could", "do", "does", "for", "from", "get", "gets", "got", "has", "have",
  "how", "i", "if", "in", "into", "is", "it", "its", "may", "must", "of", "on",
  "or", "our", "should", "so", "than", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "those", "to", "was", "we", "were", "what",
  "when", "where", "which", "who", "why", "will", "with", "would", "you", "your",
]);

/**
 * A deterministic offline embedding: lowercase, expand a few synonyms, trim
 * plurals, hash each token into 1,024 slots and normalise. The same text always
 * produces the same vector, and texts that share words score higher cosine.
 */
export function testEmbedding(text: string): number[] {
  const tokens = tokenizeForTest(text);
  if (tokens.length === 0) throw new RangeError("Text to embed must contain at least one letter or number.");

  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);

  for (const [token, count] of counts) {
    // Sublinear term frequency: repeating a word helps, but not without limit.
    const weight = 1 + Math.log(count);
    for (const seed of [0x9e3779b9, 0x85ebca6b]) {
      const slot = fnv1a(token, seed) % EMBEDDING_DIMENSIONS;
      vector[slot] = (vector[slot] ?? 0) + weight;
    }
  }

  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / length);
}

function tokenizeForTest(text: string): string[] {
  const words = text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const tokens: string[] = [];
  for (const word of words) {
    if (testStopWords.has(word)) continue;
    const synonym = testSynonyms[word];
    if (synonym) tokens.push(...synonym.split(" ").filter((part) => !testStopWords.has(part)).map(stemForTest));
    else tokens.push(stemForTest(word));
  }
  return tokens;
}

function stemForTest(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ches|shes|sses|xes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

function fnv1a(value: string, seed: number): number {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
