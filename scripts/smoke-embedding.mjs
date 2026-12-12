#!/usr/bin/env node
/**
 * 阶段 2 端到端 smoke —— 独立脚本，不进 test / verify / CI。
 *
 *   npm run smoke:embedding -- --mock    离线：mock PG + 确定性投影，跑通 retain → flush → ANN recall
 *   npm run smoke:embedding              真跑：需 MH_PG_DSN + MH_EMBEDDING_ENDPOINT/MODEL（无则 SKIP exit 2）
 *
 * 真跑前必须先 `npm run migrate:embedding`（它会强制校验备份）。
 * 密钥只从本地 .env / 环境变量读，绝不进日志、绝不打印。
 */
import { createMockPgClient } from './mock-pg.mjs'
import { loadDotEnv, resolveDsn, connectPg } from './pg-connect.mjs'
import { assemble } from '../build/src/runtime/assemble.js'
import { createL0Stack } from '../build/src/runtime/l0-stack.js'
import { annProfile, recallWithAnn, retainWithEmbedding } from '../build/src/runtime/phase2-gateway.js'
import { realEmbedder, localProjectionEncoder } from '../build/src/providers/embedder.js'
import { createHttpEmbeddingEncoder } from '../build/src/providers/embedding-http.js'
import { pgAnnRetriever } from '../build/src/providers/pg-ann.js'
import { MIGRATION_TARGET_DIM } from '../build/src/providers/pgvector.js'

const MOCK = process.argv.includes('--mock')
loadDotEnv()
const dim = Number(process.env.MH_EMBEDDING_DIM || MIGRATION_TARGET_DIM)
const QUANT = process.env.MH_EMBEDDING_QUANT || 'q2'

if (!Number.isInteger(dim) || dim < 1 || dim > 16000) {
  console.error(`[smoke:embedding] FAIL · 非法 MH_EMBEDDING_DIM=${dim}`)
  process.exit(1)
}

const required = ['MH_PG_DSN', 'MH_EMBEDDING_ENDPOINT', 'MH_EMBEDDING_MODEL']
if (!MOCK && required.some((k) => !process.env[k])) {
  console.log(`[smoke:embedding] SKIP · 真跑需 ${required.join(' / ')}（放本地 .env）。离线自检加 --mock。`)
  process.exit(2)
}

let client, httpEncoder = null, closeClient = async () => {}
try {
  if (MOCK) {
    const built = createMockPgClient()
    client = built.client
    console.log(`[smoke:embedding] MOCK · dim=${dim} · 离线投影 + mock PG`)
  } else {
    client = await connectPg(resolveDsn())
    closeClient = async () => client.end()
    httpEncoder = createHttpEmbeddingEncoder({
      endpoint: process.env.MH_EMBEDDING_ENDPOINT,
      model: process.env.MH_EMBEDDING_MODEL,
      dim,
      apiKey: process.env.MH_EMBEDDING_API_KEY || process.env.DEEPSEEK_API_KEY || '',
    })
    console.log(`[smoke:embedding] REAL · dim=${dim} · ${process.env.MH_EMBEDDING_MODEL}`)
  }

  const stack = await createL0Stack(client, { dim, quantizationVersion: QUANT })
  const embedder = realEmbedder({
    dim,
    modelId: MOCK ? 'offline-local-projection' : process.env.MH_EMBEDDING_MODEL,
    quantizationVersion: QUANT,
    encode: MOCK ? localProjectionEncoder(dim) : httpEncoder.encodeSync,
  })
  const ann = pgAnnRetriever({ client, dim, quantizationVersion: QUANT })
  const app = assemble(annProfile({
    embedder, retriever: ann, storage: stack.storage, vector: stack.vector,
  }))
  if (!app.service) throw new Error('场景插件未就绪')

  const inputs = [
    { principal: 'parent', bank_id: 'home', content: '客厅灯晚上七点自动开' },
    { principal: 'parent', bank_id: 'home', content: '孩子周三下午有钢琴课' },
  ]
  for (const input of inputs) {
    if (httpEncoder) await retainWithEmbedding(app, httpEncoder, input)
    else app.service.retain(input)
  }
  app.service.drain()
  await stack.flush()
  console.log(`  1/3 retain+drain+flush → vector.size=${stack.vector.size()} · quarantined=${stack.vector.quarantined().length}`)

  const res = await recallWithAnn(app, embedder, ann, {
    principal: 'parent', bank_id: 'home', query: '客厅灯', token_budget: 512,
  })
  console.log(`  2/3 ANN recall     → items=${res.items.length} · semantic_hits=${res.channel_hits.semantic ?? 0} · quarantined=${res.quarantined.length}`)
  console.log(`  3/3 ANN 统计       → queries=${ann.stats.queries} · succeeded=${ann.stats.succeeded} · failed=${ann.stats.failed} · lastError=${ann.stats.lastError}`)

  if (res.items.length === 0 || ann.stats.failed > 0) {
    throw new Error('ANN 链路未召回或查询失败')
  }
  if (httpEncoder) console.log(`  HTTP encoder       → requests=${httpEncoder.stats.requests} · succeeded=${httpEncoder.stats.succeeded} · lastError=${httpEncoder.stats.lastError}`)
  console.log('[smoke:embedding] PASS · 真维度向量落库 + SQL ANN 召回闭环成立（场景插件零改动）。')
  // 刻意不调 app.dispose()：那是插件卸载语义，会把记录标成归档待审。
} catch (err) {
  console.error(`[smoke:embedding] FAIL · ${err.message}`)
  process.exitCode = 1
} finally {
  await closeClient()
}
