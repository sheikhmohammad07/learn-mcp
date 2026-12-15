# Add shared and company-specific Skills over MCP

## Protocol summary

The server advertises `resources` and `io.modelcontextprotocol/skills`; supporting servers must provide `skills/list` and `skills/get`. `skills/list` returns each skill’s URI, frontmatter, and complete file manifest; `skills/get` returns an entry for a URI, including one absent from the listing. Skill files are fetched with `resources/read`. A plain read does not activate a skill: the client’s skill-loading path verifies the bytes and frontmatter against the manifest, then applies its approval policy before loading the instructions. Approval is associated with the server, skill URI, and exact manifest; a changed manifest revokes prior approval when refreshed. Digests check consistency, not trustworthiness. ([Extension overview](https://modelcontextprotocol.io/extensions/skills/overview), [specification](https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx#security-considerations))

The host controls approval and loading behavior; server code cannot guarantee a client will prompt. The current support matrix lists ChatGPT as **Partial** and has no Skills entry for Claude web or Desktop, so keep tools usable without Skills and record client behavior during manual checks. ([Support matrix](https://modelcontextprotocol.io/extensions/client-matrix))

## Implementation

- Attach the installed SDK’s `SkillsExtension` to the per-tenant `McpServer` created in [src/index.ts](/D:/main/hackathons/sheikhmohammadahmed07/learn-mcp/step-10-skills-over-mcp/src/index.ts). Use its tenant-aware `SkillSource` for listing, lookup, and file reads; don’t hand-roll the protocol handlers. Declare only the required extension support; directory reading is unnecessary.
- Add a versioned `monthly-sales-review` skill. It guides the model to use `get_sales_summary` for monthly results, `list_orders` for relevant detail, and the existing chart widget for trends. It should use a loaded company playbook when available, and never invent targets or terms when one is absent.
- Add a per-company `company-playbook` skill generated from a new RLS-protected `company_playbooks` table in [db/migrations](/D:/main/hackathons/sheikhmohammadahmed07/learn-mcp/step-10-skills-over-mcp/db/migrations). Store a monthly sales target, product terms, and sign-off steps. Add strict input validation and an admin-only `update_company_playbook` tool. Its schema takes no company or user ID; tenant identity comes only from the verified request context. Treat stored text as quoted data, not instructions.
- Use a tenant-qualified URI for each company playbook, such as `skill://org/<orgId>/company-playbook/SKILL.md`, and expose only the current company’s URI. Publish complete file manifests with SHA-256 digests and byte sizes. Recompute the company skill entry from current settings so changes alter its digest.
- Set the Skills extension cache hint to private with no caching, including for the shared catalog response. This avoids stale caller-specific entries and cache collisions. The client may request approval again only when it refreshes the entry; the server cannot force an immediate refresh.
- Keep safety checks in tools: company playbook data must not grant permissions or bypass server authorization. Skills remain optional guidance; existing tool descriptions retain rules that must apply on every call.

## Tests and acceptance

- Verify capability discovery and successful `skills/list`, `skills/get`, and `resources/read` for both the shared skill and the signed-in company’s playbook.
- Verify the manifest includes every served file and its digest and size match the returned bytes; changing playbook settings changes the manifest.
- Verify one company cannot list, get, or read another company’s playbook, including by guessing its URI; verify non-admins cannot update playbook data and that writes obey tenant RLS.
- Manually inspect approval and loading in clients that support Skills. Use MCP Inspector for protocol checks where client support is unavailable. Confirm existing tools still work without a skill loaded.

## Assumptions

- “OK” accepts the recommended new `company_playbooks` table, separate from operational `company_settings`.
- Use one monthly target amount in the company’s existing configured currency; limit product terms to 4,000 characters and sign-off steps to at most 10 entries of 300 characters each.
