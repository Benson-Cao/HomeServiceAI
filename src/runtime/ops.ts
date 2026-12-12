/**
 * 阶段 8 · 运维三件套（可注入，零外部依赖，不改契约、不改场景插件）。
 *
 * - `createRateLimiter`：固定窗口，按 `principal|path` 分桶；超限返回 429 + Retry-After
 * - `createCostBudget`：聚合真模型 token 用量，超预算时**停止发网络**（降级而非报错）
 * - `createMetrics`：请求计数 / 错误率 / 延迟 P50·P95·P99，导出 Prometheus 文本
 *
 * 全部由 daemon 可选注入：不传时行为与 ④ 完全一致，`/metrics` 仍可查看基础指标。
 */

export interface RateLimitDecision {
  allowed: boolean
  remaining: number
  retryAfterMs: number
}

export interface RateLimiter {
  check(key: string): RateLimitDecision
  readonly stats: { allowed: number; blocked: number; buckets: number }
  reset(): void
}

export function createRateLimiter(options: {
  windowMs?: number
  maxPerWindow?: number
  now?: () => number
} = {}): RateLimiter {
  const windowMs = Math.max(1, options.windowMs ?? 60_000)
  const limit = Math.max(1, options.maxPerWindow ?? 120)
  const now = options.now ?? (() => Date.now())
  const buckets = new Map<string, { start: number; count: number }>()
  const stats = { allowed: 0, blocked: 0, buckets: 0 }

  return {
    stats,
    reset(): void { buckets.clear(); stats.allowed = 0; stats.blocked = 0; stats.buckets = 0 },
    check(key: string): RateLimitDecision {
      const t = now()
      let b = buckets.get(key)
      if (!b || t - b.start >= windowMs) {
        b = { start: t, count: 0 }
        buckets.set(key, b)
      }
      stats.buckets = buckets.size
      if (b.count >= limit) {
        stats.blocked++
        return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, windowMs - (t - b.start)) }
      }
      b.count++
      stats.allowed++
      return { allowed: true, remaining: limit - b.count, retryAfterMs: 0 }
    },
  }
}

export interface CostBudget {
  charge(tokens: number): void
  exceeded(): boolean
  remaining(): number
  readonly stats: { totalTokens: number; charges: number; exceededCount: number }
  reset(): void
}

export function createCostBudget(options: {
  maxTokensPerWindow?: number
  windowMs?: number
  now?: () => number
} = {}): CostBudget {
  const max = Math.max(1, options.maxTokensPerWindow ?? 200_000)
  const windowMs = Math.max(1, options.windowMs ?? 3_600_000)
  const now = options.now ?? (() => Date.now())
  let windowStart = now()
  let used = 0
  const stats = { totalTokens: 0, charges: 0, exceededCount: 0 }

  function roll(): void {
    const t = now()
    if (t - windowStart >= windowMs) { windowStart = t; used = 0 }
  }
  return {
    stats,
    reset(): void { windowStart = now(); used = 0; stats.totalTokens = 0; stats.charges = 0; stats.exceededCount = 0 },
    charge(tokens: number): void {
      roll()
      const n = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0
      used += n
      stats.totalTokens += n
      stats.charges++
      if (used > max) stats.exceededCount++
    },
    exceeded(): boolean { roll(); return used > max },
    remaining(): number { roll(); return Math.max(0, max - used) },
  }
}

export interface MetricSample {
  requests: number
  errors: number
  errorRate: number
  byStatus: Record<string, number>
  byPath: Record<string, number>
  latency: { count: number; p50: number; p95: number; p99: number; max: number }
  rateLimited: number
  budgetTokens: number
  budgetExceeded: boolean
}

export interface Metrics {
  observe(input: { path: string; status: number; durationMs: number; tokens?: number }): void
  snapshot(): MetricSample
  toPrometheus(): string
  reset(): void
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

export function createMetrics(options: { rateLimited?: () => number; budget?: CostBudget } = {}): Metrics {
  const durations: number[] = []
  let requests = 0, errors = 0
  const byStatus: Record<string, number> = {}
  const byPath: Record<string, number> = {}

  return {
    observe({ path, status, durationMs }): void {
      requests++
      if (status >= 400) errors++
      byStatus[String(status)] = (byStatus[String(status)] ?? 0) + 1
      byPath[path] = (byPath[path] ?? 0) + 1
      durations.push(Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0)
      // 保底不无限增长：只保留最近 10k 样本，P95 仍有意义。
      if (durations.length > 10_000) durations.splice(0, durations.length - 10_000)
    },
    snapshot(): MetricSample {
      const sorted = [...durations].sort((a, b) => a - b)
      return {
        requests, errors,
        errorRate: requests === 0 ? 0 : Number((errors / requests).toFixed(4)),
        byStatus: { ...byStatus }, byPath: { ...byPath },
        latency: {
          count: sorted.length,
          p50: percentile(sorted, 50), p95: percentile(sorted, 95),
          p99: percentile(sorted, 99), max: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
        },
        rateLimited: options.rateLimited?.() ?? 0,
        budgetTokens: options.budget?.stats.totalTokens ?? 0,
        budgetExceeded: options.budget?.exceeded() ?? false,
      }
    },
    toPrometheus(): string {
      const s = this.snapshot()
      const lines = [
        '# HELP memory_harness_requests_total Total HTTP requests',
        '# TYPE memory_harness_requests_total counter',
        `memory_harness_requests_total ${s.requests}`,
        '# HELP memory_harness_errors_total HTTP 4xx/5xx',
        '# TYPE memory_harness_errors_total counter',
        `memory_harness_errors_total ${s.errors}`,
        '# HELP memory_harness_request_duration_ms Request latency',
        '# TYPE memory_harness_request_duration_ms summary',
        `memory_harness_request_duration_ms{quantile="0.5"} ${s.latency.p50}`,
        `memory_harness_request_duration_ms{quantile="0.95"} ${s.latency.p95}`,
        `memory_harness_request_duration_ms{quantile="0.99"} ${s.latency.p99}`,
        '# HELP memory_harness_rate_limited_total Blocked by rate limiter',
        '# TYPE memory_harness_rate_limited_total counter',
        `memory_harness_rate_limited_total ${s.rateLimited}`,
        '# HELP memory_harness_llm_tokens_total Token usage charged to budget',
        '# TYPE memory_harness_llm_tokens_total counter',
        `memory_harness_llm_tokens_total ${s.budgetTokens}`,
      ]
      for (const [code, n] of Object.entries(s.byStatus)) {
        lines.push(`memory_harness_http_status{code="${code}"} ${n}`)
      }
      return `${lines.join('\n')}\n`
    },
    reset(): void { requests = 0; errors = 0; durations.length = 0; for (const k of Object.keys(byStatus)) delete byStatus[k]; for (const k of Object.keys(byPath)) delete byPath[k] },
  }
}

export interface OpsHandle {
  limiter: ReturnType<typeof createRateLimiter>
  budget: ReturnType<typeof createCostBudget>
  metrics: ReturnType<typeof createMetrics>
}

export function createOps(options: {
  windowMs?: number
  maxPerWindow?: number
  maxTokensPerWindow?: number
  now?: () => number
} = {}): OpsHandle {
  const limiter = createRateLimiter({ windowMs: options.windowMs, maxPerWindow: options.maxPerWindow, now: options.now })
  const budget = createCostBudget({ maxTokensPerWindow: options.maxTokensPerWindow, now: options.now })
  const metrics = createMetrics({ rateLimited: () => limiter.stats.blocked, budget })
  return { limiter, budget, metrics }
}
