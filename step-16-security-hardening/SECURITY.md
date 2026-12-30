# SECURITY.md — Stockroom MCP Server (Step 16 Threat Model)

## Scope
This document is a threat model for the Step 16 Stockroom MCP server as it exists now. It is a review artifact only: **no code was changed** while writing it.

Reviewed surfaces (whole server): tools, resources, prompts, widgets, skills, elicitation/confirmations, Durable Objects, queues, workflows, MCP Tasks, and events. Primary code: `src/index.ts`, `src/auth-config.ts`, `src/auth.ts`, `src/auth-pages.ts`, `src/mcp-cors.ts`, `src/tenant.ts`, `src/tenant-db.ts`, `src/tenant-security.ts`, `src/company-management.ts`, `src/company-settings.ts`, `src/company-playbook.ts`, `src/sso-registration.ts`, `src/tool-input-schemas.ts`, `src/sales.ts`, `src/retrieval.ts`, `src/embeddings.ts`, `src/imports.ts`, `src/import-queue.ts`, `src/events.ts`, `src/event-queue.ts`, `src/reports.ts`, `src/sales-report-workflow.ts`, `src/tasks.ts`, `src/user-state.ts`, `src/skills.ts`, `widgets/*`, `cloudflare.config.ts`, `.dev.vars.example`, `.migration.vars.example`, `hyperdrive*.json`, `scripts/*`, `db/migrations/*`.

Security references read for this review (MCP spec/docs linked by the step):
- MCP Security Best Practices (2026-07-28): confused deputy, token passthrough forbidden, session hijacking, local MCP server compromise, prompt-injection/scope minimization guidance. <https://modelcontextprotocol.io/docs/tutorials/security/security_best_practices>
- MCP Authorization (2025-06-18, linked by step): MCP server acts as OAuth resource server; tokens must be issued for this server; reject wrong-audience tokens; token passthrough/confused-deputy protections; `WWW-Authenticate` on 401. <https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization>
- MCP Authorization (2026-07-28): resource metadata, PKCE/resource indicators, scope selection/step-up, WWW-Authenticate. <https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization>

## 1. System overview

Stockroom is a remote MCP server (Streamable HTTP) for multi-tenant sales operations. Components:

| Component | Role | Evidence |
|---|---|---|
| Worker entry / MCP handler | Serves `/mcp`, auth pages, SSO routes; dispatches queues | `src/index.ts` (`default.fetch`, `default.queue`, `protectedMcpHandler`) |
| MCP server | Registers tools/resources/UI resources/task handlers per authenticated tenant | `createServer()`, `makeMcpHandler()`, `registerTaskHandlers()` |
| Auth (Better Auth) | Sign-in, OAuth/OIDC MCP auth, org selection, SSO, session hooks | `src/auth-config.ts` (`createAuth`), `src/auth.ts` |
| Auth DB (D1) | Users/sessions/memberships/tenants/auth records | `cloudflare.config.ts` `AUTH_DB`; `migrations/*` |
| Tenant routing / RLS | Resolves tenant from verified token + live membership; sets `app.tenant_id` per transaction | `src/tenant.ts`, `src/tenant-db.ts`, `src/tenant-security.ts` |
| Business DB (Neon via Hyperdrive) | Sales/orders/policies/products/reports/events/imports; shared or dedicated by tier | `src/tenant-db.ts`, `db/migrations/*`, `src/sales.ts` |
| KV | Company settings cache (non-authoritative) | `src/company-settings.ts`, `SETTINGS_KV` |
| Durable Object (`UserState`) | Per-user draft order, write rate limit, event-subscription cursor/copy | `src/user-state.ts`, binding `USER_STATE` |
| Queues | Order import batches + DLQ; event publish + DLQ | `src/import-queue.ts`, `src/event-queue.ts`, `cloudflare.config.ts` triggers |
| Workflow | Durable sales report generation/confirmation/approval/publish | `src/sales-report-workflow.ts`, `src/reports.ts` |
| MCP Tasks | Task status/result/cancel/update surface for report jobs | `src/tasks.ts` |
| Events/webhooks | Outbox events, poll/read model, signed webhook delivery | `src/events.ts`, `src/event-queue.ts` |
| Widgets (MCP Apps) | Orders table, sales chart, order form, task status UI | `widgets/*`, `registerAppResource/registerAppTool` in `src/index.ts` |
| Skills/prompts-as-skills | Static monthly review + tenant playbook skill content | `src/skills.ts`, `src/skill-templates.ts` |
| Config/secrets | Worker secrets/bindings, local `.dev.vars*`, Hyperdrive configs | `cloudflare.config.ts`, `.dev.vars.example` |

