#!/usr/bin/env node
/**
 * 阶段 3 真语义链路自检（独立脚本，不进 verify、不进 CI）。
 *
 *   npm run smoke:phase3 -- --mock         # 离线：fake complete 跑通全链路
 *   DEEPSEEK_API_KEY=sk-xxx npm run smoke:phase3
 *   npm run smoke:phase3 -- --local        # 本地 OpenAI 兼容网关，无需云密钥
 *
 * 验证两件事：
 *   1. `retain` 的 `facts` 来自真模型抽取，而不是按句号分句；
 *   2. `precompute` 的 `mental_model` 是真归纳，而不是 240 字截断拼接。
 *
 * 密钥只从环境变量读，不打印、不落盘、不写日志。真调只有显式运行才发生。
 */
import assert from 'node:assert/strict'
import { loadDotEnv } from './pg-connect.mjs'
import {
  deepseekLlm, localGatewayLlm,
} from '../build/src/providers/openai-compatible.js'
import {
  EXTRACT_SYSTEM_PROMPT, llmSemanticExtractor,
} from '../build/src/providers/semantic-extractor.js'
import { llmSemanticSummarizer } from '../build/src/providers/semantic-summarizer.js'
import {
  semanticProfile, retainWithSemanticFacts, precomputeWithModel,
} from '../build/src/runtime/phase3-gateway.js'
import { assemble } from '../build/src/runtime/assemble.js'

const mock = process.argv.includes('--mock')
const useLocal = process.argv.includes('--local')
loadDotEnv()

// 用 || 而非 ??：.env 里 `KEY=` 解析成空串，空串不是有效的显式值。
const key = process.env.DEEPSEEK_API_KEY ?? ''
const model = process.env.DEEPSEEK_MODEL || undefined
const baseUrl = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com'
const timeoutMs = Number(process.env.DEEPSEEK_TIMEOUT_MS || 20_000) || 20_000
const localEndpoint = process.env.LLM_LOCAL_ENDPOINT || undefined
const localModel = process.env.LLM_LOCAL_MODEL || undefined

const TEXT = '客厅灯晚上七点自动开。这是家庭自动化规则。孩子每天 20:30 睡觉。'
const MOCK_FACTS = '["客厅灯在晚上七点自动开启","孩子每天 20:30 睡觉"]'
const MOCK_SUMMARY = '家庭自动化在 19:00 开客厅灯，孩子 20:30 睡觉。'

function mockComplete() {
  return async (prompt) => {
    if (prompt.includes(EXTRACT_SYSTEM_PROMPT)) return MOCK_FACTS
    return MOCK_SUMMARY
  }
}

if (!mock && !useLocal && !key) {
  console.error('[smoke:phase3] SKIP · 未设置 DEEPSEEK_API_KEY。')
  console.error('  离线自检：npm run smoke:phase3 -- --mock')
  console.error('  云 API：DEEPSEEK_API_KEY=sk-xxx npm run smoke:phase3')
  console.error('  本地网关：npm run smoke:phase3 -- --local')
  process.exit(2)
}

const settle = () => new Promise((r) => setImmediate(r))

try {
  const llm = mock
    ? null
    : useLocal
      ? localGatewayLlm({ endpoint: localEndpoint, model: localModel, timeoutMs })
      : deepseekLlm({ apiKey: key, model, endpoint: `${baseUrl.replace(/\/$/, '')}/chat/completions`, timeoutMs })

  // 两个组件共用一次 completeAsync；prompt 不同，cache 按 prompt 区分，互不污染。
  const complete = mock
    ? mockComplete()
    : async (prompt) => (await llm.completeAsync(prompt)).text

  const extractor = llmSemanticExtractor({ complete })
  const summarizer = llmSemanticSummarizer({ complete })
  const app = assemble(semanticProfile({ extractor }))
  const storage = app.kernel.resolve('storage')

  const input = { principal: 'parent', bank_id: 'home', content: TEXT }
  const retained = await retainWithSemanticFacts(app, extractor, input)
  assert.equal(retained.accepted, true)
  await settle()
  app.service.drain()
  const record = storage.get(retained.event_id)
  const sentenceSplit = TEXT.split(/[。；\n]/).map((s) => s.trim()).filter(Boolean)
  assert.ok(record.facts?.length, 'facts 不应为空')
  assert.notDeepEqual(record.facts, sentenceSplit, 'facts 必须来自真抽取，不是分句')

  console.log(JSON.stringify({
    step: 'extract',
    ok: true,
    mode: mock ? 'mock' : (useLocal ? 'local' : 'api'),
    facts: record.facts,
    sentence_split_would_be: sentenceSplit,
    stats: { ...extractor.stats },
  }, null, 2))

  const baseline = (record.facts ?? [TEXT]).join('；').slice(0, 240)
  const out = await precomputeWithModel(app, summarizer, storage)
  const refined = storage.get(retained.event_id).mental_model
  assert.equal(out.refined, 1)
  assert.equal(out.fallback, 0)
  assert.notEqual(refined, baseline, 'mental_model 必须是真归纳，不是截断拼接')
  assert.equal(refined.length <= 241, true)

  console.log(JSON.stringify({
    step: 'summarize',
    ok: true,
    mental_model: refined,
    baseline_would_be: baseline,
    precomputed: out.precomputed,
    refined: out.refined,
    fallback: out.fallback,
    stats: out.stats,
  }, null, 2))

  console.log(`\n[smoke:phase3] ${mock ? 'MOCK' : 'LIVE'} PASS · 真抽取 + 真归纳链路跑通。`)
} catch (err) {
  console.error('[smoke:phase3] FAIL ·', err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}
