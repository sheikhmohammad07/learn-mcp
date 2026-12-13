-- Step 08: approximate nearest-neighbour indexes for search by meaning.
--
-- HNSW builds a graph over the vectors and walks it to the nearest neighbours
-- instead of comparing the question with every row. The search becomes
-- approximate: it may miss a neighbour that is barely closer, in exchange for
-- reading a few pages instead of the whole table. Rebuild it after a change of
-- model, because the graph is built from that model's vectors.
--
-- At this step's size (dozens of passages, a handful of products) the planner
-- keeps a sequential scan, and that is correct: reading a few hundred
-- kilobytes in order is cheaper than a graph walk. The index starts to matter
-- at tens of thousands of vectors, where a sequential scan reads gigabytes and
-- every question would wait on it. `npm run explain:search` shows the plan at
-- the current size and at a synthetic ten thousand rows, side by side.
--
-- The row-level-security and model filters are applied after the graph walk,
-- so pgvector 0.8's iterative scan asks for more candidates until the filtered
-- query has enough rows. `src/retrieval.ts` turns that on for each search.
--
-- m = 16 is the number of neighbours each node keeps at the bottom layer (the
-- pgvector default) and ef_construction = 64 the size of the candidate list
-- while building. Raising both improves recall and costs build time, memory
-- and storage; lower both for a cheaper, rougher index.

CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- A product without a description has no vector, so it never needs a graph node.
CREATE INDEX products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE description_embedding IS NOT NULL;
