# Step 12 plan: background order imports with Cloudflare Queues

> Read from the Cloudflare Queues docs on 2026-12-20:
> [Queues overview](https://developers.cloudflare.com/queues/),
> [delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/),
> [batching, retries and delays](https://developers.cloudflare.com/queues/configuration/batching-retries/),
> [dead-letter queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/),
> [limits](https://developers.cloudflare.com/queues/platform/limits/) and
> [pricing](https://developers.cloudflare.com/queues/platform/pricing/).

## 1. The concepts in plain words

### Producer

A producer is the code that puts a message on a queue. In this server it is the
`bulk_import_orders` tool: it writes one message per group of CSV rows, then
returns. The producer does not wait for the rows to be inserted, so the chat
gets an answer in about a second even when the import has a thousand rows.

The Worker holds a **binding** to the queue (`ORDER_IMPORTS_QUEUE`) and calls
`send()` for one message or `sendBatch()` for several. `sendBatch()` accepts at
most 100 messages or 256 KB in one call. A send can fail with `Too Many
Requests` when the queue's throughput limit is exceeded, or `Storage Limit
Exceeded` when the queue's backlog is full, so the tool handles a failed send
instead of pretending the import started.

### Consumer

A consumer is the code that reads messages later. It is a `queue()` handler in
the same Worker that serves `/mcp`. Cloudflare pushes a **batch of messages** to
that handler. Each message has a `body`, an `attempts` count, `ack()` and
`retry()`; the whole batch also has `ackAll()` and `retryAll()`.

A queue has one consumer. That is why this step uses a queue name containing
`step-12`: if two deployed steps shared `order-imports`, one step's consumer
would take the other step's messages.

### Batching (two different batches)

There are two unrelated batch sizes in this design, and mixing them up causes
most of the confusion:

1. **Queue batch** — how many messages the consumer receives in one invocation.
   `max_batch_size` defaults to 10 messages (maximum 100), and
   `max_batch_timeout` defaults to 5 seconds (maximum 60). Whichever limit is
   reached first triggers delivery. An empty queue does not invoke the
   consumer at all.
2. **Import batch** — how many CSV rows travel inside one message. This plan
   uses 50 rows per message, chosen by the producer, independent of the queue
   settings.

With a queue batch of 10 messages and 50 rows per message, one consumer
invocation handles at most 500 rows. That keeps each database transaction and
each invocation comfortably inside the free plan's limits.

### At-least-once delivery

Queues guarantees that a message is delivered **at least once**. In rare cases
the same message can arrive twice: a consumer can finish the work and then fail
before acknowledging it, or the platform can redeliver after a timeout. Exactly
once delivery is possible in principle but costs extra coordination and
latency, so Queues does not promise it.

The practical rule: **every write must be safe to repeat**. The docs recommend
generating a unique ID when writing the message and using it as a primary key
or idempotency key. This plan uses the import ID plus the CSV row number as
that key, enforced by database constraints rather than by hoping duplicates do
not happen.

### Retries

If a consumer throws, or does not acknowledge a message, Queues retries it. The
default is 3 attempts per message (`max_retries`, maximum 100). By default the
**whole batch** is retried unless individual messages were acknowledged, which
is why this consumer acknowledges each message separately.

A consumer can also call `retry()` on one message to put only that message back
without failing the rest of the batch. Each message exposes `attempts`, so a
consumer can add exponential backoff by passing `delaySeconds` to `retry()`.
Retries are not free: every retry is another read operation.

After the retry limit:

- with no dead-letter queue, the message is deleted permanently;
- with a dead-letter queue, the message is written there instead.

### Dead-letter queue (DLQ)

A DLQ is an ordinary queue that receives messages which reached the retry
limit. It must be in the same jurisdiction as the source queue, and Cloudflare
creates it automatically if the name does not exist. A DLQ needs its **own
consumer**: messages on a DLQ with no consumer are kept for four days on the
paid plan, but the free plan's message retention is 24 hours and is not
configurable, so on this bootcamp's free plan they disappear after at most a
day.

Without a DLQ, a failed batch simply vanishes and the import can stay
`processing` forever. This plan therefore gives the DLQ a small consumer whose
only job is to mark the batch's not-yet-recorded rows as failed, with a reason
the user can read, so the import reaches a terminal state.

### Numbers that matter on the free plan

| Limit | Value |
| --- | --- |
| Standard operations | 10,000 per day included |
| Message retention | 24 hours, not configurable |
| Message size | 128 KB |
| Messages per `sendBatch()` | 100, or 256 KB total |
| Maximum consumer batch size | 100 messages |
| Maximum batch wait | 60 seconds |
| Consumer wall time | 15 minutes per invocation |
| Per-queue throughput | 5,000 messages per second |

A full 1,000-row import becomes 20 messages. At roughly one write, one read and
one delete per message, that is about 60 operations, plus retries. It fits
easily inside 10,000 operations a day.

## 2. Goal and scope

### Goal

Let a signed-in user paste a CSV of orders into the chat. The tool validates the
file's shape, records the import, queues the rows, and returns an import ID
immediately. The Worker inserts the orders in the background, through the
existing tenant router and row-level security, and the user can ask for
progress and failed rows with a second tool.

### In scope

- CSV text sent inside the tool call, up to 100,000 characters and 1,000 data rows.
- Header `order_date,customer_email,product_sku,quantity`, in any column order.
- ISO dates, existing customer emails and product SKUs, whole-number quantities.
- Background inserts, retries, a dead-letter queue, and per-row failure reasons.
- Status reporting scoped to the user and company who started the import.
- A re-check of the user's membership and role before each batch is written.

### Out of scope for this step

- File uploads. The MCP File Uploads extension is still an experimental draft;
  a later version could send the CSV to object storage and queue only a pointer.
- More than 1,000 rows, resumable imports, or arbitrary column mapping.
- Editing or retrying individual failed rows in place. A new import is the
  simple recovery path; a dedicated retry tool can come later.
- Notifications when an import finishes. The model polls `get_import_status`.
- Exactly-once delivery. The design is deliberately idempotent instead.

## 3. End-to-end flow

```text
User pastes CSV
      |
      v
bulk_import_orders (tool)
  - tenant comes from the verified token
  - parse and check header, size and row count
  - INSERT imports row (status queued)
  - split rows into messages of 50
  - sendBatch to ORDER_IMPORTS_QUEUE
  - return { importId, status: "queued", totalRows, batchCount }
      |
      v
ORDER_IMPORTS_QUEUE
  - queue batch of up to 10 messages
      |
      v
queue() consumer in the same Worker
  for each message:
    - validate the message schema
    - resolve the company's tenant route from D1
    - re-check the user's current membership and role in D1
    - open a tenant transaction (sets app.tenant_id for RLS)
    - lock the imports row
    - skip rows already recorded for this import
    - validate each row and look up customer/product in this company
    - INSERT orders with the idempotency key
    - INSERT import_rows done/failed
    - refresh imports status
    - ack the message
      |
      +--> transient database/D1 error: retry the message
      |        after max retries
      +--------------------------------------> ORDER_IMPORTS_DLQ
                                                   |
                                                   v
                                        DLQ consumer marks the
                                        batch's rows failed
      |
      v
get_import_status (tool)
  - reads imports and import_rows for this user and company
  - returns counts, finished flag, refusal reason and up to 10 failures
```

## 4. The tools

### `bulk_import_orders`

Input (strict Zod object, no extra fields):

```json
{ "csv": "order_date,customer_email,product_sku,quantity\n2026-01-10,jane@example.com,P-101,2\n" }
```

Rules enforced before anything is queued:

- CSV is non-empty and at most 100,000 characters.
- Header has exactly the four required columns, once each, in any order,
  case-insensitive, with surrounding whitespace trimmed.
- At least one data row and at most 1,000 data rows.
- Blank lines are ignored; a UTF-8 BOM, CRLF line endings and quoted fields are
  accepted.
- Row numbers count data rows after the header, starting at 1, and stay stable
  across retries.
- A row with the wrong number of columns gets a parse error on the message so
  the consumer can record it without guessing.

The tool does **not** look up customers or products. That work belongs in the
consumer, so the tool stays fast and the import can be queued even if the
database is briefly slow.

Annotations: `readOnlyHint: false`, `destructiveHint: false`,
`idempotentHint: false` (submitting the same CSV twice is a new import, with a
new import ID), `openWorldHint: false`.

Output: a short text summary plus structured content:

```json
{ "importId": "uuid", "status": "queued", "totalRows": 123, "batchCount": 3 }
```

If `sendBatch()` fails, the tool marks the import `refused` with a clear reason
and returns a recoverable error, so there is no orphaned `queued` import.

### `get_import_status`

Input: `{ "importId": "uuid" }`, strict.

Output: total rows, rows done, rows failed, rows pending, `finished`, status,
`refusalReason`, and up to 10 failed rows with row numbers and reasons. If more
than 10 failed, `failuresTruncated` is true and a one-line summary says how
many are hidden. The response stays small enough for the model's context.

Scoping: the query filters on `created_by = tenant.userId` and RLS filters on
the company. Another user's or another company's import ID is reported as not
found, so the tool does not reveal that it exists.

Annotations: `readOnlyHint: true`, `destructiveHint: false`,
`idempotentHint: true`, `openWorldHint: false`.

## 5. Queue and dead-letter queue

Names (the step number prevents later steps, which copy this config, from
consuming this step's messages):

- Queue: `learn-mcp-step-12-order-imports`
- DLQ: `learn-mcp-step-12-order-imports-dlq`

Claude runs these commands; the learner approves them:

```sh
npx cf queues create learn-mcp-step-12-order-imports
npx cf queues create learn-mcp-step-12-order-imports-dlq
```

Configuration in `cloudflare.config.ts`:

| Setting | Value | Why |
| --- | --- | --- |
| Producer binding | `ORDER_IMPORTS_QUEUE` | The tool sends through this binding. |
| Consumer queue | `learn-mcp-step-12-order-imports` | Same Worker that serves `/mcp`. |
| `maxBatchSize` | 10 messages | At 50 rows per message, at most 500 rows per invocation; bounded transaction and CPU. |
| `maxBatchTimeout` | 5 seconds | A small import does not wait for a full batch. |
| `maxRetries` | 5 | Rides out a Neon cold start or a short D1/network blip; the default 3 is often enough, but 5 is still cheap. |
| `retryDelay` | 30 seconds | Gives a transient dependency time to recover; retries still count as reads. |
| `deadLetterQueue` | `learn-mcp-step-12-order-imports-dlq` | Failed messages are kept and reported instead of disappearing. |
| DLQ consumer | `maxBatchSize: 10`, `maxBatchTimeout: 5`, `maxRetries: 3` | The DLQ handler is simple; three attempts are enough to record the failure. |

Notes:

- One consumer per queue is the rule. Never share a queue name between steps.
- The DLQ consumer is idempotent too: it only inserts `import_rows` rows with
  `ON CONFLICT DO NOTHING`, so a duplicate dead-letter delivery changes nothing.
- If the DLQ consumer itself keeps failing, the messages expire under the free
  plan's 24-hour retention and the import can remain `processing`. That is a
  known gap; a later reconciliation job or an operator tool could close stale
  imports. This step reports the gap rather than hiding it.

## 6. Message shape

One message carries one import batch:

```json
{
  "importId": "11111111-1111-4111-8111-111111111111",
  "batchNumber": 1,
  "rows": [
    {
      "rowNumber": 1,
      "fields": {
        "orderDate": "2026-01-10",
        "customerEmail": "jane@example.com",
        "productSku": "P-101",
        "quantity": "2"
      }
    },
    {
      "rowNumber": 2,
      "fields": {
        "orderDate": "",
        "customerEmail": "",
        "productSku": "",
        "quantity": ""
      },
      "error": "Expected 4 columns (order_date,customer_email,product_sku,quantity) but found 3."
    }
  ],
  "tenant": {
    "orgId": "company-a",
    "userId": "user-a",
    "requestId": "6f1c2a9e-..."
  }
}
```

Field rules:

- `importId`: UUID created by the producer; the same ID is on every message of
  the import.
- `batchNumber`: 1-based, for logs only. It is **not** part of the idempotency
  key, because a batch can be split or redelivered differently.
- `rows[].rowNumber`: 1-based data-row number after the header; this is part of
  the idempotency key.
- `rows[].fields`: raw trimmed strings. The producer checks field lengths;
  the consumer validates dates, emails, SKUs and quantities again. Never trust
  a queue message just because this server wrote it.
- `rows[].error`: present when the CSV parser could not map the row to four
  columns; the consumer records it as a failed row.
- `tenant`: the step 7 tenant envelope, built from the verified token, never
  from the CSV. It carries the company, the user and a request ID for logs.

Size: 50 rows of short strings are far below the 128 KB message limit. Field
lengths are capped while parsing, and an oversized row is replaced with a
small error row so one bad row cannot make the whole message too large.

## 7. Data model

Migration `db/migrations/019_order_imports.sql`:

### `imports`

| Column | Type | Notes |
| --- | --- | --- |
| `org_id` | text | Company; part of the primary key. |
| `import_id` | uuid | Generated by the tool; part of the primary key. |
| `created_by` | text | User ID from the token. |
| `status` | text | `queued`, `processing`, `completed` or `refused`. |
| `total_rows` | integer | 1 to 1,000. |
| `refusal_reason` | text | Set exactly when status is `refused`. |
| `created_at`, `updated_at`, `completed_at` | timestamptz | Progress timestamps. |

Primary key `(org_id, import_id)`. A check constraint keeps `refused` and
`refusal_reason` consistent.

### `import_rows`

| Column | Type | Notes |
| --- | --- | --- |
| `org_id` | text | Company. |
| `import_id` | uuid | Import. |
| `row_number` | integer | Data-row number after the header. |
| `status` | text | `done` or `failed`. |
| `order_id` | integer | Set only for `done`. |
| `reason` | text | Set only for `failed`. |
| `created_at` | timestamptz | When the result was recorded. |

Primary key `(org_id, import_id, row_number)`, with foreign keys to `imports`
and `orders`, and a check that a done row has an order and no reason while a
failed row has a reason and no order.

### `orders` additions

- `import_id uuid` and `import_row_number integer`, both null for orders created
  by other tools or seeded, and both set for imported orders.
- A check constraint enforces "both or neither".
- A foreign key to `imports (org_id, import_id)`.
- A partial unique index:

```sql
CREATE UNIQUE INDEX orders_import_row_unique
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL;
```

### Row-level security

Both new tables enable and **force** RLS, with `USING` and `WITH CHECK` on
`org_id = current_setting('app.tenant_id', true)`, exactly like the sales
tables. The connector role gets only `SELECT, INSERT, UPDATE` on `imports` and
`SELECT, INSERT` on `import_rows`; no deletes. The tenant is set per
transaction by the existing tenant helper.

## 8. How the consumer stays idempotent

The idempotency key is:

```text
(org_id, import_id, row_number)
```

Every step that could be repeated is protected by a database constraint or an
existence check:

1. **The import exists before any message is sent.** The tool inserts the
   `imports` row first. If the send fails, it marks that row `refused`, so there
   is no import waiting forever with no messages.
2. **One transaction per message.** The consumer opens a tenant transaction,
   which sets `app.tenant_id` so RLS applies. Either the whole batch is
   recorded or the transaction rolls back and the message is retried.
3. **The import row is locked.** `SELECT ... FOR UPDATE` on
   `imports (org_id, import_id)` serializes two deliveries of the same import,
   so they cannot both decide a row is new.
4. **Recorded rows are skipped.** The consumer selects the `row_number`s
   already in `import_rows` and ignores them. A row that is already `done` or
   `failed` is never processed again.
5. **The order insert is idempotent.** It uses the partial unique index:

   ```sql
   INSERT INTO public.orders (org_id, customer_id, order_date, import_id, import_row_number)
   VALUES (...)
   ON CONFLICT (org_id, import_id, import_row_number) WHERE import_id IS NOT NULL
   DO NOTHING
   RETURNING order_id;
   ```

   If the insert returns no row, the order already exists; the consumer selects
   its ID and records the import row as done, rather than creating a second
   order.
6. **The import row insert is idempotent.** `import_rows` uses
   `ON CONFLICT (org_id, import_id, row_number) DO NOTHING`. The first result
   wins: a later delivery cannot turn a failed row into a done row or replace
   its reason.
7. **Status is derived, not incremented.** `refreshImportStatus()` counts
   `import_rows` after each batch. If done + failed >= total rows, the import
   becomes `completed`; otherwise it stays `processing`. A duplicate delivery
   therefore cannot inflate a counter.
8. **A finished import is closed.** If a message arrives after the import is
   `completed` or `refused`, the consumer logs it and acknowledges it without
   writing.

Failed rows are terminal for that import. The user fixes the CSV and starts a
new import, which gets a new import ID. This is deliberate: silently retrying a
row that was invalid when the batch ran would make the import's result depend
on when it happened to run.

## 9. Tenancy and authority

- **Where the company comes from.** Only the verified token, resolved once per
  request by the step 7 tenant module. No tool takes `orgId` or `userId` as
  input.
- **What the message carries.** The tenant envelope copied from that verified
  context. The CSV cannot choose its company.
- **What the consumer re-checks.** Before touching data, it looks up the user's
  **current** membership and role in D1. The allowed roles are `owner`,
  `admin` and `member`. If the user was removed or demoted after starting the
  import, the consumer marks the import `refused` with a reason and
  acknowledges the message; it does not write the remaining rows.
- **How data is reached.** Through the step 7 tenant router, so shared-tier
  companies use the shared Neon database with RLS and an enterprise company
  could use its dedicated database. The consumer does not know which tier it
  is on.
- **What the status tool exposes.** Only imports where `created_by` is the
  current user, inside the current company. Cross-tenant or cross-user IDs look
  like "not found".

## 10. Ack, retry and dead-letter rules

| Situation | What the consumer does | Ack or retry? |
| --- | --- | --- |
| Batch processed; good rows inserted, bad rows recorded | Record results, refresh status | `ack()` |
| One row has an invalid date, unknown email/SKU or bad quantity | Record that row as `failed` with a reason; continue with the other rows | `ack()` after the batch |
| Message body fails schema validation | Log it; it can never become valid | `ack()` |
| Tenant route is missing | Log it; no database to write to | `ack()` |
| Import is missing, owned by another user, or already closed | Log it; a retry cannot change it | `ack()` |
| User lost membership or the allowed role | Mark the import `refused` with a reason | `ack()` |
| Transient D1/Neon/network error | Throw; the handler calls `retry()` | `retry()` |
| Same failure after `maxRetries` | Cloudflare moves the message to the DLQ | DLQ |
| DLQ message processed | Mark its not-yet-recorded rows `failed` with a dead-letter reason; refresh status | `ack()` |
| DLQ handler fails | Retry the DLQ message | `retry()` |

Two deliberate choices:

- **A bad row never throws.** If it did, the whole message would be retried
  until the DLQ, and 49 good rows would be rewritten each time. Recording the
  failure and moving on is both faster and kinder to the user.
- **A malformed message is acknowledged, not dead-lettered.** Retrying cannot
  repair it, and the DLQ is for work that might succeed later. The trade-off is
  that malformed messages are visible only in logs and metrics; a quarantine
  queue could be added later.

The handler acknowledges or retries **each message separately**, so one failing
message does not force the other nine in the queue batch to repeat.

## 11. Status reporting

`get_import_status` returns:

- `status`: `queued`, `processing`, `completed` or `refused`;
- `totalRows`, `rowsDone`, `rowsFailed`, `rowsPending`;
- `finished`: true for `completed` or `refused`;
- `refusalReason` when the import was refused;
- up to 10 failures, each with `rowNumber` and `reason`;
- `failuresTruncated` and a short `failureSummary` when there are more.

The text response tells the model what to do next: keep polling while
`finished` is false, show the failed row numbers and reasons to the user, or
explain the refusal. The model never needs to read the queue itself.

## 12. Testing plan

### Unit tests (no database)

- CSV parsing: BOM, CRLF, blank lines, quoted commas, reordered columns,
  case-insensitive header, duplicate header, missing column, too many rows,
  oversized text, wrong column count.
- Row validation: real ISO dates (reject 2026-02-30), email shape, SKU length,
  quantity 1 to 10,000, empty fields.
- Message building: 50 rows per message, correct batch numbers, stable row
  numbers, message schema rejects extra fields.
- Status shaping: counts, finished flag, failure truncation at 10.

### Fake-database tests

- A good row and several bad rows in one batch: one order, three failed rows
  with reasons.
- The same batch delivered twice: same order IDs, same `import_rows`, no second
  order.
- `queued` -> `processing` -> `completed` across two batches.
- Missing import, wrong user, refused import: no writes.
- DLQ batch: rows become failed; duplicate DLQ delivery changes nothing.
- Status only returns the owner's import; another user gets not found.

### Consumer tests

- Per-message `ack()` on success and `retry()` on a thrown transient error.
- One failing message does not retry the good messages beside it.
- A user removed mid-import causes the remaining batches to be refused.
- Invalid message, missing route and unknown queue names are acknowledged
  safely.
- DLQ handler acks on success and retries on failure.

### Database tests (when Docker is available)

- Migration 019 applies cleanly after 018.
- RLS blocks a query for another company.
- The partial unique index rejects a duplicate imported order.
- `ON CONFLICT ... WHERE import_id IS NOT NULL` behaves as expected in real
  Postgres, not just in the fake.

### Manual acceptance

- Deploy `learn-mcp-step-12`.
- Import a sample CSV with a few deliberately bad rows in Claude and ChatGPT.
- Poll `get_import_status` until `finished` is true and check the failed rows.
- Confirm the orders appear once, not twice, after a forced duplicate delivery.
- Show queue and DLQ backlog with `npx cf queues metrics get`.
- Remove a test user mid-import in a test company and confirm the import is
  refused instead of written.

## 13. Operations and failure handling

- **Metrics:** watch backlog and DLQ depth. A growing DLQ means the consumer is
  failing for a reason retries cannot fix.
- **Logs:** log `importId`, `batchNumber`, `orgId` and the outcome, never
  secrets or full customer data.
- **Cost:** about three operations per message, plus one read per retry. A
  1,000-row import is about 60 operations, well inside the free plan's 10,000 a
  day.
- **Retention:** on the free plan, messages expire after 24 hours. A DLQ with
  no working consumer is not a permanent archive.
- **Stuck imports:** if every message and every DLQ message is lost, an import
  can stay `processing`. The status tool will show that honestly. A later
  reconciliation job can mark imports older than a threshold as failed.

## 14. Files this plan touches

| File | Purpose |
| --- | --- |
| `db/migrations/019_order_imports.sql` | `imports`, `import_rows`, RLS, `orders` import columns and unique index. |
| `src/imports.ts` | CSV parsing, row validation, message/status schemas, database operations, idempotent batch application, DLQ failure marking, status view. |
| `src/import-queue.ts` | Queue and DLQ consumers, per-message ack/retry, authority re-check, queue names. |
| `src/tenant.ts` | `resolveTenantRoute` and `lookupMemberRole` for background work. |
| `src/index.ts` | Register `bulk_import_orders` and `get_import_status`; add the `queue()` handler. |
| `src/tool-input-schemas.ts` | Input schemas for the two new tools. |
| `cloudflare.config.ts` | Producer binding and queue/DLQ consumer triggers. |
| `test/imports.test.ts` | Parsing, validation, idempotency, DLQ and status tests. |
| `test/import-fake-db.ts` | In-memory stand-in for the import SQL. |
| `test/import-queue.test.ts` | Consumer ack/retry and authority tests. |
| `test/tenancy/cross-tenant.test.ts` | Cross-tenant matrix with the new tools. |

## 15. Decisions to confirm before building

1. **1,000 rows and 100,000 characters** are the right ceiling for a CSV that
   travels through the model's context. Anything larger needs the file-upload
   extension or a pre-signed upload.
2. **50 rows per message** keeps a message small and a transaction short. A
   larger number means fewer messages but a longer transaction; a smaller
   number means more queue operations.
3. **`maxRetries: 5`** instead of the default 3 is a deliberate choice for Neon
   cold starts. It is still cheap, but it delays the DLQ by about two extra
   retry cycles.
4. **Failed rows are terminal for the import.** The recovery path is a new
   import, not an in-place retry. This keeps the result deterministic.
5. **Malformed messages are logged and acknowledged**, not sent to the DLQ.
   Add a quarantine path later if poison messages become a real problem.
6. **The status tool is polled.** A future version could use MCP Tasks or a
   notification, but this step keeps the contract simple.

---

## Repo note (2026-12-20)

This plan matches the step-12 code already in this folder. Two things are still
outstanding before the step is finished: migration `019_order_imports.sql` has
not yet been applied to the step-12 Neon branches, and the consumer tests in
`test/import-queue.test.ts` still need to be written.
