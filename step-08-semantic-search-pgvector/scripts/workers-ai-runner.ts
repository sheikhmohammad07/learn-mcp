import type { EmbeddingModelRunner } from "../src/embeddings";

/**
 * A Workers AI client for scripts run on this machine.
 *
 * The Worker itself uses its `AI` binding, but a Node script has no binding, so
 * it calls the REST API with a token. The token lives in the git-ignored
 * .migration.vars and is named WORKERS_AI_API_TOKEN so Wrangler never picks it
 * up for a deploy.
 */
export function workersAiRunner(accountId: string, token: string): EmbeddingModelRunner {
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
