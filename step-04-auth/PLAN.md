# Add Better Auth OAuth to step 04

## Summary

Add OAuth to the existing step 04 Worker using its `AUTH_DB` D1 binding. Better Auth will handle user sign-in and MCP OAuth; the Worker will authenticate each `/mcp` request before exposing the existing notes tools. The choices are set: **email and password** for account sign-in and the deployed **workers.dev `/mcp` URL** as the production resource. Company SSO remains optional, as described in the step README.

## Implementation

- Add compatible, pinned Better Auth packages and configure Better Auth with D1, the organization plugin, `mcp()`, `cimd()`, and `jwt()`. Do not add a second OAuth provider. Generate and apply D1 migrations after plugin configuration; they must cover auth, organization, and OAuth/JWKS data.
- Set the production issuer and protected-resource audience to the step 04 workers.dev URL ending in `/mcp`. Use the local loopback URL only for local development. Add an email/password sign-in page and create a personal company for a user on first sign-in.
- Route Better Auth’s sign-in, consent, discovery, and OAuth endpoints through its handler. Protect `/mcp` with bearer-token verification and return `401` plus protected-resource discovery information when the token is missing or invalid. Validate the token’s issuer, expiry, scopes, and audience.
- Use CIMD as the preferred client identification method and expose DCR only as a compatibility fallback. Claude should connect using **Claude’s OAuth client (CIMD)**. ChatGPT can use CIMD and skip DCR when that mode is selected; its exact metadata URL depends on issuer support. Keep refresh-token support and advertise `offline_access` for continued connections. [Claude connector guidance](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp), [ChatGPT OAuth guidance](https://developers.openai.com/plugins/build/auth)
- Resolve the chosen company from verified OAuth identity, make the user and company available to tool handlers, and check current membership and role in D1 on every request. Never accept user or company IDs from tool arguments. Keep note ownership enforcement in KV keys as `org:<orgId>:user:<userId>:note:<noteId>`.
- Keep the JWT plugin’s session-token browser endpoints disabled when using it with the OAuth provider. For CIMD fetching on Workers, use a transport that follows Better Auth’s runtime security requirements for address validation and redirects. [Better Auth MCP plugin](https://better-auth.com/docs/plugins/mcp), [CIMD plugin](https://better-auth.com/docs/plugins/cimd), [JWT plugin](https://better-auth.com/docs/plugins/jwt)

## Tests and acceptance

- Check that OAuth and protected-resource discovery advertise the correct issuer, resource, CIMD support, DCR fallback, and refresh scope.
- Verify missing, invalid, expired, wrong-audience, and insufficient-scope tokens cannot call MCP tools.
- Verify users can sign in, receive a token for the selected company, and cannot read or change another user’s notes; verify members cannot call the admin-only tool.
- Run typecheck and Workers-runtime tests. Test Claude locally where possible; test ChatGPT’s CIMD flow against the deployed endpoint because its metadata fetch may fail against local development. Do not deploy during implementation unless separately requested.

## Assumptions

- The existing `AUTH_DB` database is the intended auth database; it has not yet received Better Auth migrations.
- Email/password is the bootcamp sign-in method. Company SSO is a later optional extension, not part of this change.
- Use the workers.dev URL after deployment. Its hostname must be filled in when the account’s Worker URL is known.
- The bundled skill’s full Claude documentation export was inaccessible in this environment, so the plan uses Claude’s current connector help page and current Better Auth documentation.
