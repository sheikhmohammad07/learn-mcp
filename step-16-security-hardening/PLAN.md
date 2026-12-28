# Step 16 Security Threat Model Plan

## Goal
Produce `step-16-security-hardening/SECURITY.md` with a ranked threat model for the Stockroom MCP server: assets, attackers, entry points, and top risks. No code changes.

## Inputs to read (before writing SECURITY.md)
- Step spec: `step-16-security-hardening/README.md` (security focus, testing targets, submission checklist).
- MCP docs linked by the step (read in full via `web_fetch`):
  - https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices
  - https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations
- Supporting refs named in step: MCP Elicitation spec, MCP Multi round-trip requests (`requestState`), OWASP LLM01 prompt injection, Cloudflare secrets/rate-limit docs (only as needed for threat/fix mapping).

## Server surfaces to review (must all be covered)
- **Tools / inputs**: `src/index.ts` (tool/resource/prompt registration, handlers, auth gate), `src/tool-input-schemas.ts`.
- **Auth & tenancy**: `src/auth-config.ts`, `src/auth.ts`, `src/auth-pages.ts`, `src/mcp-cors.ts`, `src/tenant.ts`, `src/tenant-db.ts`, `src/tenant-security.ts`, `src/company-management.ts`, `src/sso-registration.ts`, `src/company-settings.ts`, `src/company-playbook.ts`.
- **Data & retrieval**: `src/sales.ts`, `src/retrieval.ts`, `src/embeddings.ts`.
- **Background/state**: `src/imports.ts`, `src/import-queue.ts`, `src/events.ts`, `src/event-queue.ts`, `src/reports.ts`, `src/sales-report-workflow.ts`, `src/tasks.ts`, `src/user-state.ts`.
- **Prompts/skills**: `src/skills.ts`, `src/skill-templates.ts`.
- **Widgets/UI**: `widgets/order-form/main.tsx`, `widgets/orders-table/main.tsx`, `widgets/sales-chart/main.tsx`, `widgets/task-status/main.tsx`, `widgets/shared/mcp.ts`, `.generated/widget-html` usage; auth pages (`src/auth-pages.ts`).
- **Config/secrets surface**: `cloudflare.config.ts`, `.dev.vars.example`, `.migration.vars.example`, `hyperdrive*.json`, migration scripts (owner-credential handling).

## What review already established (carry into threat model)
- Auth: Better Auth + `requireMcpAuth` validates MCP bearer tokens (`iss`/resource/scopes configured in `auth-config.ts`); token must carry `sub`+`org_id`; tenant resolved from live D1 membership (`resolveTenantContext`) and rechecked per request. No token passthrough observed.
- Tenancy/RLS: business DB access goes through `withTenantDatabase`/`forTenant` setting `app.tenant_id` per transaction; queries also include explicit `org_id` predicates. Tenant route resolved from D1; dedicated/shared Hyperdrive binding selected by verified tenant metadata.
- Authz: many writes gate on admin role (`requireCompanyAdmin`), write rate limit (`checkWriteRateLimit` via per-user DO). Some consequential actions still rely on handler-level checks (note in model).
- Background integrity: queue consumers validate schemas, resolve tenant route from D1, re-check live membership/role before consequential import/event/report actions; idempotency/outbox/dedupe patterns present.
- Elicitation/confirmation: report large-range confirmation + manager approval modeled in DB/workflow/tasks with request IDs/state checks; task updates require owner visibility and matching `inputRequestId`. No sealed signed `requestState` HMAC pattern observed (flag as gap vs step concept).
- Events/webhooks: webhook URL validation blocks bad schemes/credentials/local/private literals; HMAC-SHA256 signed delivery, timeout, `redirect: manual`; secrets generated per subscription and returned once. Residual SSRF risk for DNS names resolving to internal IPs (no DNS resolution check).
- Prompt injection / untrusted data: DB/import/event/skill text can flow into tool results and widgets; widgets render as React text/SVG text (no raw HTML sinks found) but content is still model-visible prompt-injection surface.
- Secrets/logging: secrets expected in Worker secrets/.dev.vars (not committed); logs include some structured metadata/errors (`console.error`/`warn`). Need to confirm no token/secret values logged and no secrets in tool results.
- Gaps to rank/evidence in SECURITY.md: missing explicit token-audience refusal path messaging beyond library behavior (verify), no explicit Origin validation beyond MCP handler/CORS allowlist details, no rate limiting on reads/auth endpoints beyond write DO counter, no audit log table/action trail, webhook SSRF DNS-rebinding gap, no sealed elicitation requestState for destructive confirmations, schema gaps (e.g. some ID/date bounds), error/log leakage review, SSO registration/browser redirect trust assumptions.

## SECURITY.md structure (deliverable)
1. **System overview** — what Stockroom MCP server does; components (Worker `/mcp`, Better Auth/D1, Neon via Hyperdrive, KV, DO, Queues, Workflows, MCP Tasks, widgets/skills).
2. **Assets** (ranked by sensitivity): tenant business data, auth tokens/sessions, secrets (`BETTER_AUTH_SECRET`, DB/Hyperdrive creds), webhook secrets, membership/role/admin capability, background job integrity, audit-relevant records, availability/cost budget.
3. **Attackers & trust boundaries** — external internet client, malicious/compromised MCP client or prompt-injected model, authenticated but malicious tenant user, removed/demoted insider, cross-tenant attacker, malicious webhook endpoint/operator, supply-chain/dependency, operator/error.
4. **Entry points** — `/mcp` tool calls; OAuth/auth pages/endpoints; SSO registration endpoint; queue consumers; workflow events; task handlers; webhook delivery; widgets (tool output rendering); skill/resource reads; config/secrets/env.
5. **Top risks (ranked)** — for each: risk, affected assets/entry points, existing controls (with file/function evidence), residual gap, recommended fix, and proof/test to add. Cover at minimum the step’s required cases:
   - token for wrong audience/issuer/service refused / no passthrough
   - cross-tenant access blocked (tool + RLS + tenant routing)
   - prompt injection in outsider-written text/import/event data cannot trigger unauthorized write
   - oversized/malformed input rejected
   - secrets never in logs/tool results; secret hygiene/rotation notes
   - destructive/irreversible actions require confirmation (elicitation) and sealed/bound requestState
   - rate limits and audit log gaps
6. **Controls summary** — defense-in-depth map (authn, authz, tenant isolation, validation, idempotency, webhook signing, confirmation gates).
7. **Verification plan** — tests to prove each fix (map to step README testing targets) and manual checks; note no code changed in this pass.

## Execution steps (after approval)
1. Read the two MCP docs with `web_fetch` and extract the exact requirements to cite.
2. Reconcile doc requirements with reviewed code evidence; fill any evidence gaps by reading specific handlers.
3. Write `step-16-security-hardening/SECURITY.md` with the structure above, ranked risks, and file/function references.
4. Quick sanity pass: ensure all requested surfaces are named and required risk cases appear.
5. Report back with the threat-model highlights; no code changes.

## Verification
- `SECURITY.md` exists in `step-16-security-hardening/` and includes assets, attackers, entry points, and ranked top risks.
- Every requested surface (tools/resources/prompts/widgets/skills/elicitation confirmations/DOs/queues/workflows/tasks/events) is covered.
- Each top risk includes existing control + gap + fix + proof/test.
- No code files changed.
