# Step 11 notes: Per-User State with Durable Objects

Live server: https://learn-mcp-step-11.sheikhmohammad.workers.dev/mcp
Route: TODO - keep one: Semester edition, On my own, or FDE Hackathon
Hours: TODO - in class ___ h, at home ___ h, total ___ h

## What I built and how to run it

Step 11 adds a `UserState` Durable Object to the Stockroom server: one object per signed-in user in one company, holding that user's draft order and write-tool rate-limit counter. The `/mcp` handler stays stateless (`createMcpHandler`); the Durable Object holds state behind the verified tenant identity, not an MCP session.

- **Object and naming:** `UserState` is defined in `src/user-state.ts` with SQLite-backed storage and exported from `src/index.ts`. `cloudflare.config.ts` declares `exports.durableObject({ storage: "sqlite" })` and the `USER_STATE` binding. `userStateStub(tenant)` gets the object with `tenantObjectName(tenant)` (`org:<orgId>:user:<userId>`) from the verified tenant context, never from tool input.
- **Draft tools:** `add_to_draft` builds the draft over several calls, merging quantities for the same product, rejecting a different customer, and capping quantities and product count. `view_draft` is read-only. `clear_draft` discards the draft and cancels its alarm. `submit_draft` claims the draft, saves the order through the existing `createOrder` logic in Neon via `withTenantDatabase`, and clears the draft only after the save succeeds; on failure the claim is released and the draft stays.
- **Rate limit:** every write tool checks `UserState.consumeWrite` first: at most 20 write calls per user per rolling minute, tracked in the object. Refused calls return a recoverable MCP error telling the model how many seconds to wait. `view_draft` and other read-only tools do not count.
- **Alarm:** each draft change sets an alarm for 24 hours later. The alarm handler reschedules if the draft is still fresh; otherwise it deletes the draft. Clearing or submitting a draft cancels the alarm.

Commands, run inside `step-11-durable-objects/`:

- `npm install`
- `npm run dev` - local Worker
- `npm test` - builds the widgets, then runs Vitest in the Workers runtime
- `npm run typecheck`
- `npm run db:migrate:all` - applies the Neon migrations across the shared and enterprise databases
- `npm run deploy` - builds the widgets and deploys the Worker `learn-mcp-step-11`

Deployment (2026-12-20): Worker `learn-mcp-step-11` with its own D1 (`learn-mcp-step-11-auth`), KV (`learn-mcp-step-11-settings`), two Hyperdrive configs with query caching off, and its own Neon branches (`step-11` and `step-11-dev`) on the shared and enterprise projects. Auth migrations 0001-0003 and Neon migration `017_rename_connector_role_for_step_11.sql` are applied to the step-11 resources. The deployed Durable Object namespace is `learn-mcp-step-11_UserState` (class `UserState`, SQLite storage enabled, namespace ID `bd0b01f76e914d4d9b281c26b5ab1da4`).

Live checks on 2026-12-20: an unauthenticated `POST /mcp` returns 401, `/sign-in` returns 200, and `/.well-known/oauth-protected-resource` returns 200.

## Build and test evidence

- `npm run typecheck`: passed (2026-12-20).
- `npm test`: 16 test files, 150 tests passed (2026-12-20).
- `test/user-state.test.ts` covers: the same user ID in two companies maps to separate objects; draft merging, customer mismatch and limits; clearing cancels the alarm; an early alarm reschedules and a draft untouched for 24 hours is deleted; the rolling 20-per-minute limit with retry delay; 25 truly simultaneous `consumeWrite` calls allow exactly 20; MCP draft tools and their annotations; read-only `view_draft` is not counted while write tools are; a failed submit keeps the draft and a successful submit clears it; two simultaneous submits produce one saved order; and the `USER_STATE` binding is present.
- `test/tenancy/cross-tenant.test.ts` still passes, including the schema check that tool inputs never accept tenant identity fields.

## Tenant isolation

Every Durable Object is named by `tenantObjectName` from the verified company and user IDs (`org:<orgId>:user:<userId>`), never from tool input. No tool schema accepts a company or user ID. The cross-tenant suite passes.

The automated test `keeps the same user ID in two companies on separate objects` writes drafts for the same user ID in two companies and confirms each object keeps only its own draft, while another user in the same company sees none.

## Client testing

Status: pending manual testing in Claude and ChatGPT after deploy.

- Claude (claude.ai or Claude Desktop): TODO - test the draft flow (build over several messages, view, submit) and the rate-limit error, then record the result here.
- ChatGPT custom MCP server: TODO - test the same draft flow and rate-limit error, then record the result here.
- Screenshots:
  - [ ] `claude.png` - draft built over several messages and submitted, plus the rate-limit error.
  - [ ] `chatgpt.png` - the same draft flow and rate-limit error.

Prompts used for testing (after connecting the live `/mcp` URL, signing in and choosing a company):

1. Draft flow: "Use the MCP tools of this connector. First look up one real customer and two real products for my company (for example with search_order_options or find_products) and tell me their IDs. Then use add_to_draft to start a draft order for that customer with 2 units of the first product. Do not submit yet. Show me the draft with view_draft." Then ask to add 3 more of the first product and 1 of the second, view the draft (the first product's quantity should merge), submit it with `submit_draft`, and view the draft again to confirm it is empty.
2. Rate limit: "Use only add_to_draft for the next 40 calls. Using the same customer and first product, make 40 separate add_to_draft calls, each adding 1 unit. Send them in parallel batches if your client supports that; otherwise send them back-to-back as fast as you can without waiting between calls. If a call returns a rate-limit error, do not stop and do not retry that call - continue until you have made all 40 calls. Then tell me how many succeeded, how many were rejected, and quote the exact error message from the first rejection."

## My decisions

Draft from the build - rewrite in your own words, including anything you changed, refused or fixed:

- Kept `UserState` methods to storage-only work (no network or database awaits), so each read-modify-write is atomic within the single object that handles a user's calls.
- Naming uses `org:<orgId>:user:<userId>` from the verified tenant context, never a tool argument, so a user cannot reach another user's or company's object.
- Submit uses a short claim (`beginSubmit` / `finishSubmit` / `cancelSubmit`) so only one simultaneous submit can create an order, while a failed save keeps the draft for correction.
- The draft is cleared only after `createOrder` succeeds; a failed database save releases the claim and leaves the draft intact.
- Read-only `view_draft` is not rate-limited, while every write tool is checked at its start before any mutation.
- The alarm reschedules itself if it fires before the draft's 24-hour expiry, and is cancelled when the draft is cleared or submitted.

## Practice

TODO - answer the fifteen practice questions in the step README on your own first, then write one line here in the form:

Practice: TODO - your answers, for example 1 B, 2 D, 3 A

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
