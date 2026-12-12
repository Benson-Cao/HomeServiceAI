import { bindings } from '../profiles/bindings.js'
import type { SeamId } from '../../seams/vocabulary.js'
import type { Profile } from '../profiles/types.js'
import type {
  ExtractorProvider, LlmProvider, StorageProvider,
  RetainInput, RetainResult, MemoryRecord,
} from '../pipeline/types.js'
import type { Assembled } from './assemble.js'
import type { PreparedExtractorProvider } from '../providers/semantic-extractor.js'
import type { SemanticSummarizer, SummarizerStats } from '../providers/semantic-summarizer.js'

/**
 * 阶段 3 装配与外环编排（沿用 llm-gateway / phase2-gateway 的「运行时生成一份装配」模式）。
 *
 * 不新增 profile 文件、不改 bindings 的 DEFAULTS、不改场景插件、不改 A/B：
 * 默认装配仍用分句抽取与截断归纳，只有**显式装配**才挂真语义实现。
 * 契约字段、CONTRACT_VERSION、架构图、registry 全部不动（A 档）。
 */

/** 只覆盖 `extractor` seam；`llm` 可选，便于与 ② 的真模型共用一次装配。 */
export function semanticProfile(components: {
  extractor: ExtractorProvider
  llm?: LlmProvider
}): Profile {
  const overrides: Partial<Record<SeamId, () => unknown>> = {
    'extractor': () => components.extractor,
  }
  if (components.llm) {
    const llm = components.llm
    overrides['llm'] = () => llm
  }
  return { name: 'profile-semantic', providers: bindings(overrides) }
}

/** retain 前预取真事实；`prepare()` 失败不抛，场景插件会走 extractor 的分句降级。 */
export async function retainWithSemanticFacts(
  app: Assembled,
  extractor: PreparedExtractorProvider,
  input: RetainInput,
): Promise<RetainResult> {
  if (!app.service) throw new Error('场景插件未就绪')
  await extractor.prepare(input.content)
  return app.service.retain(input)
}

export interface PrecomputeResult {
  /** 场景插件本次生成的 baseline 条数（保持既有 `/precompute` 响应字段兼容）。 */
  precomputed: number
  /** 被真归纳覆写的条数。 */
  refined: number
  /** 真归纳失败、保留 baseline 的条数。 */
  fallback: number
  stats: SummarizerStats
}

/** 只需 `all()`，避免与具体存储实现类型耦合（内存 Map / pgvector 镜像都适用）。 */
export type ReadableRecords = Pick<StorageProvider, 'all'>

/**
 * 真归纳外环：
 *   1. 先调 `service.precompute()` —— 场景插件按既有逻辑产出 baseline，不改一行；
 *   2. 再对 `visible && mental_model` 且未被真归纳过的记录逐条调 LLM；
 *   3. 成功覆写 `mental_model`，失败保留 baseline（隔离 ≠ 删除，旧证据链完整）。
 *
 * `seen` 用 WeakSet 按记录对象去重，daemon 持长期 handle 避免重复烧钱。
 */
export async function precomputeWithModel(
  app: Assembled,
  summarizer: SemanticSummarizer,
  storage: ReadableRecords,
  seen: WeakSet<MemoryRecord> = new WeakSet<MemoryRecord>(),
): Promise<PrecomputeResult> {
  if (!app.service) throw new Error('场景插件未就绪')
  const precomputed = app.service.precompute()
  let refined = 0
  let fallback = 0
  for (const record of storage.all()) {
    if (record.state !== 'visible' || !record.mental_model || seen.has(record)) continue
    const out = await summarizer.summarize({ content: record.content, facts: record.facts })
    if (out.ok && out.text) {
      record.mental_model = out.text
      refined++
    } else {
      fallback++
    }
    seen.add(record)
  }
  return { precomputed, refined, fallback, stats: { ...summarizer.stats } }
}

export interface SemanticPrecomputeHandle {
  run(app: Assembled): Promise<PrecomputeResult>
  readonly stats: SummarizerStats
}

/** 常驻服务用：持有长期 seen，跨请求不重复归纳同一条记录。 */
export function createSemanticPrecompute(
  summarizer: SemanticSummarizer,
  storage: ReadableRecords,
): SemanticPrecomputeHandle {
  const seen = new WeakSet<MemoryRecord>()
  return {
    run: (app) => precomputeWithModel(app, summarizer, storage, seen),
    stats: summarizer.stats,
  }
}
