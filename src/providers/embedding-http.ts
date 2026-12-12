import type { FetchLike, LlmHttpResponse } from './openai-compatible.js'
import type { EmbeddingEncoder } from './embedder.js'

/**
 * 真 Embedding 的 HTTP 外环（填既有 `embedder` seam，A 档）。
 *
 * 同步 seam 阻抗与 ② 完全一致：`EmbedderProvider.embed()` 是同步的，HTTP 是异步的。
 * 采用同一套桥接：
 *   1. `prepare(text)` 真发一次网络，把向量放进同步槽（按文本缓存）；
 *   2. `encodeSync(text)` 从槽取，交给 `realEmbedder` 同步消费；
 *   3. 场景插件 `retain` / `recall` 一行未改。
 *
 * 端点由部署注入（本地 Ollama / vLLM / LM Studio / 任意 OpenAI 兼容 embeddings 端点），
 * **刻意不写死云厂商 embedding 端点** —— 各家支持情况不同，不凭记忆编造。
 * 失败不抛穿内核：错误留在 `stats.lastError`，`encodeSync` 返回空数组触发确定性降级。
 */

export interface EmbeddingHttpStats {
  requests: number
  succeeded: number
  failed: number
  retried429: number
  timeouts: number
  lastError: string | null
}

export interface HttpEmbeddingEncoderHandle {
  /** 真发一次网络；返回是否成功。调用方在同步内核调用前 await。 */
  prepare(text: string): Promise<boolean>
  /** 同步槽读取；未命中返回空数组，由 realEmbedder 降级。 */
  encodeSync: EmbeddingEncoder
  readonly stats: EmbeddingHttpStats
  /** 已预取的向量条数，供可观测。 */
  cached(): number
}

export interface HttpEmbeddingOptions {
  endpoint: string
  model: string
  dim: number
  apiKey?: string
  timeoutMs?: number
  maxRetries?: number
  fetch?: FetchLike
}

async function defaultFetch(url: string, init: {
  method: string; headers: Record<string, string>; body: string; signal: AbortSignal
}): Promise<LlmHttpResponse> {
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
  })
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    headers: { get: (n) => res.headers.get(n) },
    json: () => res.json(),
    text: () => res.text(),
  }
}

export function createHttpEmbeddingEncoder(options: HttpEmbeddingOptions): HttpEmbeddingEncoderHandle {
  const {
    endpoint, model, dim, apiKey,
    timeoutMs = 20_000, maxRetries = 1,
    fetch: injectedFetch = defaultFetch,
  } = options
  const cache = new Map<string, number[]>()
  const stats: EmbeddingHttpStats = {
    requests: 0, succeeded: 0, failed: 0, retried429: 0, timeouts: 0, lastError: null,
  }

  function noteFailure(err: unknown): void {
    stats.failed++
    const msg = err instanceof Error ? err.message : String(err)
    if (/abort/i.test(msg)) stats.timeouts++
    stats.lastError = msg
  }

  async function prepare(text: string): Promise<boolean> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const body = JSON.stringify({ model, input: [text] })

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      stats.requests++
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const res = await injectedFetch(endpoint, {
          method: 'POST', headers, body, signal: controller.signal,
        })
        if (res.status === 429 && attempt < maxRetries) {
          stats.retried429++
          const retryAfter = Number(res.headers.get('Retry-After'))
          if (Number.isFinite(retryAfter) && retryAfter > 0) {
            await new Promise((r) => setTimeout(r, Math.min(retryAfter * 1000, 2000)))
          }
          continue
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const payload = await res.json() as {
          data?: Array<{ embedding?: number[] }>
          embedding?: number[]
        }
        const v = payload?.data?.[0]?.embedding ?? payload?.embedding
        if (!Array.isArray(v) || v.length !== dim || !v.every(Number.isFinite)) {
          throw new Error(`响应向量非法（期望 ${dim} 维有限数）`)
        }
        cache.set(text, v)
        stats.succeeded++
        stats.lastError = null
        return true
      } catch (err) {
        noteFailure(err)
        return false
      } finally {
        clearTimeout(timer)
      }
    }
    return false
  }

  return {
    prepare,
    encodeSync(text: string): number[] { return cache.get(text) ?? [] },
    stats,
    cached(): number { return cache.size },
  }
}
