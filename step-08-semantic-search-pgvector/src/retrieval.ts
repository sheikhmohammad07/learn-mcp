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

/**
 * The lowest cosine similarity that still counts as an answer, per model.
 * A different model places meaning differently, so it needs its own number.
 *
 * Measured with `npm run eval:retrieval` on the twelve-question set: with
 * bge-m3 the off-topic questions peaked at 0.24 and 0.26, while the weakest
 * real answer scored 0.70, so 0.50 sits in the middle of that gap. With the
 * test embedder the same gap runs from 0.23 to 0.41, so its threshold is 0.30.
 * Both keep every answer and every abstention correct; a change that moves
 * either gap should move these numbers with it.
 */
const POLICY_SIMILARITY_THRESHOLDS: Readonly<Record<string, number>> = {
  [REAL_EMBEDDING_MODEL]: 0.5,
  [TEST_EMBEDDING_MODEL]: 0.3,
};

/**
 * The same idea for product descriptions. A code question (`matchedBy:
 * "words"`) never depends on this number, because the SKU match does not use
 * the embedding at all.
 */
const PRODUCT_SIMILARITY_THRESHOLDS: Readonly<Record<string, number>> = {
  [REAL_EMBEDDING_MODEL]: 0.35,
  [TEST_EMBEDDING_MODEL]: 0.15,
};

/**
 * The lowest cosine similarity that still counts as an answer, per model;
 * see the note above for how the two policy values were measured.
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

/**
 * The policy search query, shared with `npm run explain:search` so the plan
 * that script prints is the plan the tool runs. $1 company, $2 question
 * vector, $3 model, $4 threshold.
 */
export const POLICY_SEARCH_SQL = `SELECT p.document_id, d.title, p.line, p.content,
           1 - (p.embedding <=> $2::vector) AS similarity
      FROM public.policy_passages p
      JOIN public.policy_documents d
        ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
       AND p.embedding_model = $3
       AND 1 - (p.embedding <=> $2::vector) >= $4
     ORDER BY p.embedding <=> $2::vector
     LIMIT ${POLICY_RESULT_LIMIT}`;

/** The product search query, shared with `npm run explain:search`. */
export const PRODUCT_SEARCH_SQL = `SELECT p.product_id::text AS product_id, p.product_sku, p.product_name,
           p.list_price::numeric(12,2)::text AS list_price, c.category_name,
           coalesce(p.description, '') AS description,
           1 - (p.description_embedding <=> $2::vector) AS similarity
      FROM public.products p
      JOIN public.categories c USING (org_id, category_id)
     WHERE p.org_id = $1
       AND p.description_embedding IS NOT NULL
       AND p.description_embedding_model = $3
       AND 1 - (p.description_embedding <=> $2::vector) >= $4
     ORDER BY p.description_embedding <=> $2::vector
     LIMIT $5`;

export type PolicySearch = {
  /** True when nothing was close enough to answer, so the model must say so. */
  abstained: boolean;
  passages: PolicyPassageMatch[];
  message: string;
};

export const POLICY_ABSTAIN_MESSAGE =
  "No policy passage matched this question closely enough. Tell the user the company's policies do not cover it, and do not guess or use general knowledge.";

/** Which search found the product, so the model can trust a code match. */
export type ProductMatchSource = "meaning" | "words" | "both";

export type ProductMatch = {
  productId: string;
  sku: string;
  name: string;
  price: string;
  category: string;
  description: string;
  /** Cosine similarity of the description; 0 when only the words matched. */
  similarity: number;
  matchedBy: ProductMatchSource;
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
  threshold = policySimilarityThreshold(model),
): Promise<PolicySearch> {
  // Row-level security and the model filter run after an HNSW graph walk, so
  // ask pgvector to keep walking until this company has enough rows instead of
  // returning fewer than asked. Harmless while the planner chooses a seq scan.
  await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
  const result = await client.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    POLICY_SEARCH_SQL,
    [orgId, vectorLiteral(questionVector, model), model, threshold],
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

  // Same reason as the policy search: filters are applied after the graph
  // walk, so keep asking for more candidates until the limit is filled.
  await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
  const result = await client.query<{
    product_id: string;
    product_sku: string;
    product_name: string;
    list_price: string;
    category_name: string;
    description: string;
    similarity: number;
  }>(
    PRODUCT_SEARCH_SQL,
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
    matchedBy: "meaning" as const,
  }));
  return {
    matches,
    message: matches.length === 0
      ? PRODUCT_EMPTY_MESSAGE
      : `Found ${matches.length} product${matches.length === 1 ? "" : "s"} by meaning. Mention the SKU or name of every product you recommend.`,
  };
}

