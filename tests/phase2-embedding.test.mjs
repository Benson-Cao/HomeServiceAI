/**
 * 阶段 2 专项：真 Embedding 维度 + SQL ANN + 跨维度迁移隔离。
 *
 * 全部离线：mock PG + fake fetch，绝不连真 DB / 不发网络 / 不烧钱。
 * 核心是 Ⓙ —— 第一次在持久化层真检验验收项 ⓘ：
 * 换 embedding_dim / quantization_version 后旧向量被隔离拒检，且可观测、不删除。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CONTRACT_VERSION } from '../build/seams/contract-version.js'
import {
  SCHEMA_SQL, EMBEDDING_DIM, MIGRATION_TARGET_DIM,
  embeddingSchemaSql, migrationSql, ANN_SEARCH_SQL, embeddingParams,
} from '../build/src/providers/pgvector.js'
import { hashEmbedder, realEmbedder, localProjectionEncoder } from '../build/src/providers/embedder.js'
import { createHttpEmbeddingEncoder } from '../build/src/providers/embedding-http.js'
import { pgAnnRetriever } from '../build/src/providers/pg-ann.js'
import { createL0Stack } from '../build/src/runtime/l0-stack.js'
import { assemble } from '../build/src/runtime/assemble.js'
import { annProfile, recallWithAnn } from '../build/src/runtime/phase2-gateway.js'
import { profileA } from '../build/src/profiles/profile-a.js'
import { profileB } from '../build/src/profiles/profile-b.js'
import { bindings } from '../build/src/profiles/bindings.js'
import { createMockPgClient } from '../scripts/mock-pg.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const lf = (s) => s.replace(/\r\n/g, '\n')
const NOW = '2026-11-19T02:00:00.000Z'

function fakeResponse(overrides = {}) {
  return {
    ok: true, status: 200, statusText: 'OK',
    headers: { get: () => null },
    json: async () => ({}),
    text: async () => '',
    ...overrides,
  }
}

function recordRow(id, embeddingDim, quantizationVersion) {
  return {
    event_id: id, principal: 'parent', bank_id: 'home',
    occurred_at: NOW, recorded_at: NOW, valid_from: null, valid_to: null,
    content: `阶段2 隔离样本 ${id}`, scene: null, raw_pointer: null,
    dedupe_fingerprint: `fp_${id}`, state: 'visible',
    accepted_at: NOW, visible_at: NOW,
    provenance: {
      producer_plugin_id: 'scene.memory', pipeline_run_id: 'run_phase2',
      contract_version: CONTRACT_VERSION, model_id: 'phase2-test',
      embedding_dim: embeddingDim, quantization_version: quantizationVersion,
      evidence: {
        quotes: [id], proof_count: 1, confidence: 0.6, freshness: 'new',
        valid_time: { valid_from: null, valid_to: null },
      },
    },
    vector: null, archive_reason: null, mental_model: null, facts: [id],
  }
}

// ── DDL / 迁移 ────────────────────────────────────────────────────────────

test('Ⓐ 默认 DDL 逐字不变，任意维度可生成，非法维度被拒', () => {
  const initdb = lf(readFileSync(join(ROOT, 'docker/initdb/01-schema.sql'), 'utf8').trim())
  assert.equal(lf(SCHEMA_SQL.trim()), initdb, '默认 16 维下与 initdb 逐字一致（保住 116 项）')
  assert.equal(embeddingSchemaSql(EMBEDDING_DIM), SCHEMA_SQL)
  assert.equal(EMBEDDING_DIM, 16)
  assert.equal(MIGRATION_TARGET_DIM, 1536)

  const big = embeddingSchemaSql(1536)
  assert.match(big, /vector\(1536\)/)
  assert.doesNotMatch(big, /vector\(16\)/)
  assert.match(big, /CREATE EXTENSION IF NOT EXISTS vector/)
  for (const bad of [0, -1, 16001, 1.5, '16; DROP TABLE x', NaN]) {
    assert.throws(() => embeddingSchemaSql(bad), /非法 embedding 维度/, `应拒绝 ${String(bad)}`)
  }
})

test('Ⓑ 迁移文件 = migrationSql(1536) 逐字一致，幂等且绝不删除行', () => {
  const file = lf(readFileSync(join(ROOT, 'docker/migrations/002-embedding-dim.sql'), 'utf8'))
  assert.equal(file, lf(migrationSql(1536)))
  assert.doesNotMatch(file, /\bDELETE\b|\bTRUNCATE\b|\bDROP\b/i)
  assert.match(file, /UPDATE memory_embeddings SET embedding = NULL WHERE dim IS DISTINCT FROM 1536/)
  assert.match(file, /ALTER COLUMN embedding TYPE vector\(1536\)/)
  assert.match(file, /USING hnsw \(embedding vector_cosine_ops\)/)
  assert.match(file, /IF NOT EXISTS/i)
  assert.equal(lf(migrationSql(768)), lf(migrationSql(768)), '同维度重复生成结果确定')
  assert.notEqual(lf(migrationSql(768)), lf(migrationSql(1536)))
  assert.throws(() => migrationSql('x'), /非法目标维度/)
})

test('Ⓒ ANN_SEARCH_SQL 全参数化，WHERE 同时按 dim/量化版本/契约版本过滤', () => {
  assert.match(ANN_SEARCH_SQL, /<=> \$1::vector/)
  assert.match(ANN_SEARCH_SQL, /e\.dim = \$2/)
  assert.match(ANN_SEARCH_SQL, /e\.quantization_version = \$3/)
  assert.match(ANN_SEARCH_SQL, /e\.contract_version = \$4/)
  assert.match(ANN_SEARCH_SQL, /r\.bank_id = \$5/)
  assert.match(ANN_SEARCH_SQL, /r\.state = 'visible'/)
  assert.match(ANN_SEARCH_SQL, /e\.embedding IS NOT NULL/)
  assert.match(ANN_SEARCH_SQL, /LIMIT \$6/)
  assert.doesNotMatch(ANN_SEARCH_SQL, /ORDER BY[\s\S]*\$\{/) // 无模板拼接
})

test('Ⓓ embeddingParams：维度不符写 NULL，但保留真实 dim 供可观测隔离', () => {
  const good = embeddingParams('ev_g', [0.1, 0.2], 2, 'q1', 2)
  assert.equal(good[1], '[0.1,0.2]')
  const mismatched = embeddingParams('ev_bad', [0.1, 0.2, 0.3], 3, 'q1', 2)
  assert.equal(mismatched[1], null, '不写非法维向量')
  assert.equal(mismatched[2], 3, '仍记录实际维度 3')
  assert.equal(mismatched[3], 'q1')
  assert.equal(mismatched[4], CONTRACT_VERSION)
})

// ── 真 Embedder ────────────────────────────────────────────────────────────

test('Ⓔ realEmbedder：可注入 encoder，dim/modelId/量化版本进入 provenance 口径', () => {
  const fixed = new Array(8).fill(0.25)
  const emb = realEmbedder({ dim: 8, modelId: 'bge-m3-test', quantizationVersion: 'q9', encode: () => fixed })
  assert.equal(emb.dim, 8)
  assert.equal(emb.modelId, 'bge-m3-test')
  assert.equal(emb.quantizationVersion, 'q9')
  assert.deepEqual(emb.embed('你好'), fixed)
  assert.deepEqual(emb.embed('你好'), emb.embed('你好'), '确定性')
  assert.equal(emb.stats.requests, 3)
  assert.equal(emb.stats.fallbacks, 0)
  assert.equal(emb.stats.lastError, null)
})

test('Ⓕ encoder 返回错维度 / 抛错 → 降级不抛穿内核，且可观测', () => {
  const a = realEmbedder({ dim: 8, modelId: 'm', encode: () => [1, 2, 3] })
  const v1 = a.embed('x')
  assert.equal(v1.length, 8)
  assert.ok(v1.every(Number.isFinite))
  assert.equal(a.stats.fallbacks, 1)
  assert.match(a.stats.lastError, /非法向量/)

  const b = realEmbedder({ dim: 8, modelId: 'm', encode: () => { throw new Error('boom') } })
  const v2 = b.embed('x')
  assert.equal(v2.length, 8)
  assert.equal(b.stats.fallbacks, 1)
  assert.match(b.stats.lastError, /boom/)
})

test('Ⓖ localProjectionEncoder：N 维、L2 归一、不同文本不同向量', () => {
  const enc = localProjectionEncoder(32)
  const a = enc('客厅灯晚上七点自动开')
  const b = enc('孩子周三下午有钢琴课')
  assert.equal(a.length, 32)
  assert.ok(a.every(Number.isFinite))
  const norm = Math.sqrt(a.reduce((n, x) => n + x * x, 0))
  assert.ok(Math.abs(norm - 1) < 1e-9, `L2 归一，实得 ${norm}`)
  assert.notDeepEqual(a, b)
  assert.throws(() => localProjectionEncoder(0))
})

// ── HTTP 外环 ──────────────────────────────────────────────────────────────

test('Ⓗ HTTP encoder：请求形状正确，同步槽读到真向量', async () => {
  const calls = []
  const vec = new Array(4).fill(0.5)
  const enc = createHttpEmbeddingEncoder({
    endpoint: 'http://local.test/v1/embeddings', model: 'bge-m3', dim: 4, apiKey: 'k',
    fetch: async (url, init) => {
      calls.push({ url, init })
      return fakeResponse({ json: async () => ({ data: [{ embedding: vec }] }) })
    },
  })
  assert.equal(await enc.prepare('客厅灯'), true)
  assert.deepEqual(enc.encodeSync('客厅灯'), vec)
  assert.deepEqual(enc.encodeSync('未预取'), [], '未命中返回空数组触发降级')
  assert.equal(enc.cached(), 1)
  const sent = JSON.parse(calls[0].init.body)
  assert.deepEqual(sent.input, ['客厅灯'])
  assert.equal(sent.model, 'bge-m3')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer k')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(enc.stats.succeeded, 1)
  assert.equal(enc.stats.lastError, null)
})

test('Ⓘ HTTP encoder：429 退避重试；协议错/维度错 → 不抛穿、错误可观测', async () => {
  let n = 0
  const vec = new Array(4).fill(0.5)
  const enc = createHttpEmbeddingEncoder({
    endpoint: 'http://x/emb', model: 'm', dim: 4, maxRetries: 1,
    fetch: async () => {
      n++
      if (n === 1) return fakeResponse({ ok: false, status: 429, headers: { get: (k) => k === 'Retry-After' ? '0.001' : null } })
      return fakeResponse({ json: async () => ({ embedding: vec }) }) // 兼容 Ollama 形状
    },
  })
  assert.equal(await enc.prepare('x'), true)
  assert.deepEqual(enc.encodeSync('x'), vec)
  assert.equal(enc.stats.retried429, 1)

  const bad = createHttpEmbeddingEncoder({
    endpoint: 'http://x/emb', model: 'm', dim: 4,
    fetch: async () => fakeResponse({ json: async () => ({ data: [{ embedding: [1, 2] }] }) }),
  })
  assert.equal(await bad.prepare('x'), false)
  assert.deepEqual(bad.encodeSync('x'), [])
  assert.match(bad.stats.lastError, /响应向量非法/)
  assert.equal(bad.stats.failed, 1)
})

// ── SQL ANN ────────────────────────────────────────────────────────────────

test('Ⓙ ANN retriever：参数化查询、按 allowed 集二次过滤、未 prepare 不抛', async () => {
  const { client, records, embeddings, queries } = createMockPgClient()
  records.set('a', recordRow('a', 4, 'q2'))
  records.set('b', recordRow('b', 4, 'q2'))
  embeddings.set('a', { event_id: 'a', embedding_text: '[1,0,0,0]', dim: 4, quantization_version: 'q2', contract_version: CONTRACT_VERSION })
  embeddings.set('b', { event_id: 'b', embedding_text: '[0,1,0,0]', dim: 4, quantization_version: 'q2', contract_version: CONTRACT_VERSION })

  const ann = pgAnnRetriever({ client, dim: 4, quantizationVersion: 'q2' })
  assert.deepEqual(ann.search({ text: '', vector: [], records: [], k: 10 }), [], '未 prepare → 空，不抛穿内核')
  assert.equal(await ann.prepare([1, 0, 0, 0], 'home', 10), true)
  const q = queries.find((x) => x.sql === ANN_SEARCH_SQL)
  assert.ok(q)
  assert.deepEqual(q.params.slice(0, 6), ['[1,0,0,0]', 4, 'q2', CONTRACT_VERSION, 'home', 10])
  assert.deepEqual(ann.pendingHits().map((h) => h.fact_id).sort(), ['a', 'b'])
  assert.ok(ann.pendingHits().every((h) => h.channel === 'semantic'))
  assert.deepEqual(ann.search({ text: '', vector: [], records: [{ event_id: 'a' }], k: 10 }).map((h) => h.fact_id), ['a'])
  assert.equal(ann.stats.succeeded, 1)
  assert.equal(ann.stats.lastError, null)

  const wrong = pgAnnRetriever({ client, dim: 4, quantizationVersion: 'q2' })
  assert.equal(await wrong.prepare([1, 2], 'home', 10), false, '查询向量维度错 → 拒绝')
  assert.match(wrong.stats.lastError, /维度不符/)
})

// ── 核心：跨维度迁移后旧向量隔离（PG 层第一次真检验 ⓘ） ────────────────────

test('Ⓚ 跨维度迁移隔离：旧 dim / NULL 向量被 SQL 与 provenance 双重拒检，且不删除', async () => {
  const { client, records, embeddings } = createMockPgClient()
  // 三条：旧维度有向量、旧维度已被 migration 置 NULL、新维度正常向量。
  for (const [id, d, q] of [['ev_old', 16, 'q1'], ['ev_migrated', 16, 'q1'], ['ev_new', 1536, 'q2']]) {
    records.set(id, recordRow(id, d, q))
  }
  embeddings.set('ev_old', {
    event_id: 'ev_old', embedding_text: `[${new Array(16).fill(0.1).join(',')}]`,
    dim: 16, quantization_version: 'q1', contract_version: CONTRACT_VERSION,
  })
  embeddings.set('ev_migrated', {
    event_id: 'ev_migrated', embedding_text: null,
    dim: 16, quantization_version: 'q1', contract_version: CONTRACT_VERSION,
  })
  embeddings.set('ev_new', {
    event_id: 'ev_new', embedding_text: `[${new Array(1536).fill(0.2).join(',')}]`,
    dim: 1536, quantization_version: 'q2', contract_version: CONTRACT_VERSION,
  })

  const stack = await createL0Stack(client, { dim: 1536, quantizationVersion: 'q2' })
  const quarantined = stack.vector.quarantined()
  assert.ok(quarantined.includes('ev_old'), '旧维度向量被标隔离')
  assert.ok(quarantined.includes('ev_migrated'), 'migration 置 NULL 的行被标隔离')
  assert.ok(!quarantined.includes('ev_new'), '新维度向量正常')

  const emb = realEmbedder({ dim: 1536, modelId: 'phase2-real', quantizationVersion: 'q2' })
  const ann = pgAnnRetriever({ client, dim: 1536, quantizationVersion: 'q2' })
  const app = assemble(annProfile({
    embedder: emb, retriever: ann, storage: stack.storage, vector: stack.vector,
  }))
  assert.ok(app.service)

  const res = await recallWithAnn(app, emb, ann, {
    principal: 'parent', bank_id: 'home', query: '阶段2', token_budget: 512,
  })

  // ① SQL 层：ANN 只召回新维度
  assert.deepEqual(ann.pendingHits().map((h) => h.fact_id), ['ev_new'])
  assert.equal(ann.stats.failed, 0)
  // ② 场景插件层：provenance 不符 → quarantine 事件 + 不进候选
  assert.ok(res.quarantined.includes('ev_old'))
  assert.ok(res.quarantined.includes('ev_migrated'))
  assert.equal(res.items.some((i) => i.fact_id === 'ev_old'), false)
  assert.equal(res.items.some((i) => i.fact_id === 'ev_migrated'), false)
  // ③ 隔离 ≠ 删除
  assert.equal(stack.storage.get('ev_old').state, 'visible')
  assert.equal(stack.storage.get('ev_migrated').state, 'visible')
  assert.ok(stack.storage.get('ev_old').provenance, '证据链完整保留')
  // ④ 契约未漂移
  assert.equal(res.contract_version, CONTRACT_VERSION)
  assert.equal(CONTRACT_VERSION, '1.2.0')
})

// ── 装配与 A 档边界 ────────────────────────────────────────────────────────

test('Ⓛ annProfile 的 seam 集合与 A/B 严格一致，默认 bindings 未挂真 provider', () => {
  const emb = realEmbedder({ dim: 4, modelId: 'x' })
  const ann = pgAnnRetriever({ client: { query: async () => ({ rows: [] }) }, dim: 4, quantizationVersion: 'q2' })
  const p = annProfile({ embedder: emb, retriever: ann })
  const ids = (x) => x.providers.map((b) => b.seam).sort()
  assert.deepEqual(ids(p), ids(profileA))
  assert.deepEqual(ids(p), ids(profileB))
  assert.equal(p.providers.length, profileA.providers.length)

  const defaultEmbedder = bindings().find((b) => b.seam === 'embedder').factory()
  assert.equal(defaultEmbedder.modelId, 'hash-embedder', 'DEFAULTS 仍是 v1.2.0 的确定性实现')
  assert.equal(defaultEmbedder.dim, 16)
  const defaultRetriever = bindings().find((b) => b.seam === 'retriever.semantic').factory()
  assert.equal(defaultRetriever.kind, 'cosine')
  assert.equal(hashEmbedder().dim, 16)
})

test('Ⓜ 静态证明：场景插件源码不含阶段 2 任何新实现名', () => {
  const src = readFileSync(join(ROOT, 'src/scenes/memory-scene.ts'), 'utf8')
  const forbidden = [
    'realEmbedder', 'localProjectionEncoder', 'createHttpEmbeddingEncoder',
    'pgAnnRetriever', 'pgvector-ann', 'ANN_SEARCH_SQL', 'migrationSql',
    'embeddingSchemaSql', 'MIGRATION_TARGET_DIM', 'MH_EMBEDDING_DIM',
    'annProfile', 'recallWithAnn', 'retainWithEmbedding', 'profile-ann',
    'vector_cosine_ops', 'hnsw',
    'llmSemanticExtractor', 'parseFactList', 'llmSemanticSummarizer', 'cleanSummary',
    'semanticProfile', 'retainWithSemanticFacts', 'precomputeWithModel',
    'createSemanticPrecompute', 'profile-semantic',
    'directorySource', 'contentFingerprint', 'safePath', 'createWebServer',
    'createMcpServer', 'PROTOCOL_VERSION', 'memory_retain',
    'revocationList', 'withRevocations', 'reloadableDirectory', 'deviceAllowed',
    'createRateLimiter', 'createCostBudget', 'createMetrics', 'createOps',
    'MH_RATE_MAX', 'MH_TOKEN_BUDGET',
  ]
  const hit = forbidden.filter((w) => src.includes(w))
  assert.deepEqual(hit, [], `场景插件不应知道具体实现：${hit.join(', ')}`)
})
