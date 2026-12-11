import type { Client } from "pg";
import { EMBEDDING_DIMENSIONS, REAL_EMBEDDING_MODEL, TEST_EMBEDDING_MODEL } from "./embeddings";

/** A citation points at a physical line in the source document. */
export type PolicyRule = {
  /** The 1-based line in the source text, so "Discounts, line 4" can be checked. */
  line: number;
  content: string;
};

export type ReplacePolicyDocumentResult = {
  documentId: string;
  title: string;
  version: number;
  passageCount: number;
};

export type ParsedPolicy = {
  title: string;
  rules: PolicyRule[];
};

const MAX_DOCUMENT_CHARACTERS = 20_000;
const MAX_RULES = 200;
const MAX_RULE_CHARACTERS = 4_000;

export const POLICY_DOCUMENT_MAX_CHARACTERS = MAX_DOCUMENT_CHARACTERS;

/**
 * Split a policy document into one passage per numbered rule.
 *
 * Headings and blank lines are counted so a citation matches the file, but
 * only numbered rules become passages. A whole-document passage would lose the
 * line citation, and a character-count splitter would cut a rule in half.
 */
export function splitPolicyRules(source: string): ParsedPolicy {
  if (source.trim().length === 0) throw new RangeError("The policy document is empty.");
  if (source.length > MAX_DOCUMENT_CHARACTERS) {
    throw new RangeError(`The policy document has ${source.length} characters; keep it to ${MAX_DOCUMENT_CHARACTERS} or fewer.`);
  }

  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let title = "";
  const rules: PolicyRule[] = [];

  for (const [index, rawLine] of lines.entries()) {
    const line = index + 1;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const heading = /^#\s+(.+)$/.exec(trimmed);
    if (heading) {
      if (!title) title = heading[1]!.trim();
      continue;
    }

    const numberedRule = /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (!numberedRule) continue;

    const content = numberedRule[1]!.trim();
    if (!content) continue;
    if (content.length > MAX_RULE_CHARACTERS) {
      throw new RangeError(`The rule on line ${line} has ${content.length} characters; keep each rule to ${MAX_RULE_CHARACTERS} or fewer.`);
    }
    rules.push({ line, content });
  }

  if (!title) throw new RangeError("Add a title line that starts with '# '.");
  if (rules.length === 0) throw new RangeError("No numbered rules found. Start each rule with '1.', '2.' and so on.");
  if (rules.length > MAX_RULES) {
    throw new RangeError(`The policy document has ${rules.length} rules; keep it to ${MAX_RULES} or fewer.`);
  }

  return { title, rules };
}

/** How many policy passages one search returns. */
export const POLICY_RESULT_LIMIT = 3;

const POLICY_SIMILARITY_THRESHOLDS: Readonly<Record<string, number>> = {
  [REAL_EMBEDDING_MODEL]: 0.5,
  [TEST_EMBEDDING_MODEL]: 0.3,
};

const PRODUCT_SIMILARITY_THRESHOLDS: Readonly<Record<string, number>> = {
  [REAL_EMBEDDING_MODEL]: 0.35,
  [TEST_EMBEDDING_MODEL]: 0.15,
};

/**
 * The lowest cosine similarity that still counts as an answer, per model.
 * A different model places meaning differently, so it needs its own number;
 * step 08's eval question set tunes these two values side by side.
 */
export function policySimilarityThreshold(model: string): number {
  const threshold = POLICY_SIMILARITY_THRESHOLDS[model];
  if (threshold === undefined) throw new RangeError(`No policy threshold is configured for the embedding model ${model}.`);
  return threshold;
}

export function productSimilarityThreshold(model: string): number {
  const threshold = PRODUCT_SIMILARITY_THRESHOLDS[model];
  if (threshold === undefined) throw new RangeError(`No product threshold is configured for the embedding model ${model}.`);
  return threshold;
}

export type PolicyPassageMatch = {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
};

export type PolicySearch = {
  /** True when nothing was close enough to answer, so the model must say so. */
  abstained: boolean;
  passages: PolicyPassageMatch[];
  message: string;
};

export const POLICY_ABSTAIN_MESSAGE =
  "No policy passage matched this question closely enough. Tell the user the company's policies do not cover it, and do not guess or use general knowledge.";

export type ProductMatch = {
  productId: string;
  sku: string;
  name: string;
  price: string;
  category: string;
  description: string;
  similarity: number;
};

export type ProductSearch = {
  matches: ProductMatch[];
  message: string;
};

export const PRODUCT_EMPTY_MESSAGE =
  "No product description matched this search closely enough. Tell the user nothing in the catalog matches, and suggest describing the product differently.";

export const POLICY_DOCUMENT_TOO_LARGE_MESSAGE = `The policy document is too large; keep it to ${MAX_DOCUMENT_CHARACTERS} characters or fewer.`;

export type PolicyDocumentWrite = {
  documentId: string;
  title: string;
  /** The fixture path when a script wrote the document, or null from the MCP tool. */
  sourceFile: string | null;
  content: string;
  /** The embedding model that made every vector below. */
  model: string;
  rules: PolicyRule[];
  /** One vector per rule, in the same order, made before the transaction opened. */
  embeddings: number[][];
};

/**
 * Replace one company's policy document and its passages inside the caller's
 * tenant transaction. The old passages are deleted in the same transaction, so
 * a failed write never leaves half a document behind. The version only moves
 * when the text changes, which keeps a repeated identical write idempotent.
 */
