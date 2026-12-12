/**
 * 阶段 7–8 专项：身份运维（撤销 / 热加载 / 设备绑定）与运维三件套（限流 / 预算 / 指标）。
 * 全部离线：临时文件 + 注入时钟 + mock PG，绝不发外网、不连真 DB。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  tokenDigest, revocationList, withRevocations, reloadableDirectory, deviceAllowed,
} from '../build/src/runtime/identity-ops.js'
import { createOps, createRateLimiter, createCostBudget, createMetrics } from '../build/src/runtime/ops.js'
import { createDaemon } from '../build/src/runtime/daemon.js'
import { createMockPgClient } from '../scripts/mock-pg.mjs'
import { CONTRACT_VERSION } from '../build/seams/contract-version.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TOKEN = 'v1.eyJzdWIiOiJwYXJlbnQifQ.fakesig'

function tmpFile() { return join(mkdtempSync(join(tmpdir(), 'mh-p78-')), 'revocations.json') }

// ── 阶段 7 ────────────────────────────────────────────────

test('① tokenDigest 稳定、64 位十六进制、不含 token 明文', () => {
  const d = tokenDigest(TOKEN)
  assert.equal(d, tokenDigest(` ${TOKEN} `), 'trim 后一致')
  assert.match(d, /^[a-f0-9]{64}$/)
  assert.equal(d.includes('v1.'), false)
  assert.notEqual(d, tokenDigest('another-token'))
})

test('② revocationList 只存哈希，文件里查不到明文，load/save 往返一致', () => {
  const f = tmpFile()
  const a = revocationList({ path: f })
  const d = a.revoke(TOKEN)
  a.save()
  const raw = readFileSync(f, 'utf8')
  assert.equal(raw.includes(TOKEN), false, '文件不得含 token 明文')
  assert.equal(raw.includes('fakesig'), false)
  assert.ok(raw.includes(d))
  const b = revocationList({ path: f })
  assert.equal(b.isRevoked(TOKEN), true)
  assert.equal(b.isRevoked('other'), false)
  assert.equal(b.size(), 1)
  assert.equal(a.revoke(TOKEN), d, '重复撤销幂等')
  assert.equal(a.size(), 1)
})

test('③ 撤销文件损坏时 fail-closed：保留内存集合、不清空', () => {
  const f = tmpFile()
  const a = revocationList({ path: f })
  a.revoke(TOKEN)
  a.save()
  writeFileSync(f, '{broken json', 'utf8')
  const b = revocationList({ path: f, initial: [tokenDigest(TOKEN)] })
  assert.equal(b.isRevoked(TOKEN), true, '损坏文件不应让已撤销 token 复活')
  assert.equal(b.load(), 0)
  assert.equal(b.isRevoked(TOKEN), true)
})

test('④ withRevocations 撤销优先，其余完全委托原 gate', () => {
  let delegated = 0
  const gate = {
    enabled: true,
    authenticate(auth) { delegated++; return auth?.startsWith('Bearer ') ? { principal: 'parent', role: 'parent', device: 'laptop', deviceTrusted: true, issuedAt: 0, expiresAt: 999 } : null },
  }
  const list = revocationList()
  const wrapped = withRevocations(gate, list)
  const ok = wrapped.authenticate(`Bearer ${TOKEN}`)
  assert.equal(ok.principal, 'parent')
  assert.equal(delegated, 1)
  assert.equal(wrapped.authenticate('Basic xxx'), null)
  assert.equal(wrapped.authenticate(undefined), null)
  list.revoke(TOKEN)
  assert.equal(wrapped.authenticate(`Bearer ${TOKEN}`), null)
  assert.equal(delegated, 1, '撤销后不再委托，节省验签')
})

test('⑤ reloadableDirectory：成功更新、失败保留上一次成功值（不静默变空）', () => {
  let current = { members: new Map([['parent', { role: 'parent' }]]), banks: new Map(), trustedDevices: new Set() }
  let shouldFail = false
  const h = reloadableDirectory(() => {
    if (shouldFail) throw new Error('disk error')
    return current
  })
  assert.equal(h.current().members.size, 1)
  current = { members: new Map([['parent', { role: 'parent' }], ['child', { role: 'child' }]]), banks: new Map(), trustedDevices: new Set() }
  assert.equal(h.reload().members.size, 2)
  shouldFail = true
  h.reload()
  assert.equal(h.current().members.size, 2, '失败后仍是上一次成功值')
  assert.equal(h.stats.failures, 1)
  assert.match(h.stats.lastError, /disk error/)
  assert.equal(h.stats.reloads, 1)
})

test('⑥ deviceAllowed 双维度：全局可信 ∩ 成员允许；关闭 requireBoth 时取并集', () => {
  const opts = { trustedDevices: new Set(['laptop', 'phone']), memberDevices: new Map([['parent', new Set(['laptop'])], ['child', new Set(['phone'])]]), requireBoth: true }
  assert.equal(deviceAllowed('laptop', 'parent', opts), true)
  assert.equal(deviceAllowed('phone', 'parent', opts), false, '全局可信但成员不允许')
  assert.equal(deviceAllowed('laptop', 'child', opts), false)
  assert.equal(deviceAllowed('unknown', 'parent', opts), false)
  assert.equal(deviceAllowed('phone', 'parent', { ...opts, requireBoth: false }), true)
})

// ── 阶段 8 ────────────────────────────────────────────────

test('⑦ rateLimiter 固定窗口：超限 blocked + retryAfter，窗口滚动恢复', () => {
  let t = 1000
  const l = createRateLimiter({ windowMs: 100, maxPerWindow: 2, now: () => t })
  assert.equal(l.check('u|/retain').allowed, true)
  assert.equal(l.check('u|/retain').allowed, true)
  const third = l.check('u|/retain')
  assert.equal(third.allowed, false)
  assert.ok(third.retryAfterMs > 0)
  assert.equal(l.check('v|/retain').allowed, true, '不同 key 独立分桶')
  assert.equal(l.stats.blocked, 1)
  t += 101
  assert.equal(l.check('u|/retain').allowed, true, '窗口滚动恢复')
  l.reset()
  assert.equal(l.stats.allowed, 0)
})

test('⑧ costBudget：charge / exceeded / remaining / 窗口滚动', () => {
  let t = 0
  const b = createCostBudget({ maxTokensPerWindow: 100, windowMs: 1000, now: () => t })
  b.charge(56)
  assert.equal(b.exceeded(), false)
  assert.equal(b.remaining(), 44)
  assert.equal(b.stats.totalTokens, 56)
  b.charge(50)
  assert.equal(b.exceeded(), true)
  assert.equal(b.remaining(), 0)
  assert.equal(b.stats.exceededCount, 1)
  t += 1001
  assert.equal(b.exceeded(), false, '新窗口重置用量')
  assert.equal(b.stats.totalTokens, 106, '累计总量不重置')
})

test('⑨ metrics：P50/P95/P99 + 错误率 + Prometheus 文本 + reset', () => {
  const budget = createCostBudget({ maxTokensPerWindow: 1000 })
  const limiter = createRateLimiter({ maxPerWindow: 100 })
  const m = createMetrics({ rateLimited: () => limiter.stats.blocked, budget })
  for (let i = 1; i <= 100; i++) m.observe({ path: '/retain', status: i % 10 === 0 ? 429 : 200, durationMs: i })
  const s = m.snapshot()
  assert.equal(s.requests, 100)
  assert.equal(s.errors, 10)
  assert.equal(s.errorRate, 0.1)
  assert.equal(s.latency.count, 100)
  assert.equal(s.latency.p50, 50)
  assert.equal(s.latency.p95, 95)
  assert.equal(s.latency.p99, 99)
  assert.equal(s.byStatus['429'], 10)
  budget.charge(56)
  const text = m.toPrometheus()
  assert.match(text, /memory_harness_requests_total 100/)
  assert.match(text, /memory_harness_llm_tokens_total 56/)
  assert.match(text, /quantile="0\.95"\} 95/)
  assert.match(text, /memory_harness_http_status\{code="429"\} 10/)
  m.reset()
  assert.equal(m.snapshot().requests, 0)
})

test('⑩ createOps 三件套联动：blocked 与 token 都反映到 metrics', () => {
  const ops = createOps({ maxPerWindow: 1, maxTokensPerWindow: 1000 })
  ops.limiter.check('a')
  ops.limiter.check('a')
  ops.budget.charge(30)
  ops.metrics.observe({ path: '/stats', status: 200, durationMs: 3 })
  const s = ops.metrics.snapshot()
  assert.equal(s.rateLimited, 1)
  assert.equal(s.budgetTokens, 30)
  assert.equal(s.budgetExceeded, false)
})

async function withDaemon(opts, fn) {
  const pg = createMockPgClient({})
  const d = await createDaemon({
    client: pg.client, port: 0, host: '127.0.0.1',
    autoStartWorker: false, workerIntervalMs: 100_000,
    ...opts,
  })
  try { return await fn(d) } finally { await d.stop() }
}
async function req(d, path, { method = 'GET', body } = {}) {
  const init = { method, headers: { 'content-type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  const r = await fetch(d.url + path, init)
  const ct = r.headers.get('content-type') ?? ''
  return { status: r.status, json: ct.includes('json') ? await r.json() : null, headers: r.headers }
}

test('⑪ daemon 注入 ops：/metrics 可读、/health 带摘要、限流返回 429 + Retry-After', async () => {
  const ops = createOps({ maxPerWindow: 2, maxTokensPerWindow: 1000 })
  await withDaemon({ ops }, async (d) => {
    const h = await req(d, '/health')
    assert.equal(h.status, 200)
    assert.ok(h.json.ops, '/health 必须带运维摘要')
    assert.equal(typeof h.json.ops.p95_ms, 'number')
    assert.equal(h.json.contract_version, CONTRACT_VERSION)

    const m = await req(d, '/metrics')
    assert.equal(m.status, 200)
    assert.ok(m.json.metrics)
    assert.ok(m.json.limiter)
    assert.ok(m.json.budget)
    assert.equal(m.json.contract_version, '1.2.0')

    const prom = await fetch(d.url + '/metrics', { headers: { accept: 'text/plain' } })
    assert.equal(prom.status, 200)
    assert.match(await prom.text(), /memory_harness_requests_total/)

    assert.equal((await req(d, '/stats')).status, 200)
    assert.equal((await req(d, '/stats')).status, 200)
    const limited = await req(d, '/stats')
    assert.equal(limited.status, 429)
    assert.equal(limited.json.error, 'rate-limited')
    assert.ok(Number(limited.headers.get('Retry-After')) >= 1)
  })
})

test('⑫ daemon 不传 ops：行为与 ④ 一致（无 429、/metrics 仍可读），契约版本不变', async () => {
  await withDaemon({}, async (d) => {
    for (let i = 0; i < 5; i++) assert.equal((await req(d, '/stats')).status, 200)
    const m = await req(d, '/metrics')
    assert.equal(m.status, 200)
    assert.ok(m.json.metrics.requests >= 5)
    assert.equal(m.json.budget.exceeded, false)
    assert.equal(CONTRACT_VERSION, '1.2.0')
  })
})

test('⑬ 成本预算超限 → daemon 停止真模型预取，降级为离线确定性', async () => {
  const ops = createOps({ maxPerWindow: 1000, maxTokensPerWindow: 10 })
  ops.budget.charge(100) // 人为超出
  const calls = []
  const fakeComplete = async () => { calls.push(1); return '["事实"]' }
  const { llmSemanticExtractor } = await import('../build/src/providers/semantic-extractor.js')
  const { llmSemanticSummarizer } = await import('../build/src/providers/semantic-summarizer.js')
  const semantic = {
    extractor: llmSemanticExtractor({ complete: fakeComplete }),
    summarizer: llmSemanticSummarizer({ complete: fakeComplete }),
  }
  await withDaemon({ ops, semantic }, async (d) => {
    const r = await req(d, '/retain', { method: 'POST', body: { principal: 'u1', bank_id: 'b1', content: '客厅灯晚上七点自动开' } })
    assert.equal(r.status, 202)
    assert.equal(calls.length, 0, '超预算时必须一次真模型都不发')
    assert.equal(semantic.extractor.stats.requests, 0)
    assert.equal(semantic.extractor.stats.fallbacks, 1, '走分句降级且可观测')
  })
})

test('⑭ 静态纯度 + A 档：场景插件零阶段 7–8 实现名，版本仍 1.2.0', () => {
  const src = readFileSync(join(ROOT, 'src/scenes/memory-scene.ts'), 'utf8')
  const forbidden = [
    'revocationList', 'withRevocations', 'reloadableDirectory', 'deviceAllowed',
    'tokenDigest', 'MH_REVOCATIONS_FILE', 'token:revoke',
    'createRateLimiter', 'createCostBudget', 'createMetrics', 'createOps',
    'MH_RATE_MAX', 'MH_TOKEN_BUDGET', '/metrics', 'toPrometheus', 'bench:sla',
  ]
  const hit = forbidden.filter((w) => src.includes(w))
  assert.deepEqual(hit, [], `场景插件不应知道具体实现：${hit.join(', ')}`)
  assert.equal(CONTRACT_VERSION, '1.2.0')
})
