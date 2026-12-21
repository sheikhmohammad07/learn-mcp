# Step 12 notes: Background Work with Queues

Live server: https://learn-mcp-step-12.sheikhmohammad07.workers.dev/mcp (deploy built; final publish is blocked until BETTER_AUTH_SECRET and BETTER_AUTH_URL are supplied for the new worker, e.g. `npx cf deploy --secrets-file .dev.vars` from `step-12-queues/`)
Route: On my own (update if different)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

Step 12 adds background order imports to the Stockroom MCP server on Cloudflare Workers + Queues. The `/mcp` handler stays stateless (`createMcpHandler`); the queue does the slow work after the tool returns.

- **Producer tool (`bulk_import_orders`):** takes CSV text, validates the header/size/row limits (`order_date,customer_email,product_sku,quantity`, max 100,000 chars / 1,000 rows), checks the signed-in user's role may import (`owner/admin/member`), creates an `imports` row in Neon for the current company (`tenant.orgId`, `tenant.userId`), splits rows into batches of 50, wraps each batch in the step-7 tenant envelope (`createTenantEnvelope`), enqueues with `env.ORDER_IMPORTS_QUEUE.sendBatch`, and returns the `importId` immediately. On queue failure it marks the import refused. Tool annotations: `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false`.
- **Consumer (`src/import-queue.ts`, exported as `queue()` in `src/index.ts`):** validates each message shape, resolves the tenant route from D1, re-checks live membership/role in D1 before writing, and refuses the import (with reason) if the starter is no longer a member or no longer has an import-capable role. Valid rows are inserted through the step-7 tenant router (`withTenantDatabase`, RLS applies). Bad rows are recorded as failed with reasons; the import keeps going.
- **Idempotency:** `import_rows` is keyed by `(org_id, import_id, row_number)` and inserts use `ON CONFLICT DO NOTHING`; orders carry `import_id`/`import_row_number` with a unique index (`orders_import_row_unique`), so a redelivered batch cannot create duplicate orders.
- **DLQ consumer:** the dead-letter queue handler marks each not-yet-recorded row in a dead-lettered batch as failed ("failed after several attempts / moved to the dead-letter queue") and refreshes status, so an exhausted import finishes instead of waiting forever.
- **Status tool (`get_import_status`):** read-only; returns rows done/failed/pending, finished flag, refusal reason, and failed rows (row number + reason) for the signed-in user's imports only. Failures are capped/summarized (`MAX_FAILURES_SHOWN = 10`, `failuresTruncated` + `failureSummary`) to keep the response small.
- **Schema:** `db/migrations/019_order_imports.sql` adds `public.imports` and `public.import_rows` (tenant RLS, connector grants) and links `public.orders` to an import row.

Commands (run inside `step-12-queues/`):
- `npm install`
- `npm run dev`
- `npm test`
- `npm run typecheck`
- `npm run db:migrate:all`
- `npm run deploy` (builds widgets, then `cf deploy`)

Deploy/infra notes (2026-12-20): `npm run deploy` built the widgets and worker bundle successfully, but the first `cf deploy` attempt failed because the account needed a `workers.dev` subdomain; after confirming `sheikhmohammad07.workers.dev`, a retry built but could not publish because the new worker still needs `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` (secrets must be supplied by hand, e.g. `npx cf deploy --secrets-file .dev.vars`). Queue backlog checked with `npx cf queues metrics get`: `learn-mcp-step-12-order-imports` (`2a69de7459f24798a22e4a36242cc182`) and `learn-mcp-step-12-order-imports-dlq` (`91e6873db3434064b2b0726e3fca9e4c`) both reported `{"backlog_count":0,"backlog_bytes":0,"oldest_message_timestamp_ms":0}`.

## Tenant isolation

Every queued message carries the step-7 tenant envelope (`orgId`, `userId`, `requestId`) created from the verified tenant context. The consumer resolves the company route from D1 and runs work through `withTenantDatabase(route, ...)` so row-level security applies; it also locks/checks the import by `org_id` and confirms `created_by` matches the envelope user before applying rows. Cross-tenant writes are blocked by the tenant route + RLS + import ownership checks. (Cross-tenant suite status: TODO - run and record.)

## Authority at run time

Before applying a batch (and before marking DLQ rows), the consumer re-checks the starter's current membership/role in D1 (`lookupMemberRole` + `importRefusalReason`). If the user is gone or their role can no longer import, it refuses the import with a reason and does not write orders. The `applyImportBatch` path also refuses/skips when the import owner does not match. A dedicated automated test that removes the user mid-import and confirms remaining batches are refused is still TODO (I need to add/record it).

## Retry vs no-retry (consumer)

- **Retry (`message.retry()` / thrown error):** transient failures where a later attempt may succeed and no final business decision was made — D1 lookup errors, tenant DB connection/transaction/SQL errors, or unexpected exceptions while applying/recording a batch.
- **No retry (`message.ack()`):** permanent/decided cases — schema-invalid message, unknown tenant route, missing/not-owned/closed import, or authority lost after the refusal is recorded. Bad CSV rows / unknown customer/SKU are not retried as messages; each row is recorded failed with a reason and the batch continues.

## Client testing

Status: pending (worker publish blocked on secrets; manual Claude/ChatGPT run still needed).

Sample CSV (deliberately bad rows):
```csv
order_date,customer_email,product_sku,quantity
2025-13-40,bad-date@example.com,SKU-1001,2
2025-06-15,nobody-missing@example.com,SKU-1001,1
2025-06-15,ada@example.com,SKU-DOES-NOT-EXIST,1
2025-06-15,ada@example.com,SKU-1001,0
2025-06-15,ada@example.com,SKU-1001,abc
```

Prompt (Claude): "Use `bulk_import_orders` with the sample CSV for my signed-in company, then call `get_import_status` for the returned import ID every few seconds until `finished` is true. Report rows done, rows failed (with reasons), and the final status."
Prompt (ChatGPT): same flow — call `bulk_import_orders` with the CSV, then poll `get_import_status` until finished and summarize total/done/failed/pending and each failed row reason.

- [ ] `claude.png` - bulk import started and status (including failed rows).
- [ ] `chatgpt.png` - bulk import started and status (including failed rows).

## File uploads (future)

`bulk_import_orders` currently takes CSV text in the tool argument, so the file passes through model context and must stay small. Once MCP File Uploads are supported by clients, I would change this to: tool returns a pre-signed upload target (e.g. Cloudflare R2 object under `org:<orgId>:imports/<importId>/source.csv`), the client uploads bytes directly over HTTPS, then a follow-up tool/queue message references that object key; the consumer would read/stream from R2 in batches instead of receiving CSV rows in the message body. The tenant envelope and RLS/ownership checks would still apply.

## My decisions

- Kept the step-12 implementation aligned with the repo pattern: stateless MCP handler, tenant envelope on every queue message, tenant-routed DB access (`withTenantDatabase`) so RLS applies, and live authority re-check before consequential background writes.
- Treated row-level validation/lookup failures as per-row recorded failures (not message retries), but treated infrastructure/DB/D1 failures as message retries so transient faults can recover and exhausted messages land in the DLQ.
- Added DLQ handling that marks rows failed and refreshes import status so an import cannot hang forever after retries are exhausted.
- Did not store or print secret values; deploy requires the user to supply `BETTER_AUTH_SECRET`/`BETTER_AUTH_URL` locally.

## Practice

Practice: TODO - answer the 15 step-12 practice questions before checking the key (format: 1 B, 2 D, 3 A, ...)

## Reflection

- What I learned: 
- What was hard, and how I got past it: 
- What I will learn next on my own: 
