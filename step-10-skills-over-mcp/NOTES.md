# Step 10 notes: Skills over MCP

Live server: https://learn-mcp-step-10.sheikhmohammad.workers.dev/mcp
Route: TODO - keep one: Semester edition, On my own, or FDE Hackathon
Hours: TODO - in class ___ h, at home ___ h, total ___ h
Defence video: TODO - record the defence (up to five minutes) and add its link here.

## What I built and how to run it

Step 10 adds Skills over MCP (`io.modelcontextprotocol/skills`) to the Stockroom server, so the server ships know-how alongside its tools.

- **Shared skill:** `skill://monthly-sales-review/SKILL.md` (source in `skills/monthly-sales-review/`) guides the model to call `get_sales_summary` with the first day of the month as `fromDate`, the first day of the next month as the exclusive `toDate`, and `groupBy: "month"`, then use `list_orders` and the sales chart widget (`ui://stockroom/sales-chart.html`) to write a short narrative with recommendations. It contains no company data.
- **Per-company skill:** `skill://org/<orgId>/company-playbook/SKILL.md` is built at request time for the caller's company from `company_playbooks` in Neon (monthly sales target, product terms and sign-off steps), rendered as quoted data under a clear heading inside a fixed template. The company comes from the verified token through the step 7 tenant module, never from tool input.
- **Admin tool:** `update_company_playbook` stores those settings as plain data with tight length limits. It is admin-only; other members are refused.
- **Extension:** `src/skills.ts` uses `SkillsExtension` from `@modelcontextprotocol/server/ext/skills` rather than hand-written `skills/list` and `skills/get` handlers. The server still decides which skills each caller may see: the shared skill for everyone, and only the caller's own company playbook.
- **Caching and approval:** per-company skill lists, `skills/get` and `resources/read` results return `ttlMs: 0` and `cacheScope: "private"`, so a shared cache never shows one company's playbook to another. File digests are SHA-256 over the exact served content, so changing a company's settings changes its manifest and the client asks for approval again (the extension has no version field). The shared skill holds no company data and is safe to cache publicly.
- **Clients without Skills support:** tool descriptions keep what each tool does and the rules that hold on every call (limits, units, when to confirm), so the tools still make sense when a client does not load the skills.

Commands, run inside `step-10-skills-over-mcp/`:

- `npm install`
- `npm run dev` - local Worker
- `npm test` - builds the widgets, then runs Vitest in the Workers runtime
- `npm run typecheck`
- `npm run db:migrate:all` - applies the Neon migrations across the shared and enterprise databases
- `npm run db:seed -- --production <org-id>` - seeds a company in production (optional for testing)
- `npm run deploy` - builds the widgets and deploys the Worker `learn-mcp-step-10`

Deployment (2026-12-20): the Worker is `learn-mcp-step-10` with its own D1 (`learn-mcp-step-10-auth`), KV (`learn-mcp-step-10-settings`), two Hyperdrive configs with query caching off, and its own Neon branches (`step-10`, with `step-10-dev`) on the shared and enterprise projects. 16 migrations are applied to each branch, including `db/migrations/016_company_playbooks.sql`, which creates `company_playbooks` with forced row-level security on `current_setting('app.tenant_id', true)` and grants the connector role only `SELECT, INSERT, UPDATE`. Sign-in is at `/sign-in`, with the company chooser at `/select-company`.

Live checks on 2026-12-20: an unauthenticated `POST /mcp` returns 401 with OAuth protected-resource metadata, `/sign-in` returns 200, and `/.well-known/oauth-protected-resource` returns 200.

## Build and test evidence

- `npm run typecheck`: passed.
- `npx vitest run`: 15 test files, 133 tests passed (2026-12-20).
- `test/tenancy/cross-tenant.test.ts` covers: each company's `skills/list` shows only the shared skill and its own playbook; a guessed other-company playbook URI is refused with JSON-RPC error `-32602`; `skills/get` and `resources/read` return `cacheScope: "private"` and `ttlMs: 0`; the manifest digest matches the served text and changes when settings change; a member's `update_company_playbook` call is refused; the schema limits hold.

