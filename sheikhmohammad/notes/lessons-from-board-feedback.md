# Lessons from the Board's 885/1000 feedback

Case study: a candidate who built all 21 steps correctly but lost 115 points. These are the traps to avoid so we don't repeat them.

## Where the 115 points went

| Deduction | Mistake | Root cause |
| --- | --- | --- |
| −30 | Capstone was a 47-line inventory module added to the step 20 server | Let step 20's 30 tools and its tests carry over instead of building the product; capstone tests were step 20's with the number changed; no inventory/purchase-order tests and no cross-company stock/supplier test; the inventory widget said "0 low stock" while showing 2 low-stock products |
| −25 | Evals never ran automatically | Eval script was never executed; it called the Messages API with hand-copied tool definitions instead of the Claude API's MCP connector; default model `claude-3-5-haiku-latest` was retired; capstone eval prompts were step 17's sales prompts, nothing for inventory; manual pass table still said "requires recording" |
| −20 | A real-looking `BETTER_AUTH_SECRET` committed in `step-04-auth/.dev.vars.example` | Put an actual value (44 chars), not a placeholder, in an example file in a public fork |
| −15 | Capstone requirement-reading paragraph missing | `NOTES.md` had no paragraph on which service you would sell first, to whom, and at what price per result (after reading *Sell the work, not the software*) |
| −10 | Billing had no tests | Nothing tested the Stripe webhook signature, the replay table, or usage limits; webhook took company and plan from event metadata instead of our own checkout record; signature compared with `===` instead of constant-time |
| −5 | Client not named in `CLIENT.md` | Had scope, price and five acceptance tests, but no client, no date, no record of the client's own verdict |
| −5 | CIMD could not work when deployed | Staging and production pointed the Client ID Metadata Document fetch at a sidecar on `http://localhost:8080`, which a deployed Worker can't reach |
| −5 | Housekeeping slips | Steps 2 and 4 still set `nodejs_compat`; capstone's dedicated-company Hyperdrive was the same config as the shared one; connector role still named `stockroom_step06_connector` in step 21 |

## Rules we will follow from now on

### Secrets (automatic fail if unrotated)
- `.dev.vars.example` holds placeholders only. A real value, even if it looks harmless, goes in `.dev.vars` (git-ignored) and in `cf workers secrets update` for deployed servers.
- If a real secret is ever committed: rotate it right away, don't just delete the commit (the fork is public and history keeps it).
- Before every commit, check the diff for anything that looks like a key, token, connection string or secret value.

### Capstone (step 21)
- Build a real new product from the required core plus justified extras; don't ship step 20's tools and tests beside a thin module.
- Every new table, tool and widget gets its own tests, including a cross-company attempt on every new resource (stock, suppliers, purchase orders).
- Widget totals must be computed from the actual data (no hard-coded counts like "0 low stock").
- Add the required-reading paragraph to the capstone `NOTES.md` (which service first, to whom, what price per result).
- `CLIENT.md`: named client, date, and the client's own verdict on each acceptance test.
- Dedicated-company Hyperdrive must be a distinct config; rename the capstone connector role (`..._step21_connector`, not `step06`).

### Evals (step 17 onward)
- Never claim a run you didn't perform. If not run, say "not run" in `NOTES.md`.
- Run the script for real through the Claude API's MCP connector with a current model; no retired model IDs as defaults.
- Capstone evals must include the capstone's new tools, not copies of step 17's prompts.
- Fill in the manual pass in Claude and ChatGPT; don't leave "requires recording".
- Run automated evals in CI or a script and keep the output.

### Billing (step 20)
- Tests for: webhook signature, replay table (event ID recorded, replay does nothing), usage limits.
- Take company and plan from our own checkout record, never from the webhook event's metadata.
- Compare webhook signatures in constant time.

### Deployed config hygiene
- No `localhost` URLs in staging or production config. CIMD and any sidecar fetch must be reachable from the deployed Worker (or fall back cleanly and be documented).
- No `nodejs_compat` flag (on by default since 2026-08-04).
- Each step's resources are its own; each dedicated-company DB has its own Hyperdrive config.
- Keep every step's server online; don't delete Workers, D1, KV, branches or Hyperdrive.

### Notes and reflection
- Every step's `NOTES.md` starts with its live `/mcp` URL and ends with the three Reflection lines (what I learned, what was hard and how I got past it, what I will learn next), filled in before tagging `step-NN-done`.
- Milestone defences (steps 4, 8, 10, 15, 18, 21) must be recorded, public, and match the code at the tag.
- Never copy code from another learner. Never open a PR to the bootcamp repo.

## Checks already run on this fork (steps 00–10, 2026-12-19)

- `step-04-auth/.dev.vars.example`: `BETTER_AUTH_SECRET=` is empty; no real secret committed. Keep it that way.
- No `nodejs_compat` in any `cloudflare.config.ts`. Good.
- Reflection status in `NOTES.md`:
  - Complete: step 04, step 10
  - Empty section: step 09
  - No Reflection section yet: step 00, 01, 03, 05, 06, 07, 08
  - Missing `NOTES.md`: step 02
  - **Action:** add the three reflection lines (and live URL) to every step before tagging it `step-NN-done`.
