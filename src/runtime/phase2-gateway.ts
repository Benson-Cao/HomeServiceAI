import { bindings } from '../profiles/bindings.js'
import type { SeamId } from '../../seams/vocabulary.js'
import type { Profile } from '../profiles/types.js'
import type {
  EmbedderProvider, RetrieverProvider, StorageProvider, VectorProvider,
  RetainInput, RetainResult, RecallInput, RecallResult,
} from '../pipeline/types.js'
import type { Assembled } from './assemble.js'
import type { HttpEmbeddingEncoderHandle } from '../providers/embedding-http.js'
import type { PgAnnRetrieverHandle } from '../providers/pg-ann.js'

/**
 * 阶段 2 装配与外环编排（沿用 llm-gateway / l0Profile 的「运行时生成一份装配」模式）。
 *
 * 不新增 profile 文件、不改 bindings 的 DEFAULTS、不改场景插件：
 * 默认 A/B 两份 profile 完全不挂真 Embedding / SQL ANN —— 只有**显式装配**时才生效。
 * 契约字段、`CONTRACT_VERSION`、架构图、registry 全部不动（A 档）。
 */

type Factory = () => unknown

export function annProfile(components: {
  embedder: EmbedderProvider
  retriever: RetrieverProvider
  storage?: StorageProvider
  vector?: VectorProvider
}): Profile {
  const overrides: Partial<Record<SeamId, Factory>> = {
    'embedder': () => components.embedder,
    'retriever.semantic': () => components.retriever,
  }
  if (components.storage) {
    const s = components.storage
    overrides.storage = () => s
  }
  if (components.vector) {
    const v = components.vector
    overrides.vector = () => v
  }
  return { name: 'profile-ann', providers: bindings(overrides) }
}

/** retain 前预取真向量；失败时 realEmbedder 会降级，不抛穿内核。 */
export async function retainWithEmbedding(
  app: Assembled,
  encoder: HttpEmbeddingEncoderHandle,
  input: RetainInput,
): Promise<RetainResult> {
  if (!app.service) throw new Error('场景插件未就绪')
  await encoder.prepare(input.content)
  return app.service.retain(input)
}

/** recall 前预取 SQL ANN 结果；场景插件随后同步消费，源码一行未改。 */
export async function recallWithAnn(
  app: Assembled,
  embedder: EmbedderProvider,
  ann: PgAnnRetrieverHandle,
  input: RecallInput,
): Promise<RecallResult> {
  if (!app.service) throw new Error('场景插件未就绪')
  await ann.prepare(embedder.embed(input.query), input.bank_id, 10)
  return app.service.recall(input)
}
