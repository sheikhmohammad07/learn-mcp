# Lessons from the Board's 680/1000 feedback

Second case study: a candidate who did steps 1–11 and 13 well, then lost marks mostly in the second half. These are the traps to avoid.

## Where points were lost (largest first)

| Area | What went wrong | What to do instead |
| --- | --- | --- |
| Step 20, billing | Server never called Stripe, had no webhook, built a placeholder checkout URL. The plan upgraded just because the caller returned the confirmation token the server had handed them, so any admin could reach Enterprise free | Drive billing from Stripe's own record of a completed checkout through a verified webhook; never upgrade on a self-issued token; take company and plan from your own checkout record |
| Step 17, evals | `npm run eval` matched keywords in a script — no model involved; no CI workflow; no `OBSERVABILITY.md` | 30 prompts through the Claude API's MCP connector or typed by hand in both clients, with results recorded per client; add a CI workflow and `OBSERVABILITY.md` |
| Step 18, production | No staging or production environments; deploy scripts only renamed the Worker and neither was deployed; no CI/CD; code identical to step 17; `NOTES.md` still said deploy was deferred | Deploy real staging and production Workers with separate resources; add CI/CD; make the code and notes match reality |
| Screenshots, steps 14–21 | One image reused across steps (18 = 14, 19 = 15, 20 = 16 and 17); step 15's screenshots showed step 16 features | Each step's `claude.png`/`chatgpt.png` must show **that step's own server** doing **that step's own work** — retake after each step, never copy forward |
| Step 12, queues | No queue bound in config; imports ran inside the tool call through the fallback path; `NOTES.md` described a queue and dead-letter queue the config didn't contain | Bind a real Queue and dead-letter queue; prove the tool returns quickly and the work happens in the consumer; never describe resources that aren't configured |
| Cross-tenant suite | Existed only in step 7; from step 8 on, feature checks ran against a mocked database | Keep a real cross-tenant suite passing in **every** step from 7 on; don't mock away tenant enforcement |
| Shared resources | Steps 2–4 shared one KV; steps 4–21 shared one D1; steps 6–20 shared one Hyperdrive; "dedicated" tier used the same Hyperdrive; steps 13–20 reused one Workflow name | Each step gets its own KV, D1, Neon branch, Hyperdrive (shared + dedicated where applicable), Queue and Workflow name — check IDs/names before deploying |
| Confirmation signing key | HMAC key was a constant in `security.ts` in a public repo; no env secret read; anyone could forge a token | Load the signing key from a Wrangler/Cloudflare secret (`bindings.secret()`) and rotate it; never hard-code |
| Reproducibility | From step 9 to 20, `npm run build:widgets` didn't produce the `.ts` module `src/index.ts` imported, so a fresh clone failed typecheck and tests | Confirm a fresh clone runs `npm ci`, `build:widgets`, typecheck and tests with no manual steps; have `typecheck`/`test` run `build:widgets` first |
| Step 14, tasks | Imitated tasks with ordinary tools instead of the MCP Tasks protocol; recorded no client support status | Use the real Tasks protocol; in `NOTES.md` record which clients support it and the working fallback |
| Capstone `CLIENT.md` | A sales proposal with no discovery notes, acceptance tests or client verdict | Include discovery notes, acceptance tests and their recorded results |
| `NOTES.md`, step 7+ | Only a few lines per step, not explaining choices in own words | Explain what you built, the choices you made, and how to run it, plus the three reflection lines |
| Re-submission | — | Re-grade needs new tags (`step-NN-done-v2`); board re-grades those steps |

## Rules we will follow from now on

### Billing (step 20)
- Real Stripe test-mode checkout through the API; webhook verified (signature + timestamp window + event ID replay table).
- Plan and company come from our own checkout record, never from event metadata or a token the server just issued.
- Tests: webhook signature, replay, usage limits.

### Evals and observability (step 17)
- A real model must take part: 30 prompts through the Claude API's MCP connector or typed by hand in Claude and ChatGPT, with results recorded per client.
- Never call keyword matching an eval.
- Add a CI workflow and `OBSERVABILITY.md`.

### Production (step 18)
- Real staging and production Workers, deployed and reachable, with their own resources/secrets.
- CI/CD exists and runs; code is not just step 17's copy; `NOTES.md` reflects actual state.

### Queues, Workflows, Tasks (steps 12–14)
- The binding exists in config before `NOTES.md` mentions it.
- Prove the work leaves the request path (queue consumer / workflow step) and test idempotency and the dead-letter queue.
- Use the real MCP Tasks protocol; record client support status and fallback.

### Screenshots
- One fresh capture per step per client, taken against that step's deployed server, showing that step's feature.
- Never reuse another step's image. The grader can and does compare.

### Per-step resources
- Every step: its own Worker name, KV namespace, D1 (auth), Neon branch, Hyperdrive config(s), queues, workflows, secrets.
- The "dedicated" enterprise Hyperdrive must be a different config from the shared one.

### Secrets and reproducibility
- HMAC keys, signing keys, secrets: always via bindings/secrets, never constants in source.
- Fresh clone must pass `npm ci`, widget build, typecheck and tests. `test` and `typecheck` run `build:widgets` first.

## Cross-check of our fork (steps 00–10, 2026-12-19)

Good so far:
- Resources are unique per step in `wrangler.jsonc` / `cloudflare.config.ts`: distinct KV IDs (steps 2, 3, 4), distinct D1 auth databases (steps 4–9), distinct Hyperdrive configs including separate enterprise bindings (steps 7–9), distinct Worker names.
- `test/tenancy/cross-tenant.test.ts` exists in steps 7, 8, 9 and 10.
- Step 9 widget build is reproducible: `scripts/build-widgets.ts` writes `.generated/widget-html.ts` which `src/index.ts` imports, and `typecheck`, `test`, `dev` and `deploy` all run `build:widgets` first.
- No `nodejs_compat` flags; step 4 `.dev.vars.example` has an empty `BETTER_AUTH_SECRET`.

Gaps to close before tagging:
- **Missing screenshots:** steps 2 (has `chatgpt.png` only), 3, 4, 7, 8 and 10 have no screenshots yet. Every step needs `claude.png` and `chatgpt.png` from that step's own server before `step-NN-done`.
- **Missing Reflection lines:** only steps 4 and 10 have them filled; step 9 has an empty section; steps 00, 01, 03, 05, 06, 07, 08 have no Reflection section; step 02 has no `NOTES.md`; step 07 `NOTES.md` and `PLAN.md` are empty (0 bytes).
- **Tags:** only `step-00-done` exists so far; tag each step after its checklist is complete.
- **Milestone defences:** steps 4, 8 and 10 need recorded public defence videos linked in their `NOTES.md` (only step 4 has notes content now).
