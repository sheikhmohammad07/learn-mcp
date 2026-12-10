# Step 06: Production-ready Neon access

## Summary

The current server creates a `pg.Client` from `DATABASE_URL` for each operation and exposes read-only sales tools. This change will route production requests through Hyperdrive, keep development and production data on separate Neon branches, and enforce tenant isolation in Postgres as well as in the tool queries.

The plan follows the step’s existing requirements and Cloudflare’s guidance: `pg` connects through the Hyperdrive binding; development uses a local connection string for the dev branch; and query caching is disabled while retaining Hyperdrive’s connection pooling. [Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/), [local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/), [query caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)

## Implementation changes

- **Branches and connection roles:** Treat the existing `step-06` Neon branch as production and create a `step-06-dev` child branch from it. Apply and test schema changes on dev first, then apply the same migrations to production. Neon branches are isolated copy-on-write clones; creating the dev branch before applying the new migrations gives both branches a clear, repeatable migration path. [Neon branching](https://neon.com/docs/introduction/branching)
- **Least-privilege access:** Keep the owner credential for migrations and give the Worker a separate connector role created by SQL with `NOBYPASSRLS`. Grant it only the schema and table permissions the tools require; deny schema changes and `TRUNCATE`. Supply its password through a local secret when provisioning and store the production credential in Hyperdrive, never in a committed migration. Neon documents that SQL-created roles receive basic privileges, while Console/API-created roles inherit `neon_superuser` privileges, including `BYPASSRLS`. [Neon roles](https://neon.com/docs/manage/roles)
- **Hyperdrive and local development:** Add a cache-disabled production Hyperdrive binding and change the Worker database helper to use its connection string. Keep `DATABASE_URL` for owner-only migration scripts, outside the Worker’s bindings. Locally, use Wrangler’s Hyperdrive local connection-string override to connect directly to `step-06-dev`; that local route bypasses Hyperdrive pooling, while deployed requests use the production binding. Hyperdrive’s cache-disabled configuration still provides pooling. [Hyperdrive local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/), [Hyperdrive caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)
- **Tenant transactions and RLS:** Add one `forTenant` helper that starts a transaction, sets `app.tenant_id` from the verified request tenant using parameterized `set_config(..., true)`, runs the database work, and commits or rolls back. Route every business-data tool through it. Add a migration that enables and forces RLS on every tenant-owned business table, including staging tables, with `USING` and `WITH CHECK` tied to `current_setting('app.tenant_id', true)`. A missing tenant setting must deny access. Update migration and seed scripts to set the tenant explicitly; seed reads from the demo tenant and writes to the target tenant under their respective contexts. PostgreSQL notes that table owners normally bypass RLS unless it is forced, and that `TRUNCATE` is outside RLS. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [Neon transaction pooling](https://neon.com/docs/connect/connection-pooling)
- **Tool interfaces:** Add `list_orders` with date, customer, and product filters; a default page size of 25, capped at 100; and a validated opaque keyset cursor using stable descending `(order_date, order_id)` ordering. Return only the current page, a concise page summary, and the next cursor. Add `get_sales_summary` with a required date range and `month`, `product`, or `customer` grouping, reusing suitable existing sales queries. Add `create_order` with strict Zod validation; derive the company from the verified tenant, read current product prices inside the transaction, and insert the order and its lines atomically. Keep existing MCP tools, require structured outputs, and ensure errors do not reveal whether another company’s row exists.

## Test plan and acceptance

- Run `npm run typecheck`, `npm test`, and database integration tests against a disposable test database only.
- Verify the connector role has `rolbypassrls = false`, lacks schema-changing and `TRUNCATE` privileges, and can perform only its granted reads and order writes.
- Test that unset or mismatched tenant context returns no rows and rejects cross-tenant writes; verify tenant context does not carry across transactions on a reused connection.
- Test the RLS data matrix across every tenant-owned table and tool, including planted policy and out-of-transaction bugs, plus a query check that catches a missing explicit `org_id` filter.
- Test pagination boundaries, filters, stable cursors, malformed cursors, bounded summaries, and order rollback when any line fails.
- Confirm production Wrangler configuration uses the production Hyperdrive binding with caching disabled; confirm local development targets only the dev branch. Do not deploy as part of this implementation unless separately requested.

The last recorded test run had 29 passing tests and two OAuth-routing timeouts; rerun it first and track those failures separately from the new database checks.

## Assumptions

- The `step-06` Neon branch exists and is the intended production branch; `step-06-dev` will be created as its child.
- Use one cache-disabled Hyperdrive configuration for this step, as the tenant setting and immediate read-after-write behavior require fresh results.
- Keep the existing MCP tool names and behavior unless a tool must be wrapped in the tenant transaction helper.
