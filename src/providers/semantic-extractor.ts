import type { ExtractorProvider } from '../pipeline/types.js'

/**
 * 阶段 3 · 真语义抽取（填既有 `extractor` seam，不改契约、不改场景插件）。
 *
 * 与 ② / 阶段 2 同构的「异步外环 → 同步槽 → 同步内核」桥接：
 *   - `prepare(text)` 真调一次 LLM，把结构化事实解析结果放进按文本索引的缓存；
 *   - 场景插件的 `retain()` 仍同步调用 `extractor.extract(text)`，从缓存取真事实；
 *   - **失败 / 未 prepare / 解析为空一律降级回分句**，绝不抛穿内核、绝不在同步路径发网络。
 *
 * `ExtractorProvider.extract(text): string[]` 是既有契约，本文件不新增 seam、不改接口。
 */

export const EXTRACT_SYSTEM_PROMPT =
  '你是记忆事实抽取器。只输出一个 JSON 字符串数组，每个元素是一条独立、可验证的断言；不要解释、不要编号、不要包裹多余文字。'

export interface FactParseOptions {
  maxFacts?: number
  maxChars?: number
}

/** 从模型原始输出里稳健地解析事实列表：优先 JSON 数组，其次编号/项目符号行。 */
export function parseFactList(raw: string, options: FactParseOptions = {}): string[] {
  const maxFacts = Math.max(1, options.maxFacts ?? 8)
  const maxChars = Math.max(16, options.maxChars ?? 200)
  if (typeof raw !== 'string' || raw.trim() === '') return []

  let text = raw.trim()
  const fenced = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i)
  if (fenced && fenced[1] !== undefined) text = fenced[1].trim()

  let items: string[] = []
  let parsedAsArray = false
  // 模型偶尔会在 JSON 前后加一句解释；内嵌数组用正则先捞出来。
  const arrayLike = text.match(/\[[\s\S]*\]/)
  if (arrayLike) {
    try {
      const parsed: unknown = JSON.parse(arrayLike[0])
      if (Array.isArray(parsed)) {
        items = parsed.filter((x): x is string => typeof x === 'string')
        // 解析成功的空数组是「模型明确说没有事实」，不能再按行兜底把 "[]" 当成事实。
        parsedAsArray = true
      }
    } catch {
      // 落到按行解析
    }
  }
  if (!parsedAsArray && items.length === 0) {
    items = text.split(/\r?\n/).map((line) => line
      .replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '')
      .replace(/^["'`]/, '')
      .replace(/["'`],?\s*$/, '')
      .trim())
  }

  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const s = item.replace(/\s+/g, ' ').trim()
    if (s === '' || seen.has(s)) continue
    // 明显的引导语（模型没遵守「只输出 JSON」时）不应当成事实。
    if (/^(?:好的|以下是|以下是提取|Here (?:are|is)|Sure)[^：:]*[：:]\s*$/i.test(s)) continue
    seen.add(s)
    out.push(s.length > maxChars ? `${s.slice(0, maxChars)}…` : s)
    if (out.length >= maxFacts) break
  }
  return out
}

export function buildExtractPrompt(text: string, systemPrompt: string = EXTRACT_SYSTEM_PROMPT): string {
  return `${systemPrompt}\n\n待抽取文本：\n${text}`
}

export interface FactExtractionReply {
  ok: boolean
  facts: string[]
  error: string | null
  latencyMs: number
}

export interface ExtractorStats {
  requests: number
  succeeded: number
  failed: number
  fallbacks: number
  extractedFacts: number
  lastError: string | null
}

export interface SemanticExtractorOptions {
  /** 异步真通道；默认由调用方用 `PreparedLlmProvider.completeAsync()` 包装。 */
  complete: (prompt: string) => Promise<string>
  /** 同步降级实现；默认分句。可注入以便测试。 */
  fallback?: ExtractorProvider
  maxFacts?: number
  maxChars?: number
  systemPrompt?: string
  now?: () => number
}

export interface PreparedExtractorProvider extends ExtractorProvider {
  prepare(text: string): Promise<FactExtractionReply>
  readonly stats: ExtractorStats
  cacheSize(): number
  fallbackCount(): number
  promptFor(text: string): string
}

export function llmSemanticExtractor(options: SemanticExtractorOptions): PreparedExtractorProvider {
  const {
    complete,
    fallback = { kind: 'sentence', extract: (t) => t.split(/[。；\n]/).map((s) => s.trim()).filter(Boolean) },
    maxFacts = 8,
    maxChars = 200,
    systemPrompt = EXTRACT_SYSTEM_PROMPT,
    now = () => Date.now(),
  } = options

  const stats: ExtractorStats = {
    requests: 0, succeeded: 0, failed: 0, fallbacks: 0,
    extractedFacts: 0, lastError: null,
  }
  const cache = new Map<string, string[]>()

  const provider: PreparedExtractorProvider = {
    kind: 'llm-semantic',
    stats,
    promptFor(text: string): string { return buildExtractPrompt(text, systemPrompt) },

    /** 真调一次；**不抛错**，失败只落在 stats.lastError，由外环继续 retain。 */
    async prepare(text: string): Promise<FactExtractionReply> {
      const started = now()
      stats.requests++
      try {
        const raw = await complete(buildExtractPrompt(text, systemPrompt))
        const facts = parseFactList(raw, { maxFacts, maxChars })
        if (facts.length === 0) throw new Error('empty-fact-list')
        cache.set(text, facts)
        stats.succeeded++
        stats.extractedFacts += facts.length
        stats.lastError = null
        return { ok: true, facts: [...facts], error: null, latencyMs: Math.max(0, now() - started) }
      } catch (err) {
        const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        stats.failed++
        stats.lastError = msg
        return { ok: false, facts: [], error: msg, latencyMs: Math.max(0, now() - started) }
      }
    },

    /** 同步契约：绝不发网络、绝不抛错；没有真结果时降级回分句。 */
    extract(text: string): string[] {
      const hit = cache.get(text)
      if (hit !== undefined) return [...hit]
      stats.fallbacks++
      try {
        return fallback.extract(text)
      } catch {
        return []
      }
    },

    cacheSize(): number { return cache.size },
    fallbackCount(): number { return stats.fallbacks },
  }
  return provider
}
