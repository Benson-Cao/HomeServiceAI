/**
 * 阶段 3 专项：真语义抽取 + 真归纳 + 失败降级 + 场景插件零改动。
 *
 * 全部离线：fake complete / mock PG，绝不连真 DB、不发网络、不烧钱。
 * 核心断言：同步 seam 拿到的是真模型结果；失败时 fallback 生效且可观测；
 * 场景插件源码不出现任何阶段 3 实现名（A 档判据）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  parseFactList, llmSemanticExtractor, buildExtractPrompt, EXTRACT_SYSTEM_PROMPT,
} from '../build/src/providers/semantic-extractor.js'
import {
  cleanSummary, llmSemanticSummarizer, buildSummarizePrompt,
} from '../build/src/providers/semantic-summarizer.js'
import {
  semanticProfile, retainWithSemanticFacts, precomputeWithModel, createSemanticPrecompute,
} from '../build/src/runtime/phase3-gateway.js'
import { assemble } from '../build/src/runtime/assemble.js'
import { bindings } from '../build/src/profiles/bindings.js'
import { profileA } from '../build/src/profiles/profile-a.js'
import { profileB } from '../build/src/profiles/profile-b.js'
import { sentenceExtractor } from '../build/src/providers/system.js'
import { CONTRACT_VERSION } from '../build/seams/contract-version.js'
import { createDaemon } from '../build/src/runtime/daemon.js'
import { createMockPgClient } from '../scripts/mock-pg.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TEXT = '客厅灯晚上七点自动开。这是家庭自动化规则。'
const FACTS_JSON = '["客厅灯晚上七点自动开","这是家庭自动化规则"]'
const SUMMARY = '客厅灯在晚上七点由家庭自动化规则开启。'
const RETAIN = { principal: 'u1', bank_id: 'b1', content: TEXT }

const settle = () => new Promise((r) => setImmediate(r))

function fakeComplete(reply) {
  const calls = []
  const fn = async (prompt) => {
    calls.push(prompt)
    if (reply instanceof Error) throw reply
    return reply
  }
  fn.calls = calls
  return fn
}

// ── ①–⑤ 解析健壮性 ──────────────────────────────────────────

test('① parseFactList：纯 JSON 字符串数组 → 两条真事实', () => {
  assert.deepEqual(parseFactList(FACTS_JSON), ['客厅灯晚上七点自动开', '这是家庭自动化规则'])
})

test('② parseFactList：code fence + 解释性前缀 + 内嵌 JSON 仍能提取', () => {
  const raw = '好的，以下是抽取结果：\n```json\n["A 在 B 之后","C 属于 D"]\n```'
  assert.deepEqual(parseFactList(raw), ['A 在 B 之后', 'C 属于 D'])
})

test('③ parseFactList：编号 / bullet 行去前缀，引导语不成事实', () => {
  const raw = '以下是事实：\n1. 孩子每天 20:30 睡觉\n- 家里有两台 NAS\n* 工作日 9 点开会'
  assert.deepEqual(parseFactList(raw), ['孩子每天 20:30 睡觉', '家里有两台 NAS', '工作日 9 点开会'])
})

test('④ parseFactList：空串 / [] → []；纯文本行按行兜底', () => {
  assert.deepEqual(parseFactList(''), [])
  assert.deepEqual(parseFactList('   \n  '), [])
  assert.deepEqual(parseFactList('not a fact list at all', { maxFacts: 8 }), ['not a fact list at all'])
  assert.deepEqual(parseFactList('[]'), [])
})

test('⑤ parseFactList：去重 + maxFacts + maxChars 截断', () => {
  const raw = JSON.stringify(['同', '同', '乙', '丙', '丁'])
  assert.deepEqual(parseFactList(raw, { maxFacts: 2, maxChars: 200 }), ['同', '乙'])
  const long = 'x'.repeat(300)
  const one = parseFactList(JSON.stringify([long]), { maxChars: 40 })
  assert.equal(one.length, 1)
  assert.ok(one[0].length <= 41 && one[0].endsWith('…'))
})

// ── ⑥–⑩ 抽取器与降级纪律 ────────────────────────────────────

test('⑥ prepare 成功后 extract 返回真事实，不是分句', async () => {
  const complete = fakeComplete(FACTS_JSON)
  const ex = llmSemanticExtractor({ complete })
  const reply = await ex.prepare(TEXT)
  assert.equal(reply.ok, true)
  assert.equal(reply.error, null)
  assert.deepEqual(ex.extract(TEXT), ['客厅灯晚上七点自动开', '这是家庭自动化规则'])
  assert.deepEqual(sentenceExtractor().extract(TEXT), ['客厅灯晚上七点自动开', '这是家庭自动化规则'])
  // 用一句本来会被切成两段、但模型只给一条事实的文本，证明确实走了模型
  const one = llmSemanticExtractor({ complete: fakeComplete('["唯一事实"]') })
  await one.prepare(TEXT)
  assert.deepEqual(one.extract(TEXT), ['唯一事实'])
  assert.equal(one.stats.succeeded, 1)
  assert.equal(one.stats.extractedFacts, 1)
  assert.equal(one.cacheSize(), 1)
})

test('⑦ 未 prepare → 降级回分句，fallbacks 可观测', () => {
  const ex = llmSemanticExtractor({ complete: fakeComplete(FACTS_JSON) })
  assert.deepEqual(ex.extract(TEXT), sentenceExtractor().extract(TEXT))
  assert.equal(ex.stats.fallbacks, 1)
  assert.equal(ex.stats.requests, 0, '同步路径绝不发网络')
})

test('⑧ complete 抛错 → prepare 不抛、ok=false，随后降级分句', async () => {
  const ex = llmSemanticExtractor({ complete: fakeComplete(new Error('HTTP 500')) })
  const reply = await ex.prepare(TEXT)
  assert.equal(reply.ok, false)
  assert.match(reply.error, /HTTP 500/)
  assert.equal(ex.stats.failed, 1)
  assert.match(ex.stats.lastError, /HTTP 500/)
  assert.deepEqual(ex.extract(TEXT), sentenceExtractor().extract(TEXT))
})

test('⑨ 模型返回空解析结果 → ok=false + lastError，降级分句', async () => {
  const ex = llmSemanticExtractor({ complete: fakeComplete('[]') })
  const reply = await ex.prepare(TEXT)
  assert.equal(reply.ok, false)
  assert.match(reply.error, /empty-fact-list/)
  assert.equal(ex.cacheSize(), 0)
  assert.deepEqual(ex.extract(TEXT), sentenceExtractor().extract(TEXT))
})

test('⑩ 同步 extract 零网络：prepare 一次后重复取用，requests 不变', async () => {
  const complete = fakeComplete(FACTS_JSON)
  const ex = llmSemanticExtractor({ complete })
  await ex.prepare(TEXT)
  const before = complete.calls.length
  const a = ex.extract(TEXT)
  const b = ex.extract(TEXT)
  assert.deepEqual(a, b)
  assert.equal(complete.calls.length, before)
  assert.notStrictEqual(a, b, '返回副本，外部改动不污染缓存')
  a.push('injected')
  assert.equal(ex.extract(TEXT).length, 2)
  assert.equal(ex.fallbackCount(), 0)
  assert.ok(buildExtractPrompt(TEXT).includes(EXTRACT_SYSTEM_PROMPT))
})

// ── ⑪–⑫ 归纳器 ─────────────────────────────────────────────

test('⑪ cleanSummary：剥 fence / 引号 / 合并空白 / 按上限截断', () => {
  assert.equal(cleanSummary('```text\n  客厅 灯  晚上  开  \n```'), '客厅 灯 晚上 开')
  assert.equal(cleanSummary('"一句话结论"'), '一句话结论')
  assert.equal(cleanSummary(''), '')
  assert.ok(cleanSummary('y'.repeat(400), 30).endsWith('…'))
  assert.ok(buildSummarizePrompt({ content: TEXT, facts: ['甲', '乙'] }).includes('甲\n乙'))
})

test('⑫ summarizer 成功计 stats；失败不抛、ok=false', async () => {
  const ok = llmSemanticSummarizer({ complete: fakeComplete(SUMMARY) })
  const a = await ok.summarize({ content: TEXT, facts: ['甲'] })
  assert.equal(a.ok, true)
  assert.equal(a.text, SUMMARY)
  assert.equal(ok.stats.succeeded, 1)
  assert.equal(ok.stats.totalChars, SUMMARY.length)

  const bad = llmSemanticSummarizer({ complete: fakeComplete(new Error('timeout')) })
  const b = await bad.summarize({ content: TEXT })
  assert.equal(b.ok, false)
  assert.equal(b.text, '')
  assert.match(bad.stats.lastError, /timeout/)
  assert.equal(bad.stats.failed, 1)
})

// ── ⑬–⑯ 装配与外环 ─────────────────────────────────────────

test('⑬ semanticProfile 只换 extractor factory，seam 集合与 A/B 严格一致', () => {
  const p = semanticProfile({ extractor: sentenceExtractor() })
  assert.equal(p.name, 'profile-semantic')
  assert.deepEqual(
    p.providers.map((x) => x.seam).sort(),
    profileA.providers.map((x) => x.seam).sort(),
  )
  assert.deepEqual(
    profileA.providers.map((x) => x.seam).sort(),
    profileB.providers.map((x) => x.seam).sort(),
  )
  const defaults = bindings()
  const extractorBinding = defaults.find((x) => x.seam === 'extractor')
  assert.equal(extractorBinding.factory().kind, 'sentence', 'DEFAULTS 未被改动')
})

test('⑭ retainWithSemanticFacts：落库的 facts 是真抽取结果', async () => {
  const ex = llmSemanticExtractor({ complete: fakeComplete('["唯一事实 A","唯一事实 B"]') })
  const app = assemble(semanticProfile({ extractor: ex }))
  const r = await retainWithSemanticFacts(app, ex, RETAIN)
  assert.equal(r.accepted, true)
  await settle()
  app.service.drain()
  const rec = app.kernel.resolve('storage').get(r.event_id)
  assert.deepEqual(rec.facts, ['唯一事实 A', '唯一事实 B'])
  assert.equal(rec.state, 'visible')
  assert.equal(rec.provenance.contract_version, CONTRACT_VERSION)
})

test('⑮ precomputeWithModel：真归纳覆写 mental_model；失败保留 baseline', async () => {
  const ex = llmSemanticExtractor({ complete: fakeComplete('["事实甲"]') })
  const app = assemble(semanticProfile({ extractor: ex }))
  const r = await retainWithSemanticFacts(app, ex, RETAIN)
  await settle()
  app.service.drain()
  const storage = app.kernel.resolve('storage')
  const before = storage.get(r.event_id)
  const baseline = before.facts.join('；').slice(0, 240)

  const sum = llmSemanticSummarizer({ complete: fakeComplete(SUMMARY) })
  const out = await precomputeWithModel(app, sum, storage)
  assert.equal(out.refined, 1)
  assert.equal(out.fallback, 0)
  assert.equal(storage.get(r.event_id).mental_model, SUMMARY)
  assert.notEqual(storage.get(r.event_id).mental_model, baseline)

  // 另一份装配：summarizer 全失败 → baseline 原样保留，不抛穿内核
  const app2 = assemble(semanticProfile({ extractor: ex }))
  const r2 = await retainWithSemanticFacts(app2, ex, RETAIN)
  await settle()
  app2.service.drain()
  const st2 = app2.kernel.resolve('storage')
  const bad = llmSemanticSummarizer({ complete: fakeComplete(new Error('down')) })
  const out2 = await precomputeWithModel(app2, bad, st2)
  assert.equal(out2.refined, 0)
  assert.equal(out2.fallback, 1)
  assert.equal(st2.get(r2.event_id).mental_model, baseline)
})

test('⑯ createSemanticPrecompute 长期 seen：第二次 run 不重复烧钱', async () => {
  const ex = llmSemanticExtractor({ complete: fakeComplete('["事实甲"]') })
  const app = assemble(semanticProfile({ extractor: ex }))
  await retainWithSemanticFacts(app, ex, RETAIN)
  await settle()
  app.service.drain()
  const storage = app.kernel.resolve('storage')
  const complete = fakeComplete(SUMMARY)
  const sum = llmSemanticSummarizer({ complete })
  const handle = createSemanticPrecompute(sum, storage)
  const a = await handle.run(app)
  const b = await handle.run(app)
  assert.equal(a.refined, 1)
  assert.equal(b.refined, 0)
  assert.equal(complete.calls.length, 1)
})

// ── ⑰ 静态纯度 / A 档 ───────────────────────────────────────

test('⑰ 静态证明：场景插件零阶段 3 实现名，契约版本仍 1.2.0', () => {
  const src = readFileSync(join(ROOT, 'src/scenes/memory-scene.ts'), 'utf8')
  const forbidden = [
    'llmSemanticExtractor', 'parseFactList', 'buildExtractPrompt', 'EXTRACT_SYSTEM_PROMPT',
    'llmSemanticSummarizer', 'cleanSummary', 'SUMMARIZE_SYSTEM_PROMPT',
    'semanticProfile', 'retainWithSemanticFacts', 'precomputeWithModel',
    'createSemanticPrecompute', 'profile-semantic', 'MH_SEMANTIC',
    'llm-semantic', 'llm-summarizer',
    'directorySource', 'contentFingerprint', 'safePath', 'createWebServer',
    'createMcpServer', 'PROTOCOL_VERSION', 'memory_retain',
    'revocationList', 'withRevocations', 'reloadableDirectory', 'deviceAllowed',
    'createRateLimiter', 'createCostBudget', 'createMetrics', 'createOps',
    'MH_RATE_MAX', 'MH_TOKEN_BUDGET', 'toPrometheus',
  ]
  const hit = forbidden.filter((w) => src.includes(w))
  assert.deepEqual(hit, [], `场景插件不应知道具体实现：${hit.join(', ')}`)
  assert.equal(CONTRACT_VERSION, '1.2.0')
  assert.ok(src.includes("ctx.use<ExtractorProvider>('extractor')"), '只认 seam id')
})

// ── ⑱⑲ daemon 真语义接入 + 不装配时行为不变 ─────────────────

async function req(d, path, { method = 'GET', body } = {}) {
  const init = { method, headers: { 'content-type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  const r = await fetch(d.url + path, init)
  const ct = r.headers.get('content-type') ?? ''
  return { status: r.status, json: ct.includes('json') ? await r.json() : null }
}

test('⑱ daemon 显式装配 semantic：/retain 真抽取、/precompute 真归纳', async () => {
  const pg = createMockPgClient({})
  const ex = llmSemanticExtractor({ complete: fakeComplete('["真事实甲","真事实乙"]') })
  const sum = llmSemanticSummarizer({ complete: fakeComplete(SUMMARY) })
  const d = await createDaemon({
    client: pg.client, port: 0, host: '127.0.0.1',
    autoStartWorker: false, workerIntervalMs: 100_000,
    semantic: { extractor: ex, summarizer: sum },
  })
  try {
    const r = await req(d, '/retain', { method: 'POST', body: RETAIN })
    assert.equal(r.status, 202)
    assert.equal(ex.stats.succeeded, 1)
    await d.worker.tick()
    const storage = d.app.kernel.resolve('storage')
    const rec = storage.all().find((x) => x.event_id === r.json.event_id)
    assert.deepEqual(rec.facts, ['真事实甲', '真事实乙'])

    const p = await req(d, '/precompute', { method: 'POST', body: {} })
    assert.equal(p.status, 200)
    assert.equal(typeof p.json.precomputed, 'number', '保留既有响应字段')
    assert.equal(p.json.refined, 1)
    assert.equal(p.json.fallback, 0)
    assert.equal(rec.mental_model, SUMMARY)
  } finally {
    await d.stop()
  }
})

test('⑲ daemon 不传 semantic：/precompute 仍是旧形状 { precomputed }', async () => {
  const pg = createMockPgClient({})
  const d = await createDaemon({
    client: pg.client, port: 0, host: '127.0.0.1',
    autoStartWorker: false, workerIntervalMs: 100_000,
  })
  try {
    await req(d, '/retain', { method: 'POST', body: RETAIN })
    await d.worker.tick()
    const p = await req(d, '/precompute', { method: 'POST', body: {} })
    assert.equal(p.status, 200)
    assert.equal(typeof p.json.precomputed, 'number')
    assert.equal(p.json.refined, undefined)
    assert.equal(p.json.fallback, undefined)
  } finally {
    await d.stop()
  }
})
