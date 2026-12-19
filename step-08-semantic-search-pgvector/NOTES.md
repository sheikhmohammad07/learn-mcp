# Step 08 notes

**Live `/mcp` URL:** `https://learn-mcp-step-08.sheikhmohammad.workers.dev/mcp`

## Retrieval evaluation (bge-m3, dev branches)

- Found in the top three: 10/10
- Correct abstentions: 2/2
- Product questions by meaning / words / hybrid: 1/3 · 3/3 · 3/3
- Threshold: the bge-m3 default in `src/retrieval.ts` (the question set needs no per-company tuning)

## Does a search use the vector index?

`npm run explain:search` runs the exact SQL the tools run, as `stockroom_step_08_connector`
with the company set, so row-level security is part of the plan.

At the real size (15 policy passages, 9 product descriptions on the Neon dev branch):

- Policy search: **no vector index**, sequential scan, about 0.26 ms
- Product search: **no vector index**, sequential scan, about 0.20 ms

At a synthetic 10,000 passages (pgvector 0.8.7, `m = 16`, `ef_construction = 64`):

- Planner's choice: **vector index**, 0.80 ms
- Same query with `enable_indexscan = off`: **sequential scan**, 92.21 ms

So the index starts to matter in the low tens of thousands of vectors. Below that, reading a
few hundred kilobytes in order beats a graph walk, and the planner is right to ignore the
index. At 10,000 rows it is about 115 times faster.

The index is `012_hnsw_vector_indexes.sql`: single-column HNSW on
`policy_passages.embedding` and a partial HNSW on `products.description_embedding`. pgvector
0.8 does not support multicolumn HNSW indexes (`access method "hnsw" does not support
multicolumn indexes`), so the company stays in the row and in the row-level-security policy,
not in the index. Both searches set `hnsw.iterative_scan = relaxed_order` because the RLS and
model filters run after the graph walk.

## Storage and Workers AI cost per 1,000 passages

Measured at 10,000 passages with 200-character rules:

- Table (heap and TOAST): 5.73 kB per passage, so about 5.7 MB per 1,000
- HNSW index: 0.80 kB per passage, so about 0.8 MB per 1,000
- One 1,024-number vector is 4.00 kB of the row; the index keeps the graph and points at the
  heap, so it does not duplicate that 4 kB. HNSW allocates pages in large chunks, so its
  per-row figure is only steady at tens of thousands of rows.

**Neon storage** is $0.35 per GB-month (Launch and Scale; 1 GB per project is free). At about
6.5 MB per 1,000 passages:

- 1,000 passages ≈ 0.0065 GB ≈ **$0.0023 per month**
- 1,000,000 passages ≈ 6.5 GB ≈ **$2.28 per month**

Point-in-time restore adds $0.20 per GB-month for the history window, so budget a little more.

**Workers AI** bge-m3 is $0.0118 per million input tokens. The real rules in
`fixtures/policies` average about 100 characters, roughly 25 tokens each:

- 1,000 passages ≈ 25,000 tokens ≈ **$0.0003** (one embedding run; re-embedding costs the same)
- 1,000 questions ≈ 25,000 tokens ≈ **$0.0003**

The vectors are the recurring bill; the embeddings are a rounding error.

## The connector could not call pgvector

`007_tenant_data_boundaries.sql` revoked `EXECUTE` on every function in the schema and changed
the schema's default privileges, and `011` installed pgvector afterwards. The `<=>` operator
is a function call, so every deployed search would have failed with `permission denied for
function cosine_distance` even though the tables were readable. `013_grant_vector_functions_to_connector.sql`
grants `EXECUTE` on the `vector` extension's own functions only, so `SECURITY DEFINER` helpers
stay owner-only.

## Client testing

**ChatGPT (custom MCP server, company B) — 19 December 2026.** All four handover prompts
passed against the deployed `/mcp` URL:

1. Returns window → **45 days**, cited Returns line 3 (enterprise rule; company A's shared rule
   is 30 days on the same line), no abstain. Damaged goods (line 5) and refunds (line 7) also
   cited correctly.
2. Paid holiday → `abstained: true`; the model said the policies don't cover it and did not
   invent an answer.
3. Fragile glassware → `find_products` returned Bubble Wrap (P-103) first, no policy tool used.
4. 12 percent first-order discount → **Yes**, the enterprise cap is 15 percent (Discounts line 4),
   so no approval is needed. Company A never saw the 15/20 percent figures — the isolation proof.

**Claude (company A):** blocked at sign-in — the account is on hold for age verification
(reference TS-019f1666-86f4-7542-822b-1af10e69b06e), so `claude.png` is still owed.

## Two companies, one deployment

| Company | ID | Tier | Database | Connection |
| --- | --- | --- | --- | --- |
| A | `H6A1I88H3TQPukAZXZfEgmTo9jVc1AGP` | shared | `PRODUCTION_DATABASE_URL` | Claude |
| B | `vfVzSRabnItJd1J0zD3hNaQE45lQlvGF` | enterprise | `PRODUCTION_DATABASE_URL_HYPERDRIVE_ENTERPRISE_STOCKROOM` | ChatGPT |

Both companies are on one signed-in account and are chosen at consent time. Company B is moved
to the enterprise tier in D1 (`tenants.tier = 'enterprise'`,
`database_binding_name = 'HYPERDRIVE_ENTERPRISE_STOCKROOM'`, the binding name in
`wrangler.jsonc`) after sign-up, then seeded in its dedicated database.

Both production branches were seeded and embedded before testing:

```text
npm run db:seed -- --production <A>
npm run db:seed -- --production --database=PRODUCTION_DATABASE_URL_HYPERDRIVE_ENTERPRISE_STOCKROOM <B>
npm run embed -- --production --shared-org <A> --enterprise-org <B>
```

Each company ends with 4 customers, 9 products (descriptions embedded), 3 policy documents and
15 passages in its own database. The `tenants` row for B initially named the binding
`HYPERDRIVE_ENTERSTOCKROOM`, which does not exist in `wrangler.jsonc`, so every company B call
would have failed with "Tenant database route is not configured"; the UPDATE above corrected it.

The four handover prompts and their expected results are checked off in the step's submission
checklist after each client is tested.