export async function replacePolicyDocument(
  client: Client,
  orgId: string,
  document: PolicyDocumentWrite,
): Promise<ReplacePolicyDocumentResult> {
  const { documentId, title, sourceFile, content, model, rules, embeddings } = document;
  if (content.length > MAX_DOCUMENT_CHARACTERS) throw new RangeError(POLICY_DOCUMENT_TOO_LARGE_MESSAGE);
  if (rules.length === 0) {
    throw new RangeError("No numbered rules found. Start each rule with '1.', '2.' and so on.");
  }
  if (rules.length !== embeddings.length) {
    throw new Error("The number of embedded rules does not match the number of rules in the document.");
  }
  // Validate every vector before the first write; a bad one would otherwise
  // fail halfway through the passage inserts.
  const literals = embeddings.map((vector) => vectorLiteral(vector, model));

  const saved = await client.query<{ version: number }>(
    `INSERT INTO public.policy_documents AS d
       (org_id, document_id, title, source_file, content, version, updated_at)
     VALUES ($1, $2, $3, $4, $5, 1, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       source_file = EXCLUDED.source_file,
       version = d.version + CASE WHEN d.content IS DISTINCT FROM EXCLUDED.content THEN 1 ELSE 0 END,
       updated_at = CASE WHEN d.content IS DISTINCT FROM EXCLUDED.content THEN now() ELSE d.updated_at END,
       content = EXCLUDED.content
     RETURNING d.version`,
    [orgId, documentId, title, sourceFile, content],
  );
  const version = saved.rows[0]?.version;
  if (!version) throw new Error(`The document ${documentId} was not saved.`);

  await client.query(
    "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
    [orgId, documentId],
  );
  for (const [index, rule] of rules.entries()) {
    await client.query(
      `INSERT INTO public.policy_passages
         (org_id, document_id, line, content, embedding, embedding_model, updated_at)
       VALUES ($1, $2, $3, $4, $5::vector, $6, now())`,
      [orgId, documentId, rule.line, rule.content, literals[index], model],
    );
  }

  return { documentId, title, version, passageCount: rules.length };
}

function vectorLiteral(vector: number[], model: string): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new RangeError(`${model} vectors have ${EMBEDDING_DIMENSIONS} numbers; received ${vector.length}.`);
  }
  if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw new RangeError(`${model} vectors must contain only finite numbers.`);
  }
  return JSON.stringify(vector);
}

function similarityOf(value: unknown): number {
  const similarity = Number(value);
  if (!Number.isFinite(similarity)) throw new Error("The search returned an invalid similarity score.");
  // Four places are enough to compare and display; keep the JSON small.
  return Math.round(similarity * 10_000) / 10_000;
}

/**
 * Find the nearest policy passages for one company.
 *
 * The caller must pass a client already inside `forTenant`, so the company is
 * set for row-level security, and the vector was made outside the transaction.
 * `org_id` is repeated in the WHERE clause as a second, visible scope. The
 * model filter is not optional: vectors from two models cannot be compared.
 */
export async function searchPolicyPassages(
  client: Client,
  orgId: string,
  questionVector: number[],
  model: string,
): Promise<PolicySearch> {
  const result = await client.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT p.document_id, d.title, p.line, p.content,
            1 - (p.embedding <=> $2::vector) AS similarity
       FROM public.policy_passages p
       JOIN public.policy_documents d
         ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1
        AND p.embedding_model = $3
        AND 1 - (p.embedding <=> $2::vector) >= $4
      ORDER BY p.embedding <=> $2::vector
      LIMIT ${POLICY_RESULT_LIMIT}`,
    [orgId, vectorLiteral(questionVector, model), model, policySimilarityThreshold(model)],
  );

  const passages = result.rows.map((row) => ({
    documentId: row.document_id,
    title: row.title,
    line: Number(row.line),
    content: row.content,
    similarity: similarityOf(row.similarity),
  }));
  if (passages.length === 0) {
    return { abstained: true, passages: [], message: POLICY_ABSTAIN_MESSAGE };
  }
  return {
    abstained: false,
    passages,
    message: `Found ${passages.length} policy passage${passages.length === 1 ? "" : "s"}. Cite the document and line of every passage you use.`,
  };
}

/**
 * Find products by meaning in one company's catalog. Passages and questions
 * use the same model, and a product without a description of that model is
 * never compared.
 */
export async function findProductsByMeaning(
  client: Client,
  orgId: string,
  questionVector: number[],
  model: string,
  limit = 5,
): Promise<ProductSearch> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw new RangeError("Ask for between 1 and 10 products.");
  }

  const result = await client.query<{
    product_id: string;
    product_sku: string;
    product_name: string;
    list_price: string;
    category_name: string;
    description: string;
    similarity: number;
  }>(
    `SELECT p.product_id::text AS product_id, p.product_sku, p.product_name,
            p.list_price::numeric(12,2)::text AS list_price, c.category_name,
            p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
       FROM public.products p
       JOIN public.categories c USING (org_id, category_id)
      WHERE p.org_id = $1
        AND p.description_embedding IS NOT NULL
        AND p.description_embedding_model = $3
        AND 1 - (p.description_embedding <=> $2::vector) >= $4
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $5`,
    [orgId, vectorLiteral(questionVector, model), model, productSimilarityThreshold(model), limit],
  );

  const matches = result.rows.map((row) => ({
    productId: row.product_id,
    sku: row.product_sku,
    name: row.product_name,
    price: row.list_price,
    category: row.category_name,
    description: row.description,
    similarity: similarityOf(row.similarity),
  }));
  return {
    matches,
    message: matches.length === 0
      ? PRODUCT_EMPTY_MESSAGE
      : `Found ${matches.length} product${matches.length === 1 ? "" : "s"}. Mention the SKU or name of every product you recommend.`,
  };
}