## My decisions

Draft from the build - rewrite in your own words, including anything you changed, refused or fixed:

- Used the SDK's `SkillsExtension` instead of hand-writing the `skills/list` and `skills/get` handlers.
- Kept the shared skill free of company data and put each company's settings only in its own playbook.
- Rendered admin-written settings as quoted data inside a fixed template rather than as instructions, and kept server-side checks on every tool that acts on them.
- Returned per-company skill results as private with `ttlMs: 0`, because a shared cache must never hand one company's playbook to another.
- Relied on changing content digests (the extension has no version field) so the client sees changed content and asks the user for approval again.

## Client support

Checked the [MCP client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 2026-12-16. Skills over MCP is not listed as supported for Claude web or Claude Desktop, and ChatGPT is marked partial. The step README notes Anthropic announced public beta support in Claude and Claude Code on 2026-11-24: on by default for Pro, Max and Ultra plans, enabled by an admin on Team plans, with Enterprise to follow. The tools remain available without Skills support, and the server instructions still point the model at the skills.

**Claude (tested 2026-12-20):** this Claude chat did not expose Skills over MCP. It loaded the connector's tools, but no skill list or approval appeared; when asked, Claude confirmed it could not list or read the connector's resources or prompts, and it correctly refused to guess the playbook values. The rest of the server works: the sales chart rendered and the sales and company tools answered. This matches the matrix, which does not list Claude web or Desktop for this extension; availability may depend on plan, version and admin settings. Recorded here as the submission checklist allows.

**ChatGPT (custom MCP server, tested 2026-12-20):** ChatGPT returned Company B's monthly target of **$90,000** and the remaining target of **$89,503.50** for March 2025. Those values were not in the prompt, and no tool returns playbook values (`get_company_settings` returns currency, fiscal year start and sales threshold only), so the only source is the server-served `company-playbook` skill. The March chart showed a single result for 2025-03-01, consistent with the skill's March-only range. ChatGPT is marked partial for Skills over MCP.

Screenshots:

- [ ] `claude.png` - the tools working, plus the support limitation above.
- [ ] `chatgpt.png` - the company-playbook values in use.

To confirm a skill was used: check the client's skill listing/approval prompt for `monthly-sales-review` and the company's `company-playbook`, check that the playbook text shown matches that company's settings (and not the other company's), and check the tool calls the model makes (`get_sales_summary` with the month range and `groupBy: "month"`, then `list_orders` and the sales chart). Where the client does not expose skills, use the MCP Inspector commands below to verify the server side.

## Tenant isolation

Automated step 10 tests cover company-scoped skill lists, `skills/get` and `resources/read`, private cache metadata, digest changes, and rejection of a member's `update_company_playbook` call. Latest test run: 15 test files and 133 tests passed (2026-12-20).

Manual cross-company check so far (2026-12-20): ChatGPT, signed in to Company B, returned Company B's playbook values ($90,000 target and B's terms and sign-off steps) and no Company A values. Claude could not read any playbook because its client does not expose Skills over MCP, so the Company A/B comparison there is still pending. The server-side check with `skills/list`, `skills/get` and `resources/read` (below) is still to run; it shows each user only the shared skill and their own company's playbook, with private cache metadata.

MCP Inspector checks where a client does not support Skills yet:

```text
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-10.sheikhmohammad.workers.dev/mcp --method skills/list --format json
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-10.sheikhmohammad.workers.dev/mcp --method skills/list --verify --format json
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-10.sheikhmohammad.workers.dev/mcp --method skills/get --uri <skill-uri> --format json
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-10.sheikhmohammad.workers.dev/mcp --method resources/read --uri <skill-file-uri> --format json
```

The CLI opens a browser for OAuth on first use; add `--relogin` to sign in again as a different company's user.

## Project defence

Recording (up to five minutes): TODO - record the defence and add its share link here (also put it in the `Defence video:` line at the top). Cover the working server, one tool end to end, one tenant-isolation decision, and one change made.

## Reflection

### What I learned:

### What was hard and how I got past it:

### What I will learn next on my own:
