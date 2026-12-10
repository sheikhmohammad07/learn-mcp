# Step 06 implementation notes

**Live `/mcp` URL:** `https://learn-mcp-step-06.sheikhmohammad.workers.dev/mcp`

## Tenant boundaries

The business tables in `public` and `staging` all have row-level security enabled and forced. Each table has one policy for `PUBLIC`, so it applies to every role, including the owner, with the lesson 19.8/19.9 predicates:

```sql
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true))
```

With no company setting, the comparison is unknown and no rows are visible or writable. `forTenant(ctx, fn)` is the only business-data transaction boundary: it starts a transaction, parameterizes `set_config` with the company resolved from the verified auth token, invokes the query function, and commits or rolls back. Every sales tool uses it. The seed script uses it for both source and destination companies, and the migration runner uses it for the owner role's migration transaction, because FORCE RLS applies to the table owner too.

## Lesson 19.10 hardening

- Missing and cross-company customer/product IDs both produce the same recoverable `customer or a product was not found for this company` response.
- The connector has no execute grant on application functions. The migration removes its access to views and materialized views in the business schemas; application queries use base tables.
- The connector has no TRUNCATE grant. PostgreSQL table owners have an inherent ability to truncate their own tables, so a `BEFORE TRUNCATE` guard also rejects the connector and the owning role on each business table.
- Runtime database errors and connection errors are logged as fixed generic messages. They do not include SQL, parameters, row values, or driver error text.

## Data matrix and query check (lesson 19.12)

The database integration matrix creates two companies with intentionally different customer, product, and price data. As the connector, it checks every business table and each sales tool under company A, including reads, summaries, pagination, comparisons, and a transactional order write. It also tests a missing tenant setting and cross-company write denial.

The matrix catches a `WITH CHECK (true)` regression: a cross-company insert succeeds, so the matrix reports the policy failure. A missing `WITH CHECK` is not an equivalent leak: PostgreSQL uses the policy's `USING` expression to check new rows when `WITH CHECK` is omitted, which still rejects the other company's row. The matrix also catches a tool query run outside `forTenant`: the company setting is absent, so an expected company-A result disappears.

RLS creates a blind spot for a query that forgets its explicit `org_id` predicate. Inside a valid tenant transaction, PostgreSQL still hides company B's rows, so the connector-side matrix can look correct. The test therefore traces the SQL issued by the tools and runs the query-scope assertion under the disposable database's owner/bypass test role. Business reads must contain a parameterized `org_id = $n` condition, and writes must bind the verified company in their first parameter. The explicit unscoped-query mutation is rejected by this check even though RLS masks its leak from the ordinary matrix.

Run the disposable database matrix with `npm run test:database`; it needs Docker. The ordinary Worker tests run with `npm test`.