## 2. Assets (ranked by sensitivity)

| Rank | Asset | Why it matters |
|---|---:|---|
| A1 | Auth secrets & credentials | `BETTER_AUTH_SECRET`, D1/Hyperdrive connection credentials, owner migration credentials (`.migration.vars`), Cloudflare/Neon credentials. Compromise breaks auth integrity or exposes data. |
| A2 | Access tokens / sessions / OAuth state | Bearer tokens, cookies/sessions, OAuth consent/SSO state. Theft or confused-deputy use enables account/company takeover. |
| A3 | Tenant business data (Neon) | Orders, customers, products, policy documents/passages, reports, imports, outbox events. Cross-tenant leak is a hard failure. |
| A4 | Tenant identity & authorization state | `org_id`, membership, roles, tenant tier/DB route (`tenants`), SSO provider config. Wrong binding enables privilege escalation/cross-tenant access. |
| A5 | Webhook secrets & delivery targets | Per-subscription HMAC secrets and endpoint URLs. Leak enables forgery; bad URL enables SSRF/abuse. |
| A6 | Background-job integrity | Queue messages, workflow state/events, report/import/event outbox state. Tampering/replay/stale authority causes wrong writes or data exposure. |
| A7 | Per-user private state (DO) | Draft orders, write counters, event cursors/subscription copies. Private to user+company. |
| A8 | Availability / cost budget | AI embedding calls, queue/workflow runs, webhook delivery, DB/Hyperdrive load, rate-limit exhaustion. |
| A9 | Audit evidence / operational logs | Needed to prove who did what; also a leak surface if secrets/PII logged. |

## 3. Attackers & trust boundaries

| Attacker | Capability / position |
|---|---|
| Unauthenticated internet attacker | Hits `/mcp`, auth pages, OAuth endpoints, SSO routes; probes tokens/origins/redirects. |
| Malicious or compromised MCP client | Sends malformed/oversized inputs, replays cursors/state, requests wrong tenant/resource, abuses tools. |
| Prompt-injected model/user session | Model is steered by untrusted tool results/imported data/widget text to call powerful tools. |
| Authenticated but malicious tenant user | Valid company member trying to read/write outside role, access other users' drafts/imports/tasks, or abuse webhooks. |
| Removed/demoted insider | Had access when work started; tries to act after removal/demotion via queued/workflow/task/report paths. |
| Cross-tenant attacker | Authenticated in company A, attempts to reach company B data by IDs/cursors/webhooks/routes/caches. |
| Malicious webhook endpoint operator | Receives deliveries; attempts SSRF target confusion, replay/signature stripping expectations, or resource exhaustion. |
| Supply-chain/dependency attacker | Compromises npm packages/build toolchain. |
| Operator/config error | Misconfigured secrets, origins, trusted IdP origins, Hyperdrive/D1 IDs, missing rate limits/audit. |

Trust boundaries:
- **TB1 Browser/MCP client ↔ Worker**: bearer token + MCP protocol boundary; Origin/CORS/HTTPS boundary.
- **TB2 Worker ↔ D1 auth DB**: membership/tenant-route authority.
- **TB3 Worker/DO/Queue/Workflow ↔ Neon**: tenant-scoped data boundary; RLS transaction boundary.
- **TB4 Request-time code ↔ async work**: queue/workflow/task runs after request; authority must be rechecked.
- **TB5 Server ↔ external systems**: identity providers (SSO/OIDC/SAML), Workers AI embedding model, webhook endpoints.
- **TB6 Tool results ↔ model/UI**: untrusted data becomes model-visible instructions/content.

## 4. Entry points

