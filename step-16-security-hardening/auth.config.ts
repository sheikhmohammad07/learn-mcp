import { createAuth } from "./src/auth-config";

// The CLI needs plugin schemas, not a live Worker binding. Runtime auth uses
// the per-Worker D1 binding from src/auth.ts.
function emptyStatement() {
  const statement = {
    bind() { return statement; },
    async first() { return null; },
    async all() { return { results: [], meta: { changes: 0, last_row_id: null } }; },
    async raw() { return []; },
    async run() { return { success: true, meta: { changes: 0 } }; },
  };
  return statement;
}

export const auth = createAuth({
  BETTER_AUTH_SECRET: "schema-generation-only-secret-never-used-at-runtime",
  BETTER_AUTH_URL: "http://localhost:8787",
  AUTH_DB: {
    prepare: emptyStatement,
    async batch() { return []; },
    async exec() { return { count: 0, duration: 0 }; },
  } as unknown as D1Database,
}).auth;
