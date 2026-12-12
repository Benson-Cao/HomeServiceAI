/**
 * 阶段 3 · 真语义归纳（心智模型预计算）。
 *
 * 场景插件的 `precomputeInternal()` 仍按既有契约产出「分句拼接 + 240 字截断」的
 * baseline；本模块提供**外环**替身：由 `phase3-gateway.ts` 在 `service.precompute()`
 * 之后，对本次新生成的记录逐条真归纳并覆写 `mental_model`。
 *
 * 不改 `src/scenes/`、不改 `MemoryRecord` 契约、`mental_model` 仍是可选字符串字段。
 * 失败一律保留 baseline，绝不抛穿内核；错误留在 stats 可观测。
 */

export const SUMMARIZE_SYSTEM_PROMPT =
  '你是记忆归纳器。把下面的事实压缩成一句可复用的陈述，保留主体、时间或条件；只输出这一句，不要解释、不要列表。'

export interface SummarizeInput {
  content: string
  facts?: string[] | null
}

export interface SummarizeReply {
  ok: boolean
  text: string
  error: string | null
  latencyMs: number
}

export interface SummarizerStats {
  requests: number
  succeeded: number
  failed: number
  totalChars: number
  lastError: string | null
}

export interface SemanticSummarizer {
  readonly kind: string
  readonly stats: SummarizerStats
  summarize(input: SummarizeInput): Promise<SummarizeReply>
}

export interface SemanticSummarizerOptions {
  complete: (prompt: string) => Promise<string>
  maxChars?: number
  systemPrompt?: string
  now?: () => number
}

/** 清洗模型输出：剥 code fence / 引号 / 多余空白，并按上限截断（与 baseline 同尺度）。 */
export function cleanSummary(raw: string, maxChars = 240): string {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  let text = raw.trim()
  const fenced = text.match(/^```(?:text)?\s*\n?([\s\S]*?)\n?```$/i)
  if (fenced && fenced[1] !== undefined) text = fenced[1].trim()
  text = text
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const limit = Math.max(16, maxChars)
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export function buildSummarizePrompt(input: SummarizeInput, systemPrompt: string = SUMMARIZE_SYSTEM_PROMPT): string {
  const parts = input.facts?.length ? input.facts : [input.content]
  return `${systemPrompt}\n\n事实：\n${parts.join('\n')}`
}

export function llmSemanticSummarizer(options: SemanticSummarizerOptions): SemanticSummarizer {
  const {
    complete,
    maxChars = 240,
    systemPrompt = SUMMARIZE_SYSTEM_PROMPT,
    now = () => Date.now(),
  } = options

  const stats: SummarizerStats = {
    requests: 0, succeeded: 0, failed: 0, totalChars: 0, lastError: null,
  }

  return {
    kind: 'llm-summarizer',
    stats,
    async summarize(input: SummarizeInput): Promise<SummarizeReply> {
      const started = now()
      stats.requests++
      try {
        const raw = await complete(buildSummarizePrompt(input, systemPrompt))
        const text = cleanSummary(raw, maxChars)
        if (text === '') throw new Error('empty-summary')
        stats.succeeded++
        stats.totalChars += text.length
        stats.lastError = null
        return { ok: true, text, error: null, latencyMs: Math.max(0, now() - started) }
      } catch (err) {
        const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        stats.failed++
        stats.lastError = msg
        return { ok: false, text: '', error: msg, latencyMs: Math.max(0, now() - started) }
      }
    },
  }
}
