# Plan: `generate_sales_report` Workflow (Step 13)

## Scope

Add the Cloudflare Workflows half of Step 13 to `step-13-cloudflare-workflows/`, without changing earlier steps:

- A `generate_sales_report` Workflow built with `WorkflowEntrypoint`, `step.do`, and `step.waitForEvent`.
- A once-per-instance human approval step.
- Three MCP tools: `start_sales_report`, `get_report_status`, `approve_report`.
- A Neon migration for report records, temporary report staging rows, and forced row-level security.
- Workflow declaration and binding in `cloudflare.config.ts`.
- Tests for validation, tenant isolation, authority re-checks, timeout/refusal, and idempotent retries.

No deployment in this plan. The existing Hyperdrive ID placeholders and deployed secrets remain for manual setup/deploy.

---

## 1. Cloudflare Workflows in plain words

### Durable execution

A Workflow is one long-running job (an **instance**) made of named steps. Cloudflare saves the result of each finished step. If the Worker crashes, restarts, is redeployed, or a step fails, the run resumes from its saved place instead of starting over. Finished steps are skipped and their saved results are reused.

Important consequences:

- Only values **returned from `step.do`** are saved. Variables kept in memory between steps can disappear when the Worker hibernates or restarts.
- Code outside steps can run again on replay, so put database and network side effects inside steps.
- Steps are matched by fixed, deterministic names; do not put timestamps or random values in a step name.
- A normal step result must be JSON-serializable and **under 1 MiB**. Large data belongs in Neon/R2 and the step returns only a small reference or summary.
- A Workflow instance has an ID and a status (`queued`, `running`, `waiting`, `complete`, `errored`, `terminated`, etc.) that another request can look up with `instance.get(runId)` / `instance.status()`.

### Steps (`step.do`)

`step.do("step name", async () => { ... })` is a named unit of work. Its returned value is saved as that step's durable result. Later steps can use it. If the Workflow resumes, a step with the same name and already-saved result is not run again.

If a step fails, it is retried according to its retry settings. A failed step that exhausts retries ends the run in the `errored` state unless caught. Permanent failures can throw `NonRetryableError` to stop retries immediately.

### Retries

By default, a step gets 5 retries with exponential backoff starting at 10 seconds, and a 10-minute timeout per attempt. A step can override `retries` (`limit`, `delay`, `backoff`) and `timeout`.

Because a step may run more than once, writes must be **idempotent**: repeating the same step with the same inputs must not create duplicate rows or double-count. This plan uses upserts keyed by `(org_id, report_id, ...)`, overwrite-in-one-transaction updates, and status checks before changing a final state.

### `step.sleep`

`step.sleep("name", "1 hour")` pauses the run for a relative duration; `step.sleepUntil` pauses until a date/time. While sleeping, the instance is in `waiting`, uses no CPU, and does not hold a concurrency slot. It survives restarts and does not count toward the Workflow step limit. `step.sleep` is for a known delay, not for waiting on an event that might arrive earlier.

### `step.waitForEvent`

`step.waitForEvent("name", { type: "event-type", timeout: "7 days" })` pauses the run until an `instance.sendEvent({ type: "event-type", payload: ... })` is sent to that exact instance. While waiting it hibernates and uses no CPU. The default timeout is 24 hours; the maximum is 365 days (minimum 1 second). An event sent before the Workflow reaches the wait is buffered and delivered when it reaches the matching wait.

On timeout, `waitForEvent` throws. Unless caught, the run ends in `errored`. This plan catches timeout and marks the report `expired`. Event payloads are untrusted input until validated; they never grant authority by themselves.

---

## 2. Chosen design

| Choice | Decision |
| --- | --- |
| Workflow class | `GenerateSalesReportWorkflow` in `src/sales-report-workflow.ts`, re-exported from `src/index.ts` |
| Workflow name | `generate-sales-report` |
| Binding | `env.SALES_REPORT_WORKFLOW`, declared with `exports.workflow(...)` and bound with `bindings.workflow(...)` |
| Workflow params | `{ tenant: TenantEnvelope, reportId: string, year: number }` |
| Instance ID | `reportId` (a UUID), so one ID identifies both the Workflow run and the Neon report row |
| Year | Optional tool input, integer 2000–2100, default 2025 (matches existing sales tools) |
| Page size | 100 orders per page, keyset pagination by `(order_date, order_id)` |
| Approval event | type `sales-report-approved`, timeout `"7 days"` |
| Approver role | `admin`, checked in the tool and re-checked in the Workflow immediately before publishing |
| Status visibility | Scoped to the caller's company; another company's run ID is reported as not found |
| Report ownership | `sales_reports.requested_by` stores the starter's user ID |