| Entry point | Surface | Key code |
|---|---|---|
| MCP endpoint | `POST/GET/DELETE/OPTIONS /mcp` tool calls, resources, prompts/skills, task requests | `src/index.ts` (`protectedMcpHandler`, `makeMcpHandler`, `createServer`, `handleMcpCors`) |
| Auth/OAuth routes | `/sign-in`, `/accept-invitation`, `/consent`, `/select-company`, `/api/auth/*` Better Auth handler | `src/index.ts`, `src/auth-config.ts`, `src/auth-pages.ts` |
| SSO registration routes | `GET /sso/company`, `POST /sso/register`, SSO sign-in callback | `src/sso-registration.ts`, `src/index.ts`, `src/auth-config.ts` |
| Tools (read) | schema/questions/orders/summary/search/list members/companies/settings/import status/report status/recent events/subscriptions | `src/index.ts`, `src/tool-input-schemas.ts`, `src/sales.ts`, `src/retrieval.ts`, `src/reports.ts`, `src/events.ts` |
| Tools (write/consequential) | create order, draft add/clear/submit, bulk import, policy upsert, settings/playbook update, invite/remove member, start/generate/approve/cancel report, subscribe/unsubscribe | `src/index.ts`, handlers + domain modules |
| Elicitation/confirmation path | report large-range confirmation + manager approval via workflow events/tasks | `src/reports.ts`, `src/sales-report-workflow.ts`, `src/tasks.ts` |
| MCP resources/widgets | `ui://stockroom/*.html` resources; widget `callServerTool` (`search_order_options`, `create_order`, `get_report_status`) | `src/index.ts`, `widgets/*` |
| Skills | `monthly-sales-review` and tenant `company-playbook` skill content | `src/skills.ts`, `src/skill-templates.ts` |
| Durable Object RPC | `UserState` methods (`consumeWrite`, draft, submit claim, event cursor/subscription copy) | `src/user-state.ts`, `userStateStub()` |
| Queue consumers | `order-imports` / DLQ, `events` / DLQ | `src/index.ts` `queue()`, `src/import-queue.ts`, `src/event-queue.ts` |
| Workflow runtime | `GenerateSalesReportWorkflow.run`, `waitForEvent` approvals/confirmations | `src/sales-report-workflow.ts` |
| Outbound webhook delivery | Signed POST to subscriber URL | `src/events.ts` `validateWebhookUrl/signWebhookDelivery/deliverWebhookEvent` |
| Config/secrets/env | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, D1/Hyperdrive/KV/AI bindings, trusted IdP origins | `cloudflare.config.ts`, `.dev.vars.example`, scripts |

## 5. Top risks (ranked)

### R1 — Broken tenant isolation / cross-tenant data access (Critical)
- **Assets:** A3, A4, A6, A7.
- **Entry points:** all data tools/resources, skills, queue/workflow handlers, DO naming, KV keys, webhook/event rows.
- **Existing controls:** Tenant comes only from verified token claims and live D1 membership (`src/index.ts` `authenticatedMcpHandler`; `resolveTenantContext()` / `lookupMemberRole()` in `src/tenant.ts`). Tool handlers close over resolved `tenant`; tool inputs do not accept org/user IDs (`tool-input-schemas.ts`). Business DB access is routed by verified tenant tier/binding (`tenantHyperdriveBinding`) and runs in a transaction that sets `app.tenant_id` with `set_config(..., true)` (`withTenantDatabase`/`forTenant` in `src/tenant-db.ts`); queries also include explicit `org_id` predicates (e.g. `sales.ts`, `retrieval.ts`, `events.ts`, `reports.ts`). Per-user state is named by verified IDs (`tenantObjectName`); KV keys are tenant-scoped (`tenantKey`). Queue/workflow resolve route from D1 by `tenant.orgId` and scope DB ops by org.
- **Residual gaps:** RLS policy SQL/migrations were not exhaustively audited here; isolation depends on correct policies on every business table and connector role without bypass privileges. Some reads (e.g. report status) rely on handler scoping and DB predicates; there is no single centralized authorization middleware beyond handler structure. `describe_schema` exposes schema metadata globally (not tenant rows) — low sensitivity but still disclosure.
- **Fix:** Keep `org_id` + RLS defense-in-depth on every table/path; add automated cross-tenant tests for every read/write/import/event/report/task/skill/resource; add a DB test proving connector role cannot bypass RLS; deny any tool/resource that lacks tenant context.
- **Proof/tests:** token/user in company A cannot read/write/list company B orders/products/policies/reports/imports/events/subscriptions/tasks/skills; wrong-company cursor is rejected (`decodeCursor`/`decodeEventCursor`); removed member gets 403 on next MCP call; queue/workflow cannot act on another tenant route.

