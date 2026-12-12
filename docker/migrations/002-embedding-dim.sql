-- 幂等维度迁移：旧维度向量置 NULL（不删除行，保留 dim / quantization_version 供拒检与观测）
UPDATE memory_embeddings SET embedding = NULL WHERE dim IS DISTINCT FROM 1536;
ALTER TABLE memory_embeddings ALTER COLUMN embedding TYPE vector(1536);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_ann
  ON memory_embeddings USING hnsw (embedding vector_cosine_ops);
