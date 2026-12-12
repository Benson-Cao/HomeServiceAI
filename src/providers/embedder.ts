import { createHash } from 'node:crypto'
import type { EmbedderProvider } from '../pipeline/types.js'

/** 确定性 hash 向量：零依赖、可复现；dim 与量化版本可配，用于静默降质验收。 */
export function hashEmbedder(options: { dim?: number; quantizationVersion?: string; modelId?: string } = {}): EmbedderProvider {
  const dim = options.dim ?? 16
  const quantizationVersion = options.quantizationVersion ?? 'q1'
  const modelId = options.modelId ?? 'hash-embedder'
  return {
    dim,
    quantizationVersion,
    modelId,
    embed(text: string): number[] {
      const h = createHash('sha256').update(text).digest()
      const out: number[] = []
      for (let i = 0; i < dim; i++) out.push((h[i % h.length] - 128) / 128)
      return out
    },
  }
}

/** 同步 encoder 契约：真模型由外部注入（HTTP / 本地 ONNX / 预取槽），单测用 fake。 */
export type EmbeddingEncoder = (text: string) => number[]

/**
 * 离线确定性投影：字符 3-gram 哈希 → N 维计数 → L2 归一化。
 * 明确只是「形状替身」：不做语义理解，仅供单测与 encoder 失败降级，不宣称是真 embedding。
 */
export function localProjectionEncoder(dim: number): EmbeddingEncoder {
  if (!Number.isInteger(dim) || dim < 1) throw new Error(`非法 embedding 维度：${dim}`)
  return (text: string): number[] => {
    const out = new Array<number>(dim).fill(0)
    const s = text.toLowerCase()
    const grams: string[] = []
    for (let i = 0; i + 3 <= s.length; i++) grams.push(s.slice(i, i + 3))
    if (grams.length === 0) grams.push(s || ' ')
    for (const g of grams) {
      let h = 2166136261
      for (let i = 0; i < g.length; i++) { h ^= g.charCodeAt(i); h = Math.imul(h, 16777619) }
      out[(h >>> 0) % dim] += 1
    }
    const norm = Math.sqrt(out.reduce((n, x) => n + x * x, 0)) || 1
    return out.map((x) => x / norm)
  }
}

export interface RealEmbedderStats {
  requests: number
  fallbacks: number
  lastError: string | null
}

export interface RealEmbedderHandle extends EmbedderProvider {
  readonly stats: RealEmbedderStats
}

/**
 * 真 Embedding provider（填既有 `embedder` seam，A 档，不写进 seams/）。
 *
 * `dim` / `modelId` / `quantizationVersion` 全部由装配注入，进 `provenance`：
 * 换模型后旧记忆因 `embedding_dim` / `quantization_version` 不符被拒检（验收 ⓘ）。
 * encoder 返回非法向量时降级到确定性投影并记 `stats`，**绝不抛穿内核**。
 */
export function realEmbedder(options: {
  dim: number
  modelId: string
  quantizationVersion?: string
  encode?: EmbeddingEncoder
}): RealEmbedderHandle {
  const { dim, modelId } = options
  if (!Number.isInteger(dim) || dim < 1 || dim > 16000) throw new Error(`非法 embedding 维度：${dim}`)
  if (!modelId) throw new Error('modelId 必填（写入 provenance）')
  const quantizationVersion = options.quantizationVersion ?? 'q2'
  const encode = options.encode ?? localProjectionEncoder(dim)
  const fallback = localProjectionEncoder(dim)
  const stats: RealEmbedderStats = { requests: 0, fallbacks: 0, lastError: null }
  return {
    dim,
    quantizationVersion,
    modelId,
    stats,
    embed(text: string): number[] {
      stats.requests++
      let v: number[]
      try {
        v = encode(text)
      } catch (err) {
        stats.fallbacks++
        stats.lastError = `encoder 抛错：${err instanceof Error ? err.message : String(err)}`
        return fallback(text)
      }
      if (!Array.isArray(v) || v.length !== dim || !v.every(Number.isFinite)) {
        stats.fallbacks++
        stats.lastError = `encoder 返回非法向量（期望 ${dim} 维有限数）`
        return fallback(text)
      }
      stats.lastError = null
      return v
    },
  }
}