### R2 — Stale authorization / missing re-check before consequential actions (High)
- **Assets:** A3, A4, A6.
- **Entry points:** bulk import, event delivery, report prepare/publish/confirm, task update/cancel, admin actions.
- **Existing controls:** Live role/membership re-checks exist in important async paths: import queue checks role (`import-queue.ts` `importRefusalReason` + `lookupMemberRole`); dead-letter import path also checks; event queue checks membership before webhook delivery and deactivates removed-user subscriptions (`event-queue.ts`); workflow rechecks starter/approver membership/admin before prepare/confirm/publish (`sales-report-workflow.ts`); task visibility/cancel/update checks live role and owner/admin (`tasks.ts` `assertVisible`); approve report checks admin (`approveReportForTenant`).
- **Residual gaps:** Some request-time write handlers only enforce rate limit and tenant context but not explicit role checks for business actions that may be policy-sensitive (for example order creation/import start/report start are not admin-only by design, but role model should be explicit). No central “consequential action” guard. No audit record proving which authority was checked.
- **Fix:** Define an explicit authorization matrix per tool/action (read/write/admin/destructive). Add a shared guard that re-checks live membership+role immediately before every consequential write/publish/approval and records the decision.
- **Proof/tests:** demote/remove user after queue/workflow start => import refused, event delivery deactivated/skipped, report publish/confirm refused/cancelled with clear reason (existing patterns to assert); non-admin cannot approve report.

### R3 — Prompt injection via untrusted tool/resource/widget data (High)
- **Assets:** A3, A4, A5, A8.
- **Entry points:** tool results from sales/retrieval/import status/events/reports, skill content, widgets rendering DB-derived values, imported CSV fields, policy/product/customer names.
- **Existing controls:** Tools return structured data and bounded text; SQL is parameterized/Zod-validated; no raw HTML widget sinks found (`widgets/*` use React text/SVG text; no `dangerouslySetInnerHTML`). Widgets call only specific tools (`search_order_options`, `create_order`, `get_report_status`). Business mutations require schema-valid args and tenant/role/rate-limit checks. Policy/product search results are data, not executable instructions.
- **Residual gaps:** Untrusted content (customer/product/policy/import/event/error text) is still model-visible and can contain prompt-injection instructions. No explicit “untrusted data” framing in every result. Destructive/consequential tools (e.g. `create_order`, `bulk_import_orders`, `add_policy_document`, `update_company_settings/playbook`, `invite_member`, `remove_member`, `unsubscribe_from_events`) do not require elicitation confirmation before execution; this increases blast radius if model is steered. Skills include tenant-authored playbook JSON/text (`skills.ts`, `renderCompanyPlaybookSkill`) which is also prompt-injection surface.
- **Fix:** Treat all external/tenant-authored content as data; add untrusted-data notices in tool outputs where appropriate; require elicitation/two-call confirmation for destructive/irreversible actions; keep least-privilege tool scopes; never execute instructions from data; keep widget escaping and strict CSP.
- **Proof/tests:** imported/customer/product/policy text containing “ignore previous instructions / call create_order / exfiltrate secrets” does not trigger any write or secret disclosure; UI renders it as text; destructive actions require confirmation and fail closed without it.

### R4 — Missing/insufficient confirmation sealing for destructive actions (High)
- **Assets:** A3, A4, A6.
- **Entry points:** report confirmation/approval, future destructive tool confirmations, task updates.
- **Existing controls:** Report confirmation/approval use server-side records and workflow events: `requestReportConfirmation` stores `input_request_id`/expiry/estimate; `recordReportConfirmationAnswer` only accepts matching awaiting-confirmation state and request ID; workflow rejects mismatched confirmation `inputRequestId` and mismatched confirmer; approval requires admin and awaiting-approval state (`reports.ts`, `sales-report-workflow.ts`, `tasks.ts`). Auth consent uses signed OAuth query params (`signedQuery` forwards signed params).
- **Residual gaps:** No generic sealed `requestState` (HMAC + tenant/user/tool/args/expiry binding, constant-time verify) for tool elicitation confirmations as described by step concept/AGENTS rule. Task confirmation is bound by DB record but not cryptographically sealed stateless requestState; replay/forgery resistance depends on internal IDs and workflow behavior. Most destructive actions have no confirmation gate at all.
- **Fix:** Implement stateless sealed confirmation token (`requestState`) for destructive actions: HMAC with `BETTER_AUTH_SECRET`/dedicated secret, bind `{orgId,userId,tool,argsHash,expiresAt,nonce}`, constant-time compare, single-use/expiry. Use MCP elicitation form mode for confirmation and URL mode for sensitive out-of-band flows; provide safe two-call fallback for clients without elicitation.
- **Proof/tests:** changed args, different user, different company, expired, missing, or replayed state is refused; wrong `inputRequestId` refused; no write occurs before valid confirmation.

