# Step 11: Per-User State with Durable Objects

## Summary

The current server is stateless between MCP calls: every request builds a fresh server through `createMcpHandler`, and anything that must persist across calls lives in Neon, KV or D1. Two kinds of state do not fit those stores well:

- A **draft order** a user builds over several messages must be strongly consistent and private to that user in their company, and should not become a real order until they submit it.
- An **exact per-user rate limit** on write tools must count simultaneous calls correctly. KV is eventually consistent, so two concurrent calls can both read the same stale count.

This step adds a `UserState` Durable Object: one named instance per signed-in user in one company, with SQLite-backed storage, holding the draft and the write-call counter. `/mcp` stays stateless; application state lives in the object behind the verified tenant identity, not in an MCP session.

## Durable Objects in plain terms

- **One object per name.** `env.USER_STATE.getByName(name)` always reaches the same object for that name, wherever it runs.
- **Storage.** Each object has private durable storage. With `exports.durableObject({ storage: "sqlite" })`, that storage is SQLite-backed; stored data survives eviction and restarts. In-memory class fields do not survive eviction.
- **Consistency and single-threaded delivery.** One object handles one event at a time, and the runtime holds incoming events while storage operations are pending. Read-modify-write methods that only await this object's storage are atomic with respect to other calls for the same object, including genuinely simultaneous calls.
- **Alarms.** An object can schedule an alarm; Cloudflare wakes the object even when no requests arrive and runs its `alarm()` method.

## Plan

### 1. Object class, naming and binding

- Define `UserState extends DurableObject<Env>` in `src/user-state.ts`.
- Name each object with the existing step 7 `tenantObjectName` helper: `org:<orgId>:user:<userId>`.
- The name comes only from the verified tenant context resolved from the request token and live membership records, never from tool input. Including both company and user means the same user ID in two companies gets two separate objects, and a user cannot address another user's or company's state; it also means no tool schema accepts a company or user ID.
- Add `exports: { UserState: exports.durableObject({ storage: "sqlite" }) }` and a `USER_STATE` Durable Object binding to `cloudflare.config.ts`, and export `UserState` from the Worker entrypoint (`src/index.ts`).
- Add `userStateStub(tenant)` in `src/user-state.ts` to call `getByName(tenantObjectName(tenant))`, typing the stub for the generated methods.

### 2. Stateless handler versus old `McpAgent`

- Keep `createMcpHandler` (the stateless handler): each HTTP request is independent and no MCP session state is kept in a Worker instance or object.
- The old `McpAgent` pattern created one Durable Object per MCP session for protocol/session state and connections. Here the Durable Object is not tied to a session or connection; it is keyed by the authenticated user and company, so the same state is found from Claude, ChatGPT or any other client session, and a reconnect does not lose the draft or reset the rate limit.

### 3. Draft order tools

Keep the draft in the user's `UserState` object. Add four tools:

- **`add_to_draft`** (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`): validates with Zod (`customerId`, optional `orderDate`, 1-50 items with positive product IDs and quantities 1-10,000). Creates the draft or adds to it. Items for the same product merge quantities; a different `customerId` than the existing draft is rejected with a clear message to clear the draft first; merged quantity or product count limits are enforced.
- **`view_draft`** (`readOnlyHint: true`, `destructiveHint: false`): read-only, returns the draft or `null`, does not count toward the write limit.
- **`clear_draft`** (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`): discards the draft, cancels its alarm and reports whether a draft existed. Refused while a submit is in progress. Submitted orders are unaffected.
- **`submit_draft`** (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`): validates there is a draft, claims it so a second simultaneous submit cannot create a second order, saves the order in Neon by calling the same `createOrder` logic as `create_order` inside `withTenantDatabase` (RLS tenant context, current catalog prices, atomic order and lines), and clears the draft only after the save succeeds. If saving fails, the claim is released and the draft is kept so the user can correct or retry it. An expired submit claim (older than two minutes) may be taken over so a crash does not lock the draft forever.

Share order-item validation between `src/sales.ts` and `src/user-state.ts`, and register the new input schemas in `src/tool-input-schemas.ts` so the cross-tenant schema checks cover them.

### 4. Per-user write rate limit

- Enforce at most 20 write-tool calls per user per rolling 60-second window, stored in `UserState`.
- On each call, prune timestamps older than 60 seconds; allow and record the call if fewer than 20 remain, otherwise return `allowed: false` with a `retryAfterSeconds` until the oldest call in the window expires (at least 1 second).
- Check at the start of every write tool handler, before authorization checks or any database/storage mutation: `add_policy_document`, `create_order`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_to_draft`, `clear_draft`, `submit_draft`. Read-only tools are not counted.
- Return a clear, recoverable MCP tool error: `Rate limit reached: at most 20 write calls per user per minute. Try again in N seconds.` If the limiter object cannot be reached, return a recoverable retry message.
- Because the counter lives in one object per user and methods only touch storage, genuinely simultaneous calls are serialized and exactly 20 pass.

### 5. Draft cleanup alarm

- On every draft change, store `updatedAt` and set the alarm for `updatedAt + 24 hours`.
- On clear or successful submit, delete the draft and delete the alarm.
- `alarm()` loads the draft: if none exists, delete the alarm; if it is not yet 24 hours old (early alarm or later touch), reschedule for its real expiry; otherwise delete the draft and clear the alarm.
- When no requests arrive, Cloudflare may evict the object from memory but keeps its storage and alarm. The alarm wakes the object at expiry, clears the stale draft, and the object can be evicted again.

## Test plan and acceptance

Run inside `step-11-durable-objects/`:

- `npm run typecheck` passes with the generated binding types.
- `npm test` passes all existing tests plus new tests in `test/user-state.test.ts`:
  - same user ID in two companies uses separate objects and drafts, and another user in the same company sees none;
  - draft merging, customer mismatch rejection, quantity and product limits;
  - clearing cancels the alarm;
  - an early alarm reschedules, and a draft aged past 24 hours is deleted by the alarm;
  - rolling-window limit: 20 allowed, 21st refused with retry delay, refills after 60 seconds; 25 truly simultaneous calls allow exactly 20;
  - MCP tools list the intended annotations; `view_draft` is not counted while write tools are (including the 21st write rejected before mutation);
  - submit returns `empty` without a draft, keeps the draft on failed save, clears it on success, allows only one of two simultaneous submits to save, and locks the draft while a claim is active;
  - the `USER_STATE` binding exists in the runtime.
- Existing cross-tenant suite still passes with the new tools in the input-schema map.
- No deploy until requested; after deploy, verify unauthenticated `/mcp` returns 401 and show the Durable Object namespace with `npx cf durable-objects namespaces list`.

## Assumptions

- State must not be kept in Worker memory between requests; all per-user state lives in `UserState` storage.
- Drafts and rate-limit windows are small per-user state, not business records; real orders stay in Neon.
- `UserState` methods do not perform network or database I/O, so atomicity depends only on per-object serialization and storage calls.
- Existing sales tools and their annotations/behaviour stay otherwise unchanged.