The Workflow uses `step.waitForEvent` for approval, not `step.sleep`; sleeping would either miss an early approval or wait unnecessarily long.

---

## 3. Data model: migration `021_sales_reports.sql`

Add migration `db/migrations/021_sales_reports.sql`. Both tables carry `org_id`, have composite primary keys beginning with `org_id`, enable and force RLS, and use the same `tenant_isolation` policy as the existing business tables. Grant access to `stockroom_step_13_connector` after revoking from `PUBLIC`.

### `public.sales_reports`

One row per report/run:

- `org_id text NOT NULL`
- `report_id uuid NOT NULL`
- `requested_by text NOT NULL` — the user who called `start_sales_report`
- `year integer NOT NULL CHECK (year BETWEEN 2000 AND 2100)`
- `status text NOT NULL` — one of `queued`, `running`, `awaiting_approval`, `published`, `refused`, `expired`, `failed`
- `current_step text NOT NULL` — human-readable step name, updated inside steps
- `summary jsonb` — short summary safe for the status tool
- `monthly_totals jsonb NOT NULL DEFAULT '[]'` — computed monthly report rows
- `product_totals jsonb NOT NULL DEFAULT '[]'` — computed product rows (top 100 by revenue)
- `customer_totals jsonb NOT NULL DEFAULT '[]'` — computed customer rows (top 100 by revenue)
- `approved_by text` — approver user ID when published
- `approved_at timestamptz`
- `published_at timestamptz`
- `refusal_reason text` — reason for `refused` or `expired`
- `failure_reason text` — safe reason for `failed`
- `created_at`, `updated_at timestamptz NOT NULL DEFAULT now()`
- Primary key `(org_id, report_id)`

### `public.sales_report_lines` (temporary staging for paged reads)

One row per order line captured in a page:

- `org_id`, `report_id`
- `page_number integer` (1-based)
- `order_id`, `line_number`
- `order_date`, `customer_id`, `customer_name`
- `product_id`, `product_sku`, `product_name`
- `quantity`, `unit_price`
- Primary key `(org_id, report_id, page_number, order_id, line_number)`
- Foreign key `(org_id, report_id)` → `sales_reports(org_id, report_id) ON DELETE CASCADE`

RLS policy on both tables:

```sql
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true))
```

Grants: `SELECT, INSERT, UPDATE` on `sales_reports`; `SELECT, INSERT, UPDATE, DELETE` on `sales_report_lines` (staging rows must be replaceable/clearable in a tenant transaction).

---

## 4. Workflow steps and what each saves

Every step runs its Neon queries through the existing tenant router (`resolveTenantRoute` then `withTenantDatabase`), so each transaction sets `app.tenant_id` and RLS applies. The workflow keeps only small step results in Workflow state; the large data lives in the report/staging tables.