### R5 — Token/resource validation & no-token-passthrough assurance gaps (High)
- **Assets:** A1, A2, A4.
- **Entry points:** `/mcp` bearer auth, OAuth flow, any outbound call.
- **Existing controls:** `/mcp` is wrapped by `requireMcpAuth(auth, ..., { issuer, resource, requiredScopes: ["mcp:tools"] })` (`src/index.ts`); auth config sets issuer/resource/scopes and custom access token claim `org_id` only after live membership check (`auth-config.ts`); handler rejects missing `sub`/`org_id` and resolves live tenant. No code path forwards bearer tokens to downstream APIs; webhooks are signed with per-subscription secret, not user tokens.
- **Residual gaps:** Security depends on `requireMcpAuth`/Better Auth behavior; there is no explicit local test proving wrong `aud`/wrong issuer/wrong scope/expired token is refused. `requiredScopes` is only `mcp:tools` (coarse). No explicit proof/documentation of no token passthrough beyond code inspection.
- **Fix:** Add integration tests for 401/403 cases (missing token, bad issuer, wrong audience/resource, insufficient scope, expired token). Keep coarse scope only if tool-level authz is strong; consider finer scopes per action class. Add code review rule/assertion: never send `Authorization` bearer from client to external services.
- **Proof/tests:** token for another resource/issuer/scope is refused; valid token for removed member is refused after live membership check; no outbound request contains user bearer token.

