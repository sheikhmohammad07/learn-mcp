/** A citation points at a physical line in the source document. */
export type PolicyRule = {
  /** The 1-based line in the source text, so "Discounts, line 4" can be checked. */
  line: number;
  content: string;
};

export type ParsedPolicy = {
  title: string;
  rules: PolicyRule[];
};

const MAX_DOCUMENT_CHARACTERS = 20_000;
const MAX_RULES = 200;
const MAX_RULE_CHARACTERS = 4_000;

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
