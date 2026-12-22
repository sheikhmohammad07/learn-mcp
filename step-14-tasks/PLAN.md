# Plan: MCP Tasks for `generate_sales_report` (Step 14)

## Scope

Expose the step 13 `generate_sales_report` Workflow through the MCP Tasks extension (`io.modelcontextprotocol/tasks`) while keeping the step 13 tools (`start_sales_report`, `get_report_status`, `approve_report`) working for clients without Tasks support.

Current setup already completed in `step-14-tasks/`:

- Step 13 code copied into `step-14-tasks/` and committed locally as step 14 setup.
- New Worker/config names: `learn-mcp-step-14`, MCP server `stockroom-step-14`, `compatibilityDate` `2026-12-22`.
- Own D1 auth database `learn-mcp-step-14-auth` with auth migrations applied locally and remotely.
- Own KV namespace `learn-mcp-step-14-settings`.
- Own Queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`.
- Own Neon branches `step-14` (from `step-13`) in the shared and enterprise projects, with the needed report/connector migrations applied. Connector URLs use the step 14 connector role.
- Local secret and Hyperdrive request files filled in and git-ignored.

Still open before deploy:

- Create the two Hyperdrive configs and replace the placeholder IDs in `cloudflare.config.ts`.
- Do not create more D1 databases: the account is at the free-plan limit of 10.

---

## 1. MCP Tasks lifecycle (from the linked docs)

1. **Capability negotiation.** A client declares Tasks support under `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]` on each request. The server advertises the same extension from `server/discover`. The server must not return a task unless the client opted in.
2. **Task creation.** For a supported request the server may return `CreateTaskResult` with `resultType: "task"` containing `taskId`, initial status, `ttlMs`, and `pollIntervalMs`. The task must be durably recorded before the response is sent.
3. **Polling.** The client calls `tasks/get` with the `taskId`, respecting the polling interval. Statuses are `working`, `input_required`, `completed`, `failed`, and `cancelled`. `completed`, `failed`, and `cancelled` are terminal.
4. **Mid-flight input.** On `input_required`, the `tasks/get` response includes `inputRequests` (for example an elicitation form). The client answers through `tasks/update` with `inputResponses`; the server acknowledges and the work continues.
5. **Completion and errors.** On `completed`, `result` contains what the synchronous call would have returned. On `failed`, `error` contains the JSON-RPC error.
6. **Cancellation.** `tasks/cancel` asks the server to stop. Cancellation is cooperative in the spec: the server acknowledges it and should honour it when possible. Here that means terminating the Workflow behind the task and preventing a later publish.
7. **Notifications.** Status notifications (`notifications/tasks` via `subscriptions/listen`) are optional. Polling is the default.
8. **Support status.** Tasks is a beta extension and client support varies. Keep the plain status tools as the fallback for clients without Tasks support, and record the current support-matrix status in `NOTES.md`.

### Constraint in this repo's stack

The installed `@modelcontextprotocol/server@2.4.0` only exports the older 2025-11-25 task wire types (`{ task: ... }`, `tasks/result`) and has no Tasks runtime. The current extension docs describe the 2026-07-28 shape (`resultType: "task"`, `ttlMs`, `pollIntervalMs`, `tasks/update`, `inputRequests`).

So step 14 needs a local `src/tasks.ts` layer using the current wire shape (local Zod schemas or the v2 schemas from `@modelcontextprotocol/ext-tasks/core/v2`). It should:

- advertise support with `registerCapabilities({ extensions: { "io.modelcontextprotocol/tasks": {} } })`;
- register `tasks/get`, `tasks/update`, and `tasks/cancel` through the SDK's custom request-handler path;
- intercept the `generate_sales_report` tool result so `resultType: "task"` reaches the wire intact.

All other tools keep the normal SDK path. Do not use the SDK's old 2025-11-25 task schemas for the new implementation.

---

## 2. Chosen design

| Choice | Decision |
| --- | --- |
| Task identity | MCP `taskId` = report UUID (`reportId`) = Cloudflare Workflow instance ID = `sales_reports.report_id` |
| Task store | None separate; derive task state from the tenant-scoped `sales_reports` row plus the Workflow instance |
| Task tool | New `generate_sales_report` tool |
| Fallback tools | Keep `start_sales_report`, `get_report_status`, `approve_report` unchanged in behavior |
| Large-report confirmation | Task moves to `input_required` with an elicitation form; answer arrives through `tasks/update` |
| Manager approval | Stays on the existing `approve_report` tool and Workflow approval event |
| Ownership | Tenant-scoped, starter-or-admin reads and cancels, starter-only updates |
| Cancellation | `tasks/cancel` terminates the Workflow and marks the report cancelled with a reason |
| UI | New standard MCP Apps `TaskStatus` widget |
| Layout | Protocol handling in `src/tasks.ts`; report logic in `src/reports.ts`; workflow changes in `src/sales-report-workflow.ts` |

---

## 3. Data model changes

Add a migration for task-specific state while keeping `org_id` and RLS on every business row:

- Report period start/end (or month count) so a report can cover more than 12 months, e.g. an 18-month report.
- Confirmation state, pending input request ID, and expiry.
- Cancellation timestamp and reason.
- Progress fields if `current_step` is not enough (for example pages done/total).
- New report statuses `awaiting_confirmation` and `cancelled` where needed, with updates to any status constraints and Zod schemas.

Existing `sales_reports` columns (`requested_by`, `year`, `status`, `current_step`, totals, summary, timestamps, reasons) remain the source of truth for report state.

---

## 4. Tool surface

### `generate_sales_report` (task-based)

- Input accepts `{ year }` for the normal single-year report and a range form (for example `{ startMonth, endMonth }`) so a report covering more than a year can be requested.
- Check the per-request client capability before returning a task. If the client did not declare `io.modelcontextprotocol/tasks`, return a normal tool error pointing to `start_sales_report`; never return a task handle to a client that did not opt in.
- Starting it creates the report row and Workflow instance under the same UUID, durably, before returning `CreateTaskResult`.
- If Workflow creation fails, mark the report failed and return an error rather than a dead task handle.

### Fallback tools

- `start_sales_report` — starts the same report row and Workflow, returns `runId`.
- `get_report_status` — reads the tenant-scoped report row and Workflow status.
- `approve_report` — admin-only approval event for manager approval.

They share the same helper functions in `src/reports.ts` so task and fallback views never disagree.

### `TaskStatus` widget

- Standard MCP Apps React widget showing progress stages, `input_required` confirmation state, cancellation/error state, and the finished report summary.
- Uses only standard MCP Apps APIs; can refresh through the existing tenant-scoped `get_report_status` tool.
- No client-specific APIs and no direct database access.

---

## 5. Task status mapping

| Workflow / report state | Task state | Details |
| --- | --- | --- |
| `queued`, `running`, `waiting`, `paused` | `working` | `statusMessage` from `current_step` |
| waiting for large-report confirmation | `input_required` | `inputRequests` carries the elicitation form with period and estimated size |
| `awaiting_approval` | `working` | status message says waiting for manager approval; approval still uses `approve_report` |
| `published` | `completed` | `result` is the finished report result (summary/totals/content) |
| `refused` / `expired` business outcome | `completed` | result carries refused/expired status and reason |
| report `failed` or Workflow `errored` | `failed` | error includes step, reason, and next action |
| client cancel, or starter removed | `cancelled` | clear cancellation reason |
| Workflow `terminated` unexpectedly | `failed` | not treated as a successful result |

Read the Neon row first for business terminal states, then the Workflow instance for live/errored/terminated state. If the Workflow instance cannot be read, fall back to the row.

Cloudflare Workflow statuses to map: `queued`, `running`, `paused`, `waiting`, `waitingForPause`, `rollingBack`, `complete`, `errored`, `terminated`, `unknown`.

---

## 6. Protocol methods in `src/tasks.ts`

- **`tasks/get`**
  - Require `taskId`; look up `sales_reports` with `org_id = tenant.orgId AND report_id = taskId`.
  - Foreign and missing IDs return the same not-found error, so a guessed ID reveals nothing.
  - Allow the starter (`requested_by`) or a company admin to read; both must still be current members.
  - Include `inputRequests` when confirmation is pending; include `result` or `error` on terminal states.
  - Return `ttlMs`, `pollIntervalMs`, timestamps, status, and optional status message according to the current extension shape.

- **`tasks/update`**
  - Only the user who started the task (`requested_by`), in the same company and still a current member, may answer.
  - Validate `inputResponses` against the pending input request ID and expected answer schema.
  - Record the answer and send the Workflow event with the responder ID and choice; acknowledge with an empty result.
  - Repeated or unknown updates are idempotent/ignored; wrong responder or expired request is refused.
  - If the starter was removed while waiting, cancel the task with a clear reason and do not continue the Workflow.

- **`tasks/cancel`**
  - Allow the starter or a company admin, with membership re-checked.
  - Call `SALES_REPORT_WORKFLOW.get(reportId).terminate()`, mark the report cancelled with a reason, and acknowledge.
  - If the Workflow already reached a terminal state, report that state rather than pretending it was cancelled.

- **Capability check**
  - On every task tool call, verify the current request declared `io.modelcontextprotocol/tasks`.
  - Advertise the extension in server capabilities.

- **Tenant and authority**
  - Every lookup resolves company and user from the verified token; no org or user ID comes from tool input.
  - Filter every query by `org_id` through the existing tenant DB helper so RLS applies.
  - Re-check membership and role on every task operation.

---

## 7. Workflow changes (`src/sales-report-workflow.ts`)

1. For a range longer than 12 months, run a cheap estimate step (period and approximate order count) before reading all the data.
2. Mark the report `awaiting_confirmation`, store a pending input request ID and expiry, and wait with `step.waitForEvent` plus a timeout. While waiting, `tasks/get` reports `input_required` with the elicitation form.
3. When the confirmation event arrives:
   - validate the payload and input request ID;
   - re-check the starter's membership in the auth database;
   - if the starter was removed, mark the report cancelled with a clear reason and stop;
   - if declined, cancel/refuse the report and stop;
   - if confirmed, continue reading orders.
4. Keep updating `current_step` and progress as stages run (`prepare report`, `read orders page N`, `compute ... totals`, `save report summary`, `wait for manager approval`, `publish report`).
5. Before publishing, re-check that the row has not been cancelled or refused, because `terminate()` may race with an in-flight step. Use conditional updates (`WHERE status IN (...)`) so a cancelled report can never publish later.
6. Keep existing runtime authority checks for manager approval and starter membership.

---

## 8. Tests

Add automated tests covering:

- task creation only when the client declares Tasks support;
- task ID to Workflow ID mapping and status derivation;
- foreign-company `tasks/get`, `tasks/update`, and `tasks/cancel` refused; missing and foreign IDs indistinguishable;
- same-company non-owner/non-admin refusals per the ownership rule;
- cancellation terminates the Workflow and prevents publish;
- removed or demoted starter while in `input_required` causes cancellation instead of continuation;
- wrong responder, malformed update, repeated update, and expiry;
- fallback tools still work;
- tenant/RLS and architecture checks.

---

## 9. Implementation order

1. Migration for task/confirmation/cancellation fields.
2. `src/reports.ts`: range support, task view/status mapping, cancellation and confirmation helpers.
3. `src/sales-report-workflow.ts`: confirmation wait, authority re-checks, cancellation-safe publish, progress updates.
4. `src/tasks.ts`: extension capability, task wire schemas/types, task methods, protocol interception.
5. `src/index.ts` and `src/tool-input-schemas.ts`: register `generate_sales_report`, expose extension capability and methods.
6. Widget files/resources for `TaskStatus`.
7. Tests, typecheck, widget build.
8. Deploy (after Hyperdrive configs and placeholders are completed), then record client testing and support-matrix notes in `NOTES.md`.