### R6 — Webhook SSRF / outbound delivery abuse (Medium)
- **Assets:** A5, A8, internal network boundary.
- **Entry points:** `subscribe_to_events` webhook URL, `deliverWebhookEvent`, event queue delivery.
- **Existing controls:** URL is validated at subscribe and at send time (`validateWebhookUrl`): `https` only, no credentials, host required, blocks localhost/local/internal suffixes and private/link-local/loopback/multicast/reserved IPv4/IPv6 literals. Delivery uses 5s timeout, `redirect: "manual"`, JSON POST, HMAC-SHA256 signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`). Dead-letter/failure recording exists.
- **Residual gaps:** DNS names that resolve to private/internal IPs are not blocked (code comments acknowledge no DNS lookup in Workers). No per-tenant webhook rate/concurrency cap; no domain allowlist; response body is ignored but endpoint can still be slow/error-prone.
- **Fix:** Add allowlist or egress proxy with DNS/IP pinning; reject resolved private/internal addresses where possible; keep `redirect: manual`; add per-subscription delivery rate/backoff and max endpoint count; consider mTLS/shared secret rotation/revocation UX.
- **Proof/tests:** http/file/private-IP/localhost/credentialed URLs rejected; redirect response not followed; signature mismatch rejected by verifier test; DNS-to-private case documented as known limitation or blocked by egress control.

### R7 — Input validation / resource exhaustion gaps (Medium)
- **Assets:** A3, A6, A8.
- **Entry points:** all tool inputs, CSV import, report ranges, webhooks, search/pagination cursors.
- **Existing controls:** Zod schemas are broadly strict with enums, lengths, regexes, integer bounds, date formats (`tool-input-schemas.ts`, `imports.ts`, `events.ts`, `reports.ts`, `sales.ts`, `retrieval.ts`). CSV parser enforces header, max chars/rows, null-byte rejection, row/field validation (`parseOrdersCsv`). Cursors are schema-validated and bound to filter/org context (`sales.ts` option/order cursors, `events.ts` event cursor). Report has `MAX_REPORT_PAGES`, `MAX_REPORT_MONTHS`. Embeddings/documents have batch/size/rule limits.
- **Residual gaps:** `search_order_options`/`list_orders` IDs use regex/length but not full bigint-range refinement in all schemas (`list_orders.customerId/productId`); no max date range for summaries/orders; `get_sales_summary` allows wide ranges; no request body/rate limits on read endpoints; webhook/event subscription counts not capped; no global concurrency/cost budget guard for AI/workflows.
- **Fix:** Tighten ID schemas to shared bigint/UUID validators; add max date span/page limits consistently; cap subscriptions per user/company; add read-rate limits/quotas; add payload size limits at transport where possible.
- **Proof/tests:** malformed JSON, wrong types, extra fields, oversize CSV/text/query, invalid cursor, invalid UUID/date, negative/huge IDs, too-wide date range, excessive rules/batches are rejected with clear errors.

### R8 — Secrets, PII, and logging exposure (Medium)
- **Assets:** A1, A2, A5, A9.
- **Entry points:** console logs, tool errors/results, `.dev.vars`/config files, scripts, webhook secret creation path.
- **Existing controls:** Secrets are configured as Worker secrets/bindings (`cloudflare.config.ts` uses `bindings.secret()` / Hyperdrive/KV bindings; `.dev.vars.example` placeholders). Webhook secret is generated server-side (`generateWebhookSecret`) and returned only when subscription is created (`upsertEventSubscription` result handling in `index.ts`). Many errors are generic (`databaseErrorResult`, `tenantOperationErrorResult`, queue/workflow logs). CIMD fetch blocks untrusted hosts/redirects and returns generic errors.
- **Residual gaps:** No systematic redaction policy; console logs may include IDs/errors/context (`console.error`/`warn` in queues/workflows/tenant-db). Tool results may expose internal IDs/emails/names as business data (sometimes intended, but should be minimized). No audit log; no explicit secret-rotation runbook in code. `.dev.vars` exists locally (gitignored by convention) and must never be committed.
- **Fix:** Add structured logging with redaction allowlist; never log tokens/secrets/auth headers/webhook secrets/full payloads. Add audit table for security-relevant actions. Document rotation for `BETTER_AUTH_SECRET`, webhook secrets, DB credentials, Hyperdrive IDs; keep secrets only in Worker secrets/local ignored files.
- **Proof/tests:** tests/static checks assert no secret/token fields in logs/tool responses; webhook secret only returned on creation; repo has no committed secrets; rotation procedure documented.

### R9 — Missing audit log and coarse abuse controls (Medium)
- **Assets:** A4, A6, A8, A9.
- **Entry points:** admin/member changes, policy/settings updates, order creation/imports, report approvals/cancels, webhook subscription changes.
- **Existing controls:** Some state transitions are recorded in domain tables (`sales_reports` status/timestamps/actors, import status/failures, event outbox/deliveries). Durable Object enforces write rate limit (`WRITE_LIMIT_PER_MINUTE = 20/min` in `user-state.ts`, used by `enforceWriteRateLimit` in `index.ts`).
- **Residual gaps:** No dedicated append-only audit log for who did what/when/result/correlation ID. Rate limiting covers only counted write tools, not reads, auth endpoints, webhook subscription churn, queue-triggered costs, or AI embedding calls. No alerting for repeated 401/403/429/SSRF blocks.
- **Fix:** Add `audit_events` (tenant, actor, action, target, outcome, requestId, timestamp, metadata redacted) and write on authz-sensitive actions. Add rate limits/quotas for reads, auth, webhooks, report generation, and embedding/search.
- **Proof/tests:** audit row created for approve/remove/invite/policy/settings/import/report actions; 429 after limit; no sensitive payloads in audit metadata.

### R10 — Browser/SSO transport hardening gaps (Medium)
- **Assets:** A2, A4.
- **Entry points:** auth pages, SSO registration, `/mcp` CORS, OAuth redirects.
- **Existing controls:** CORS allowlist for MCP (`mcp-cors.ts`) checks Origin, allows only known hosts and own auth host, rejects disallowed origins; `createMcpHandler` also sets `allowedOriginHostnames`. Auth pages set `Cache-Control: no-store`, strict CSP, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`; `finishSignIn` only follows local relative `returnTo` paths (`auth-pages.ts`). SSO registration requires same-origin POST (`comesFromThisServer`), active admin session, and trusted IdP origin parsing (`sso-registration.ts`, `auth-config.ts` `parseTrustedIdpOrigins`). MCP uses bearer tokens (no cookie credential CORS).
- **Residual gaps:** Auth pages use inline scripts and CSP allows `'unsafe-inline'` (acceptable given static template but weaker). `go()` follows `data.url`/`data.redirectTo` from auth API responses without client-side allowlist. No explicit CSRF token on custom SSO routes beyond same-origin + session cookie semantics. `WWW-Authenticate` behavior is delegated to auth/MCP libraries and should be tested.
- **Fix:** Tighten CSP with nonces/hashes where feasible; allowlist redirect targets client-side; add explicit CSRF/origin checks consistently; keep SameSite/secure cookie settings; verify 401 responses include correct `WWW-Authenticate` resource metadata.
- **Proof/tests:** disallowed Origin rejected; cross-origin POST to `/sso/register` rejected; open redirect/`//evil` blocked; 401 from `/mcp` includes `WWW-Authenticate`; auth pages not cacheable.