| # | Step name | What it does | Saved step result (Workflow state) | Neon changes / idempotency |
| --- | --- | --- | --- | --- |
| 1 | `prepare report` | Validate params with Zod; resolve tenant route from D1; verify the `sales_reports` row exists; verify the starter is still a company member; clear any leftover staging rows for this report | `{ ok: true, route: { tier, databaseBindingName }, reportId, year, fromDate, toDate }` or `{ ok: false, reason }` | Update report `status='running'`, `current_step='reading orders'`, `updated_at=now()`. Transaction makes prepare/cleanup atomic. If starter lost membership, mark `refused` and stop. |
| 2 | `read orders page 1`, `read orders page 2`, … | Keyset-page through the year's orders for the org in chunks of 100 orders; read each order's customer and line items; upsert those lines into `sales_report_lines` under the page number; return only metadata and next cursor | `{ pageNumber, orderCount, lineCount, hasMore, nextCursor }` (`nextCursor` is the last `(order_date, order_id)`; under 1 KiB) | Upsert into `sales_report_lines` on the primary key (or replace that page's rows), update `current_step` to `reading orders page N`. Re-running the same page gives the same rows. Step names are fixed by page number; loop condition uses only saved `hasMore`. |
| 3 | `compute monthly totals` | Aggregate staged lines by month: period, orders, units, revenue | `{ count }` | Compute and overwrite `sales_reports.monthly_totals` in one transaction; update `current_step`. Re-running produces identical JSON. |
| 4 | `compute product totals` | Aggregate staged lines by product, ordered by revenue, top 100 | `{ count }` | Overwrite `sales_reports.product_totals`; update `current_step`. |
| 5 | `compute customer totals` | Aggregate staged lines by customer, ordered by revenue, top 100 | `{ count }` | Overwrite `sales_reports.customer_totals`; update `current_step`. |
| 6 | `save report summary` | Build short summary from totals: total revenue, order count, total units, top month/product/customer | `{ summary }` (small JSON, no raw lines) | Update `summary`, `status='awaiting_approval'`, `current_step='waiting for manager approval'`; delete staging rows for this report in the same transaction. Retry is an overwrite. |
| 7 | `wait for manager approval` (`step.waitForEvent`) | Wait up to 7 days for event type `sales-report-approved`; validate event payload with Zod (`{ approverId }`) | Saved event payload `{ approverId }` when received | No DB write while waiting; report status is already `awaiting_approval`. On timeout, catch and continue to step 7b. |
| 7b | `mark approval expired` | Handle timeout path only | `{ status: 'expired', reason }` | Update `status='expired'`, `current_step='approval window expired'`, `refusal_reason`; workflow ends cleanly (not `errored`). |
| 8 | `publish report after authority re-check` | Re-check the approver is still an `admin` of the company and the starter is still a member using live D1 `lookupMemberRole`; then publish or refuse | `{ status: 'published', summary }` or `{ status: 'refused', reason }` | If allowed: update `status='published'`, `current_step='published'`, `approved_by`, `approved_at`, `published_at` in one transaction with a status check (`awaiting_approval`). If either right was lost: update `status='refused'`, `current_step='refused'`, `refusal_reason`; never publish. Retries check existing state and return the same result without changing timestamps. |

The Workflow's `run()` returns a small final object (`{ runId, status, ... }`) matching the last step.

### Error handling

- Transient Neon/D1 errors are thrown inside steps so Workflows retries them.
- Invalid params, a missing report row, or an exceeded page guard throw `NonRetryableError` with a clear message.
- After retries are exhausted, a best-effort catch step marks the report `failed` with a safe `failure_reason` and rethrows so the instance becomes `errored`.
- The status tool never exposes raw SQL/stack traces; it returns the failed step, a plain reason, and a next action (“start a new sales report”).

### Runtime authority checks

- At `start_sales_report`: tenant context comes from the verified token; the tool inserts the report row under that tenant.
- At `prepare report`: re-check the starter still has a membership row.
- At `approve_report`: require the caller's live role is `admin`; verify the report belongs to the caller's company and is awaiting approval before sending the event.
- At `publish report`: re-check both the approver's current `admin` role and the starter's current membership immediately before the publish update. Demotion/removal after approval causes a clean `refused` outcome with a reason.

---

## 5. MCP tools

### `start_sales_report`

- Input schema: `z.object({ year: z.number().int().min(2000).max(2100).default(2025) }).strict()`
- Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`
- Flow:
  1. Enforce the existing write rate limit.
  2. Build a tenant envelope with `createTenantEnvelope(tenant, crypto.randomUUID())`.
  3. Generate `reportId = crypto.randomUUID()`.
  4. Insert the `sales_reports` row (`status='queued'`, `current_step='queued'`, `requested_by=tenant.userId`, `year`).
  5. Create the Workflow instance with `id: reportId` and params `{ tenant: envelope, reportId, year }`; return immediately with `{ runId: reportId, status: 'queued', year }` and text telling the model to call `get_report_status`.
  6. If Workflow creation fails, best-effort mark the report failed and return a recoverable error.
- Output schema: `{ runId: string, status: 'queued', year: number }`

### `get_report_status`

- Input schema: `z.object({ runId: z.uuid() }).strict()`
- Annotations: `readOnlyHint: true`, `destructiveHint: false`
- Flow:
  1. Query `sales_reports` through `withTenantDatabase` with `org_id = tenant.orgId` and `report_id = runId`. If no row, return “Run … was not found for this company” without touching the Workflow instance (prevents probing other tenants).
  2. Read `env.SALES_REPORT_WORKFLOW.get(runId).status()` for live Workflow status and any `error`; if the instance state has expired, fall back to the Neon row.
  3. Use the row's `current_step` (Workflow `InstanceStatus` does not include the current step name) and status fields.
  4. When ready/published, return the short `summary`; when waiting, say approval is needed; when refused/expired/failed, include the reason and next action.
- Output schema: run ID, `status` (report status), `workflowStatus`, `currentStep`, `year`, `summary` nullable, `refusalReason` nullable, `error` nullable (`{ step, reason, nextAction }`), timestamps.
- Text summary is short; never includes raw sales rows.

### `approve_report`

- Input schema: `z.object({ runId: z.uuid() }).strict()`
- Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`
- Flow:
  1. Check the caller's live role is `admin`; otherwise return Forbidden (403).
  2. Look up the report through the tenant database scoped to the caller's company. Not found → clear error without calling `sendEvent`.
  3. Require report status `awaiting_approval` (if already published/refused/expired, return a clear message; if still running, say it is not ready).
  4. Call `instance.sendEvent({ type: 'sales-report-approved', payload: { approverId: tenant.userId } })`.
  5. Return that the approval was sent; the Workflow will re-check authority and publish or refuse. The tool does not claim the report is already published.
- Events can be buffered if sent just before the Workflow reaches `waitForEvent`.

---

## 6. Configuration and files

- `cloudflare.config.ts`:
  - Add `GenerateSalesReportWorkflow: exports.workflow({ name: "generate-sales-report" })` to `worker.exports`.
  - Add `SALES_REPORT_WORKFLOW: bindings.workflow({ name: "generate-sales-report", worker: "learn-mcp-step-13", exportName: "GenerateSalesReportWorkflow" })` to `worker.env`.
- `src/env.d.ts`: add any needed binding type if not supplied by generated types.
- `src/sales-report-workflow.ts`: `GenerateSalesReportWorkflow` class and step orchestration.
- `src/reports.ts`: Zod schemas, report status/summary types, DB functions for preparing, paging, computing totals, saving summary, refusing/expiring/publishing, and status views.
- `src/index.ts`: re-export `GenerateSalesReportWorkflow`; register the three tools with `server.registerTool`, annotations, structured content, and text summaries.
- `src/tool-input-schemas.ts`: add `start_sales_report`, `get_report_status`, `approve_report`.
- `db/migrations/021_sales_reports.sql`: create tables, constraints, RLS policies, and connector grants.
- `.dev.vars.example` / migration docs already target step 13; apply migration 021 through the existing migration scripts.

---

## 7. Tests and checks

- Update `test/tool-input-schemas.test.ts` for valid/invalid `runId` UUIDs and year bounds.
- Add `test/reports.test.ts` with a fake database / dependency injection:
  - another company's `runId` returns not found for status and approval, and `sendEvent` is never called;
  - non-admin cannot approve;
  - demoting the approver between approval and publish, or removing the starter, results in `refused` and no publish;
  - timeout path results in `expired`;
  - repeated page writes, total computations, and publish calls are idempotent;
  - step results contain no raw page rows and stay small.
- Add database integration coverage (existing disposable Postgres `npm run test:database` pattern) for migration 021: RLS blocks cross-tenant reads/writes, composite foreign key works, and the step-13 connector has only the needed grants.
- Run `npm run typecheck`, `npm test`, and (if Docker/Postgres is available) `npm run test:database`.
- No deployment; the two Hyperdrive ID placeholders remain until the user creates the configs.

---

## 8. Deployment prerequisites (after code is written)

1. Create `PASTE-STEP-13-...` Hyperdrive configs and paste their IDs into `cloudflare.config.ts`.
2. Run migration 021 on the shared and enterprise step-13 Neon branches with the existing migration scripts.
3. Deploy `learn-mcp-step-13` and set `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` by hand.
4. Test in Claude and ChatGPT: start a report, poll status until ready, approve as admin, verify the report is published; then test a non-admin approval and a demotion/refusal case.
