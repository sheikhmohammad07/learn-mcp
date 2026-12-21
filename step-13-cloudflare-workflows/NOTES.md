# Step 13 notes: Durable Jobs with Cloudflare Workflows

Live server: https://learn-mcp-step-13.sheikhmohammad07.workers.dev/mcp
Route: On my own
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

Step 13 adds durable sales-report jobs to the Stockroom MCP server on Cloudflare Workers. The Workflow is defined and bound in the same Worker that serves `/mcp`, while the report records live in Neon under row-level security.

- **Database:** `db/migrations/021_sales_reports.sql` adds `public.sales_reports` and `public.sales_report_lines`, with forced RLS and connector grants. Applied to both the shared and enterprise Step 13 Neon databases.
- **Workflow:** `GenerateSalesReportWorkflow` (Workflow name `generate-sales-report`) in `src/sales-report-workflow.ts`, exported from `src/index.ts` and bound as `SALES_REPORT_WORKFLOW`.
- **Steps:** `prepare report`, paginated `read orders page N`, `compute monthly totals`, `compute product totals`, `compute customer totals`, `save report summary`, `wait for manager approval` (`step.waitForEvent`, 7-day timeout), and `publish report`. A timeout records the report as `expired`; invalid payloads and missing authority are refused or fail cleanly.
- **Tools:**
  - `start_sales_report` (`year`, default 2025) creates the report row and starts a Workflow instance with the same UUID as its instance ID, returning `runId`.
  - `get_report_status` (`runId`) returns status, current step, summary, approval/publish timestamps, or a safe failure reason.
  - `approve_report` (`runId`) is admin-only and sends the `sales-report-approved` event to the Workflow.
- **Statuses:** `queued`, `running`, `awaiting_approval`, `published`, `refused`, `expired`, `failed`.

Commands (run inside `step-13-cloudflare-workflows/`):

- `npm install`
- `npm run dev`
- `npm test`
- `npm run typecheck`
- `npm run db:migrate:all`
- `npm run deploy`

Deployed on 2026-12-21 as Worker `learn-mcp-step-13` at `https://learn-mcp-step-13.sheikhmohammad07.workers.dev`. Worker secrets `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` were supplied separately and are not committed.

### Hyperdrive configuration

Step 13 has its own Hyperdrive configs (query caching disabled, origin connection limit 20):

- `HYPERDRIVE` → `learn-mcp-step-13-shared` (`933123cfcc4347698cb598a17bb32a22`)
- `HYPERDRIVE_ENTERPRISE_STOCKROOM` → `learn-mcp-step-13-enterprise` (`152bf64122f041f69def07444bbb3356`)

Both point at the Step 13 Neon branches with the `stockroom_step_13_connector` role. Local `hyperdrive.json` and `hyperdrive-enterprise.json` are git-ignored templates with a placeholder password and are not committed. The Worker only receives the Hyperdrive binding IDs.

### Watching runs

From `step-13-cloudflare-workflows/`:

- List runs: `npx cf workflows instances list --workflow-name generate-sales-report`
- Inspect one run: `npx cf workflows instances get <instance-id> --workflow-name generate-sales-report --order asc`

The `runId` returned by `start_sales_report` is the Workflow instance ID.

## Tenant isolation

Every Workflow run is started with the tenant envelope (`orgId`, `userId`, `requestId`) created from the verified session. The Workflow resolves the company route from D1 and accesses business data only through the tenant router (`withTenantDatabase`), so forced RLS applies to every transaction. `get_report_status` and `approve_report` only see reports for the caller's company; another company's run ID is reported as not found. Report rows and line rows carry `org_id` and use composite keys beginning with `org_id`.

## Authority at run time

- `approve_report` checks that the signed-in user is currently a company admin before sending the approval event.
- The `publish report` step re-checks both the approver's current role and the starter's current membership in D1 immediately before publishing. If either authority was removed, the report is refused and not published.
- The `prepare report` step also re-checks the starter's membership before reading orders.

## Retry test

To verify Workflow retries, temporarily make one step fail on its first attempt (for example, wrap `compute monthly totals` in `step.do(..., { retries: { limit: 2, delay: "10 seconds", backoff: "constant" } }, async (ctx) => { if (ctx.attempt === 1) throw new Error("Temporary retry test failure"); ... })`), deploy, start a report, and inspect the instance with `npx cf workflows instances get <instance-id> --workflow-name generate-sales-report --order asc`. The step shows attempt 1 failing and a later retry succeeding before the report reaches `awaiting_approval`. Revert the temporary change and redeploy afterward.

## Client testing

Deployment checks completed: `/sign-in` returns 200, unauthenticated `/mcp` returns 401 with OAuth discovery metadata, and `/mcp` with an OAuth token returns 200 with `start_sales_report`, `get_report_status`, and `approve_report` listed. A shared-tier test company has seeded 2025 sales data for trying the full flow.

Manual Claude and ChatGPT runs (start report → check until `awaiting_approval` → approve → confirm `published`) and `claude.png` / `chatgpt.png` screenshots are still to be recorded in this folder.

## My decisions

- Kept the Workflow in the same Worker as `/mcp`, with tools returning quickly and the durable job running behind a run ID.
- Used `step.waitForEvent` rather than polling or sleeping for approval, and kept each step idempotent so retries and replays are safe.
- Treated lost membership or demoted approver authority as a refusal at run time instead of trusting the role captured when the job started.
- Kept failure messages plain and actionable for the model instead of exposing internal database details.
- Fixed the report test mock so it matches the current `SET summary =` and `SET status = 'expired'` SQL updates.

## Practice

Practice: TODO - answer the 15 step-13 practice questions before checking the key (format: 1 B, 2 D, 3 A, ...)

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