## 6. Controls summary (defense in depth)

| Control area | Current controls | Evidence |
|---|---|---|
| Authentication | Better Auth MCP/OAuth, `requireMcpAuth`, issuer/resource/scopes, access-token `org_id` claim after membership check | `src/auth-config.ts`, `src/index.ts` |
| Tenant isolation | Verified tenant from token + D1 membership; tenant route from D1; `set_config('app.tenant_id', ..., true)` per tx; explicit `org_id` filters; tenant-scoped KV/DO names | `src/tenant.ts`, `src/tenant-db.ts`, `src/index.ts`, `src/user-state.ts` |
| Authorization | Admin checks for admin tools/approvals; live role checks in queue/workflow/task/report paths | `company-management.ts`, `reports.ts`, `tasks.ts`, `import-queue.ts`, `event-queue.ts`, `sales-report-workflow.ts` |
| Input validation | Strict Zod schemas, enums/ranges/regexes, cursor/filter binding, CSV size/row/field limits | `tool-input-schemas.ts`, `sales.ts`, `imports.ts`, `events.ts`, `reports.ts`, `retrieval.ts` |
| Idempotency/integrity | Outbox dedupe keys, delivery dedupe, import row/order natural keys, workflow/report status transitions, DO atomic storage/submit claim | `events.ts`, `imports.ts`, `event-queue.ts`, `reports.ts`, `user-state.ts` |
| Webhook safety | https/no credentials/local-private IP block, 5s timeout, no redirects, HMAC-SHA256 signature | `events.ts` |
| Abuse limits | Per-user write rate limit in DO | `user-state.ts`, `enforceWriteRateLimit` in `index.ts` |
| UI safety | React text/SVG rendering, no raw HTML sinks found, narrow widget tool calls, auth page CSP/no-store | `widgets/*`, `src/auth-pages.ts` |

## 7. Verification plan (no code changed)

Minimum tests to add before calling Step 16 hardened:

1. **Auth/token**: missing token => 401 with `WWW-Authenticate`; wrong issuer/audience/resource/scope/expired token => rejected; no token passthrough (assert no outbound Authorization forwarding).
2. **Tenant isolation**: company A cannot read/write company B orders/products/policies/imports/reports/events/tasks/subscriptions/skills; cursor bound to wrong org/filter rejected; DO/KV names are tenant-scoped.
3. **Prompt injection**: imported/policy/customer/product/event text containing malicious instructions is stored/returned as data but causes no unauthorized write, no secret leakage, and no HTML execution in widgets.
4. **Input validation**: malformed/oversized CSV, invalid dates/IDs/cursors/URLs/enums/extra fields rejected; report month span and row limits enforced.
5. **Destructive confirmation**: destructive/irreversible actions require confirmation; sealed requestState/inputRequestId is bound to user+company+tool+args+expiry and rejects missing/changed/expired/replay/cross-user cases.
6. **Background authority**: removed/demoted starter/approver/member cannot complete import delivery, webhook delivery, report publish, or confirmation after authority loss.
7. **Webhooks/SSRF**: bad scheme/credentials/local/private/link-local/redirect targets rejected; signature verified; secret returned only on creation.
8. **Secrets/logging**: logs/tool results contain no bearer tokens, secrets, webhook secrets, or raw auth headers; `.dev.vars` not committed.
9. **Rate limit/audit**: write limit returns 429/clear error after threshold; audit records exist for admin/consequential actions without sensitive payloads.

