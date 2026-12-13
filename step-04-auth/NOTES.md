# Step 04 notes

**Live `/mcp` URL:** `https://learn-mcp-step-04.sheikhmohammad.workers.dev/mcp`

> This write-up covers optional prompt 9 (single sign-on). The `/mcp` URL above is the
> step's server; before the SSO screens work on it, apply `migrations/0002_sso.sql` to the
> step's D1 database and deploy again (`npx wrangler d1 migrations apply learn-mcp-step-04-auth
> --remote`, then `npm run deploy`). Nothing here has been tested against a real identity
> provider yet — that needs a test IdP such as a free Okta developer account.

## What I added

- `@better-auth/sso@1.7.30` in `src/auth-config.ts`, as the `sso()` plugin, with
  `organizationProvisioning: { defaultRole: "member" }` so staff who arrive through their
  company's provider join that company as members, and `providersLimit` restricted to
  company admins through our own `isCompanyAdmin()` check.
- `SSO_TRUSTED_IDP_ORIGINS`, an optional comma-separated setting. Better Auth fetches the
  discovery document from an issuer URL an admin typed, so only origins we have vetted may
  be fetched — the same rule the Client ID Metadata Document fetcher follows.
- `src/sso-registration.ts`: our own `/sso/company` (GET) and `/sso/register` (POST)
  handlers, with a strict Zod 4 schema, an Origin check, and the company taken from the
  signed-in session's `activeOrganizationId` — never from the request body.
- `/sso` in `src/auth-pages.ts`, the page a company admin uses to register a provider, and
  a "Continue with your company" form on the `/sign-in` page.
- `migrations/0002_sso.sql`, the `ssoProvider` table (generated with `npx auth generate`
  and diffed against `0001_auth.sql`, so the only difference is that one table).
- `test/sso-registration.test.ts`, 12 tests: no session, no company, member-not-admin,
  foreign Origin, missing field, unknown field, company from the session rather than the
  body, SAML issuer set to our own service-provider entity ID, and the two pages.

`npm run typecheck` is clean, `npm test` passes 28/28, and `npx wrangler deploy --dry-run`
builds.

## How SSO and the connector's OAuth sign-in fit together

They answer two different questions, and they run one after the other.

**SSO answers "who is this person?"** It is authentication. When Claude or ChatGPT starts
connecting the server, the authorization server sends the browser to our `/sign-in` page.
That page now has a second form: the person types their work email, the page calls
`/api/auth/sign-in/sso`, and Better Auth redirects them to the identity provider their
company registered (Okta, Entra ID, and so on). After the provider says yes, Better Auth
creates a session — provisioning a new user if the address belongs to nobody yet — and the
page resumes the connector's flow with `oauth2/continue`.

**The connector's OAuth answers "may this person's AI app talk to this server, and with
which permissions?"** That is authorization, and SSO does not change it. The same
authorization code flow runs as before: consent screen, then an access token issued by *our*
authorization server, carrying `sub`, `org_id`, `role`, scopes, `iss` and `aud`.

So the two fit together as: **the identity provider vouches for the human, our authorization
server vouches for the connector.** Our own rules stay where they were. Every request to
`/mcp` still re-reads the membership row from D1, so a person removed from their company
loses access on the next tool call even if their SSO session is still valid, and the token
still carries the company it was issued for. SSO changes how someone proves who they are at
the sign-in page; it does not widen what any signed-in user may do.

One detail worth remembering: without a verified domain, Better Auth refuses to attach a new
SSO identity to an existing local account by email, because a provider can assert any
address. That is why `domainVerification: { enabled: false }` is set deliberately in
`src/auth-config.ts` — new users are provisioned, existing accounts are not silently
taken over — and why a production deployment should turn DNS TXT verification on.

## Enterprise-Managed Authorization: how it differs from SSO

Both come from the company's identity provider, but they solve different problems.

| | SSO (what I built) | Enterprise-Managed Authorization (what I read about) |
| --- | --- | --- |
| Who authenticates | One employee, in a browser | The AI app, with no browser |
| What is exchanged | A session cookie on our server | An **ID-JAG** traded for our access token |
| Who decides | The employee signs in; IT only owns the provider | IT publishes the policy; employees never click anything |
| Consent | Still shown once, per person, at our consent screen | None — the company authorized the server centrally |
| Timing | Interactive, at sign-in time | Machine-to-machine, at token time |

SSO is *interactive authentication of a human*: someone opens a browser, proves who they
are, and gets a session. Enterprise-Managed Authorization is a *token exchange*: the
company's authorization server hands the AI application an **ID-JAG** (Identity Assertion
JWT Authorization Grant, the grant behind MCP's `io.modelcontextprotocol/enterprise-managed-authorization`
extension), and our authorization server accepts it in place of a sign-in. The point is
scale and control — an admin decides once which employees may use a connector, agents can
run unattended, and no employee ever sees a consent screen. Our server stays the authority
on what a user may do; the extension only changes how that user arrives.

## What our auth server would need to accept an ID-JAG

1. **Add the grant.** Expose the RFC 7523 `jwt-bearer` grant on the token endpoint, so a
   caller presents an ID-JAG instead of an authorization code, and the MCP client's
   registration records which identity providers are trusted for it.
2. **Check the JWT itself, before trusting a single claim.** Fetch the trusted provider's
   published keys from its JWKS URI and verify the signature with an allowed algorithm
   (never `none`), using the matching `kid`. Require `iss` to equal that provider's
   registered issuer, `aud` to equal our authorization server's issuer identifier, and
   `exp` (and `nbf`, when present) to be valid. Also require the `resource` claim to identify
   this MCP server when the profile supplies it; never accept a grant for another server.
   Apply a small clock-skew allowance, protect against replay where the grant supports a
   unique identifier, and cache JWKS responses for a bounded time.
3. **Map the subject to a person and a company.** The stable user identity is the issuer
   plus the JWT's `sub` claim. Look up that linked account first. If it is not linked but
   the ID-JAG includes an email matching a pre-existing account, link only after applying
   an explicit safe account-linking policy (for example verified-domain ownership or an
   explicit `resolveUser` decision); email is a migration aid, not the stable identity. If
   there is no account, decide by policy whether to provision a user or refuse. Resolve the
   company through trusted tenant claims or an existing `member` row, then re-check current
   membership and role against D1 exactly as `/mcp` does today.
4. **Issue our own token.** Only after all of that, mint an access token in our usual shape
   — `sub`, `org_id`, `role`, scopes, `iss`, `aud`, `exp` — so every downstream check, tool
   and tenant rule stays unchanged. The ID-JAG is an *input* to our authorization server; it
   is never forwarded to the MCP server as-is.

## Does Better Auth support it yet?

**No, so I did not build it.** The feature request
[better-auth/better-auth#10338](https://github.com/better-auth/better-auth/issues/10338)
("Native MCP Enterprise-Managed Authorization / ID-JAG support") remains **open**. The
current Better Auth docs list SSO and MCP OAuth support, but no native ID-JAG/JWT bearer
grant or Enterprise-Managed Authorization flow; step 04 pins `better-auth` and its plugins
to `1.7.30`. The request describes the missing token-exchange support. So the flow above is
documented rather than implemented; when Better Auth ships native support, build against
that implementation rather than treating SSO as ID-JAG support.

## Practice answers

_(Filled in after answering the ten questions without AI, per the step README.)_

## Defence video

_(Link added after recording, per [SUBMITTING.md](../SUBMITTING.md#10-defend-your-project).)_

## Reflection

- What I learned: SSO and the connector's OAuth are two separate jobs — the identity
  provider vouches for the human, our authorization server vouches for the connector — and
  an ID-JAG is just a machine-to-machine way of arriving at the same authorization decision
  without a consent screen.
- What was hard and how I got past it: matching Better Auth's `registerSSOProvider` body
  shape exactly (our own SAML service-provider entity ID, not one the caller sends) and
  keeping the company sourced from the session rather than the request; I got past it by
  generating the migration with `npx auth generate` and diffing it against `0001_auth.sql`
  so only the new table changed, then writing tests that assert the org ID comes from the
  session.
- What I will learn next on my own: the IETF Cross-App Access draft behind ID-JAG, and how
  Okta and Entra ID actually publish the grants their agents can carry.