/**
 * Words an embedding blurs: a product code such as "P-102" is a handful of
 * characters, and the model sees it as ordinary tokens. Search by words
 * compares them with the SKU and the name directly, which is exact.
 *
 * The phrase (the whole question) only counts when it is short enough to be a
 * name; a long question would match almost nothing.
 */
const MAX_PHRASE_CHARACTERS = 40;
const MAX_SEARCH_TOKENS = 12;
const MIN_TOKEN_CHARACTERS = 2;

/**
 * Function words carry no product meaning. Searching on "for" or "the" would
 * match every description, so an off-topic question would still return five
 * products instead of nothing.
 */
const PRODUCT_SEARCH_STOP_WORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "but", "by", "can", "do",
  "does", "for", "from", "has", "have", "how", "i", "if", "in", "into", "is",
  "it", "its", "may", "me", "my", "of", "on", "or", "our", "should", "so",
  "some", "than", "that", "the", "their", "them", "then", "there", "these",
  "they", "this", "those", "to", "us", "was", "we", "were", "what", "when",
  "where", "which", "who", "why", "will", "with", "would", "you", "your",
]);

export function productSearchTerms(query: string): { phrase: string; tokens: string[] } {
  const trimmed = query.trim().toLowerCase();
  const phrase = trimmed.length <= MAX_PHRASE_CHARACTERS ? trimmed : "";
  const tokens = [...new Set(
    trimmed
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= MIN_TOKEN_CHARACTERS && !PRODUCT_SEARCH_STOP_WORDS.has(token)),
  )].slice(0, MAX_SEARCH_TOKENS);
  return { phrase, tokens };
}

/**
 * Find products whose SKU, name or description contains the words in the
 * question. Runs inside the caller's tenant transaction, so it sees only this
 * company's catalog. An exact or partial code match outranks a word that also
 * appears in a description.
 */
export async function searchProductsByWords(
  client: Client,
  orgId: string,
  query: string,
  limit = 5,
): Promise<ProductSearch> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw new RangeError("Ask for between 1 and 10 products.");
  }
  const { phrase, tokens } = productSearchTerms(query);
  if (phrase.length === 0 && tokens.length === 0) {
    return { matches: [], message: PRODUCT_EMPTY_MESSAGE };
  }

  const result = await client.query<{
    product_id: string;
    product_sku: string;
    product_name: string;
    list_price: string;
    category_name: string;
    description: string | null;
    score: number;
  }>(
    `SELECT p.product_id::text AS product_id, p.product_sku, p.product_name,
            p.list_price::numeric(12,2)::text AS list_price, c.category_name,
            p.description,
            ( CASE WHEN lower(p.product_sku) = $2 THEN 1000 ELSE 0 END
            + CASE WHEN EXISTS (
                  SELECT 1 FROM unnest($3::text[]) AS q(token)
                   WHERE lower(p.product_sku) LIKE '%' || q.token || '%'
                ) THEN 100 ELSE 0 END
            + CASE WHEN length($2) > 0 AND lower(p.product_name) LIKE '%' || $2 || '%' THEN 50 ELSE 0 END
            + ( SELECT count(*) FROM unnest($3::text[]) AS q(token)
                 WHERE lower(p.product_name) LIKE '%' || q.token || '%' ) * 5
            + ( SELECT count(*) FROM unnest($3::text[]) AS q(token)
                 WHERE lower(coalesce(p.description, '')) LIKE '%' || q.token || '%' )
            ) AS score
       FROM public.products p
       JOIN public.categories c USING (org_id, category_id)
      WHERE p.org_id = $1
        AND ( ( length($2) > 0 AND lower(p.product_sku) = $2 )
           OR EXISTS (
                 SELECT 1 FROM unnest($3::text[]) AS q(token)
                  WHERE lower(p.product_sku) LIKE '%' || q.token || '%'
                     OR lower(p.product_name) LIKE '%' || q.token || '%'
                     OR lower(coalesce(p.description, '')) LIKE '%' || q.token || '%'
              )
           OR ( length($2) > 0 AND lower(p.product_name) LIKE '%' || $2 || '%' ) )
      ORDER BY score DESC, p.product_name
      LIMIT $4`,
    [orgId, phrase, tokens, limit],
  );

  const matches = result.rows.map((row) => ({
    productId: row.product_id,
    sku: row.product_sku,
    name: row.product_name,
    price: row.list_price,
    category: row.category_name,
    description: row.description ?? "",
    // A word match carries no similarity; saying 0.00 is honest, and the
    // matchedBy field tells the model how the product was found.
    similarity: 0,
    matchedBy: "words" as const,
  }));
  return {
    matches,
    message: matches.length === 0
      ? PRODUCT_EMPTY_MESSAGE
      : `Found ${matches.length} product${matches.length === 1 ? "" : "s"} by words. Mention the SKU or name of every product you recommend.`,
  };
}