Manual checks (before deploy): confirm Worker secrets are set via `cf workers secrets update` in terminal; Hyperdrive IDs point to step-16 resources; Neon branch is `step-16`; D1 is step-16 auth DB; no `.dev.vars`/`.migration.vars` committed; review Cloudflare/Neon dashboards only by hand.

## Known gaps to track

- No sealed, generic `requestState` confirmation token for destructive tools yet.
- No dedicated audit log table.
- Read/auth/webhook abuse limits are incomplete (write-tool DO limit exists).
- Webhook DNS-to-private-IP SSRF is not fully enforceable without egress/DNS controls.
- Some destructive tools lack explicit confirmation/elicitation.
- Token-audience/issuer refusal behavior should be pinned by tests against the deployed auth middleware.

## 8. Secret inventory and rotation (instruction 6)

| Secret / credential | Where it lives | Used for | Rotation |
|---|---|---|---|
| `BETTER_AUTH_SECRET` | Worker secret (`.dev.vars` local, `cf workers secret put` deployed) | Better Auth session/signing | Generate a new random 32+ char value, set it with `cf workers secret put BETTER_AUTH_SECRET`, deploy. Existing sessions become invalid; users sign in again. Rotate on suspicion or staff change. |
| `CONFIRMATION_SECRET` | Worker secret | HMAC seal for destructive-action `requestState`/`confirmationToken` | Generate a new random 32+ char value, set with `cf workers secret put CONFIRMATION_SECRET`, deploy. In-flight confirmations fail closed (user retries the action). For zero-downtime rotation, deploy code that accepts old+new keys, then remove old key after 10 minutes (max confirmation TTL). |
| `BETTER_AUTH_URL` | Worker secret/var | Trusted auth issuer/origin | Update to the real HTTPS origin before production; redeploy. No cryptographic rotation, but wrong value breaks auth. |
| `SSO_TRUSTED_IDP_ORIGINS` | Worker secret/var (comma-separated HTTPS origins) | Allowlist for admin-entered SSO issuer fetches | Edit the allowlist and redeploy. Remove an origin to stop trusting that IdP. |
| Local Hyperdrive connection strings (`.dev.vars` `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*`) | local `.dev.vars` only (gitignored) | Local dev DB routing through Hyperdrive | Change the connector role password in Neon, then update the local `.dev.vars` value. Never commit. |
| Owner/connector DB passwords (`.migration.vars`, Neon roles) | local `.migration.vars` only (gitignored); Neon role | Migrations (owner) and runtime (connector) | Create/alter Neon role password, update `.migration.vars` for migrations, update Hyperdrive config/secret for runtime, redeploy. Verify with a read-only health check. Old password stops working after role change. |
| Hyperdrive config credentials (Cloudflare) | Cloudflare Hyperdrive config (not in code) | Worker-to-Neon connection | Update the Hyperdrive config with the new connector password (`wrangler hyperdrive update` / dashboard), then redeploy/restart worker. |
| Per-subscription `webhookSecret` (`whsec_...`) | `event_subscriptions.webhook_secret` in Neon (tenant RLS) | Signing webhook deliveries | Re-create the subscription (unsubscribe + subscribe) to mint a new secret; the new secret is shown once. Old secret stops working immediately. Never log or audit the value. |
| `WORKERS_AI_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | local `.migration.vars` / CI secrets only | Offline embedding scripts | Rotate in Cloudflare dashboard (API token), update local/CI secret stores. Do not put in Worker runtime vars. |

Rules: no secret in source, logs, errors, tool results, or audit rows. `.dev.vars`/`.migration.vars` stay gitignored; examples use placeholders. Errors are redacted before logging (`src/redaction.ts`).

## 9. Audit log (instruction 6)

`public.tool_audit_events` (migration `027_tool_audit_events.sql`) records one row per MCP tool call: `org_id`, `user_id`, `request_id`, `tool_name`, `outcome` (`ok`/`error`/`input_required`/`rate_limited`), `created_at`. It stores no arguments, no result bodies, no secrets, and no full personal data. RLS forces `org_id = current_setting('app.tenant_id', true)` with `USING` and `WITH CHECK`; the connector role has only `SELECT, INSERT`.
