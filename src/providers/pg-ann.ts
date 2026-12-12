import { ANN_SEARCH_SQL, type PgLikeClient } from './pgvector.js'
import { CONTRACT_VERSION } from '../../seams/contract-version.js'
import type { RetrieverProvider, RetrieverInput, ScoredHit } from '../pipeline/types.js'

/**
 * SQL ANN 检索 provider（填既有 `retriever.semantic` seam，A 档）。
 *
 * 与 ② 同构的同步阻抗桥接：
 *   1. `prepare(queryVector, bankId, k)` 异步发 `ANN_SEARCH_SQL`，结果进同步槽；
 *   2. `search()` 从槽取，按场景插件给出的 `records`（已过 expiry / provenance 拒检）再过滤一次；
 *   3. 场景插件源码一行未改，融合权重 `CHANNEL_WEIGHTS` 也不动。
 *
 * 旧向量在 SQL 的 WHERE 里就按 `dim / quantization_version / contract_version` 排除，
 * 叠加场景插件的 provenance 二次拒检 —— 换 embedding 模型后「不报错、只变差」被双保险拦住。
 */

export interface PgAnnStats {
  queries: number
  succeeded: number
  failed: number
  lastHitCount: number
  lastError: string | null
}

export interface PgAnnRetrieverHandle extends RetrieverProvider {
  prepare(vector: number[], bankId: string, k: number): Promise<boolean>
  readonly stats: PgAnnStats
  /** 最近一次 prepare 得到的原始命中（可观测）。 */
  pendingHits(): ScoredHit[]
}

export function pgAnnRetriever(options: {
  client: PgLikeClient
  dim: number
  quantizationVersion: string
  contractVersion?: string
}): PgAnnRetrieverHandle {
  const { client, dim, quantizationVersion } = options
  const contractVersion = options.contractVersion ?? CONTRACT_VERSION
  let pending: ScoredHit[] = []
  const stats: PgAnnStats = {
    queries: 0, succeeded: 0, failed: 0, lastHitCount: 0, lastError: null,
  }

  async function prepare(vector: number[], bankId: string, k: number): Promise<boolean> {
    stats.queries++
    if (!Array.isArray(vector) || vector.length !== dim || !vector.every(Number.isFinite)) {
      pending = []
      stats.failed++
      stats.lastError = `查询向量维度不符（期望 ${dim}，实得 ${vector?.length ?? 'null'}）`
      return false
    }
    try {
      const res = await client.query(ANN_SEARCH_SQL, [
        `[${vector.join(',')}]`, dim, quantizationVersion, contractVersion, bankId, k,
      ])
      pending = (res.rows ?? []).map((r) => ({
        fact_id: String(r.event_id),
        score: Number(r.score),
        channel: 'semantic' as const,
      }))
      stats.succeeded++
      stats.lastHitCount = pending.length
      stats.lastError = null
      return true
    } catch (err) {
      pending = []
      stats.failed++
      stats.lastError = err instanceof Error ? err.message : String(err)
      return false
    }
  }

  return {
    channel: 'semantic',
    kind: 'pgvector-ann',
    stats,
    prepare,
    pendingHits(): ScoredHit[] { return [...pending] },
    search(input: RetrieverInput): ScoredHit[] {
      // 未 prepare / 查询失败 → 返回空列表，不抛穿内核（错误留在 stats 可观测）。
      if (pending.length === 0) return []
      const allowed = new Set(input.records.map((r) => r.event_id))
      return pending
        .filter((h) => allowed.has(h.fact_id))
        .sort((a, b) => b.score - a.score)
        .slice(0, input.k)
    },
  }
}