/** Reciprocal rank fusion: a list's weight falls with its rank position. */
const RRF_K = 60;

/**
 * Weight added when a product's SKU contains a code from the question. It is
 * larger than one rank-1 fusion weight (1 / 61), so an exact code match wins
 * outright instead of tying with the nearest match by meaning.
 */
const CODE_MATCH_BONUS = 0.05;

/** A token that looks like part of a product code, such as "102" in P-102. */
const CODE_TOKEN = /^(?=.*\d)[a-z0-9]{3,}$/;

function codeTokensOf(question: string): string[] {
  return productSearchTerms(question).tokens.filter((token) => CODE_TOKEN.test(token));
}

/**
 * Search by meaning and by words, then merge the two lists with reciprocal
 * rank fusion. A product code is found exactly by words and only roughly by
 * meaning, so a question that names a SKU needs both searches; fusing by rank
 * keeps one search from flooding the other.
 *
 * Under RRF a rank-1 meaning match and a rank-1 word match score exactly the
 * same, so a product whose SKU contains a code from the question gets a bonus
 * and wins. Naming a code is the strongest thing a user can ask for.
 */
export async function findProducts(
  client: Client,
  orgId: string,
  questionVector: number[],
  model: string,
  question: string,
  limit = 5,
): Promise<ProductSearch> {
  const codeTokens = codeTokensOf(question);
  const isCodeMatch = (match: ProductMatch): boolean =>
    codeTokens.some((token) => match.sku.toLowerCase().includes(token));

  // One client, one tenant transaction: the two queries run in order and see
  // the same company.
  const byMeaning = await findProductsByMeaning(client, orgId, questionVector, model, limit);
  const byWords = await searchProductsByWords(client, orgId, question, limit);

  const fused = new Map<string, { match: ProductMatch; score: number; sources: Set<ProductMatchSource> }>();
  const add = (match: ProductMatch, source: ProductMatchSource, rank: number) => {
    const entry = fused.get(match.productId) ?? { match, score: 0, sources: new Set<ProductMatchSource>() };
    entry.score += 1 / (RRF_K + rank) + (isCodeMatch(match) ? CODE_MATCH_BONUS : 0);
    entry.sources.add(source);
    fused.set(match.productId, entry);
  };
  byMeaning.matches.forEach((match, index) => add(match, "meaning", index + 1));
  byWords.matches.forEach((match, index) => add(match, "words", index + 1));

  const matches = [...fused.values()]
    .sort((left, right) =>
      right.score - left.score
      || left.match.similarity - right.match.similarity
      || left.match.name.localeCompare(right.match.name))
    .slice(0, limit)
    .map(({ match, sources }) => ({
      ...match,
      matchedBy: sources.size > 1 ? "both" as const : match.matchedBy,
    }));

  return {
    matches,
    message: matches.length === 0
      ? PRODUCT_EMPTY_MESSAGE
      : `Found ${matches.length} product${matches.length === 1 ? "" : "s"} by meaning and by words. Mention the SKU or name of every product you recommend.`,
  };
}
