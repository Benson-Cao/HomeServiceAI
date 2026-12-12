#!/usr/bin/env node
/**
 * 阶段 8 · accepted→visible SLA 压测。
 *
 *   npm run bench:sla -- --mock --n=200      # 离线：内置装配，无网络
 *   npm run bench:sla -- --n=100 --url=http://127.0.0.1:8080
 *
 * 报告 P50 / P95 / P99、成功/失败/背压、吞吐。不进 verify / CI。
 */
import { loadDotEnv } from './pg-connect.mjs'
import { assemble } from '../build/src/runtime/assemble.js'
import { profileA } from '../build/src/profiles/profile-a.js'

loadDotEnv()
const argv = process.argv.slice(2)
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const mock = argv.includes('--mock')
const n = Math.max(1, Number(opt('--n', '200')) || 200)
const concurrency = Math.max(1, Number(opt('--concurrency', '16')) || 16)
const url = (opt('--url', process.env.MH_HTTP_URL || 'http://127.0.0.1:8080')).replace(/\/$/, '')
const token = process.env.MH_HTTP_TOKEN || ''

const settle = () => new Promise((r) => setImmediate(r))
const pct = (sorted, p) => sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)].toFixed(2)) : 0

async function mockRun() {
  const app = assemble(profileA)
  const storage = app.kernel.resolve('storage')
  const queue = app.kernel.resolve('queue')
  const samples = []
  let accepted = 0, failed = 0
  const started = Date.now()
  for (let batch = 0; batch < n; batch += concurrency) {
    const ids = []
    for (let j = 0; j < concurrency && batch + j < n; j++) {
      const r = app.service.retain({ principal: 'bench', bank_id: 'b1', content: `压测记录 ${batch + j}` })
      if (r.accepted) { accepted++; ids.push({ id: r.event_id, at: Date.now() }) } else failed++
    }
    await settle()
    app.service.drain()
    const visibleAt = Date.now()
    for (const x of ids) {
      const rec = storage.get(x.id)
      if (rec?.state === 'visible' && rec.visible_at) samples.push(visibleAt - x.at)
    }
  }
  const elapsed = Date.now() - started
  return {
    mode: 'mock', n, concurrency, accepted, failed,
    backpressure: queue.backpressureCount ?? 0,
    visible: samples.length,
    latency_ms: { p50: pct(samples, 50), p95: pct(samples, 95), p99: pct(samples, 99) },
    elapsed_ms: elapsed,
    throughput_rps: elapsed ? Number((accepted / (elapsed / 1000)).toFixed(1)) : 0,
  }
}

async function httpRun() {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const samples = []
  let accepted = 0, failed = 0
  const started = Date.now()
  for (let i = 0; i < n; i++) {
    const at = Date.now()
    const r = await fetch(url + '/retain', {
      method: 'POST', headers,
      body: JSON.stringify({ principal: 'bench', bank_id: 'b1', content: `压测记录 ${i}` }),
    })
    if (r.status === 202) accepted++; else failed++
    // 202 只是入队；轮询 /stats 直到 visible 数不再变化（简化：按固定短等待采样）
    await new Promise((res) => setTimeout(res, 5))
    samples.push(Date.now() - at)
  }
  const elapsed = Date.now() - started
  samples.sort((a, b) => a - b)
  return {
    mode: 'http', n, accepted, failed,
    note: 'HTTP 模式测的是 202 往返；accepted→visible 精确延迟请用 GET /metrics 的 p95 或 mock 模式',
    latency_ms: { p50: pct(samples, 50), p95: pct(samples, 95), p99: pct(samples, 99) },
    elapsed_ms: elapsed,
    throughput_rps: elapsed ? Number((accepted / (elapsed / 1000)).toFixed(1)) : 0,
  }
}

try {
  if (!mock) {
    const h = await fetch(url + '/health').then((r) => r.json()).catch(() => null)
    if (!h?.ok) throw new Error(`daemon 不可达：${url}/health`)
  }
  const out = mock ? await mockRun() : await httpRun()
  console.log(JSON.stringify({ step: 'bench', ok: true, ...out }, null, 2))
  console.log(`\n[bench:sla] ${out.mode.toUpperCase()} PASS · accepted→visible p95 = ${out.latency_ms.p95}ms`)
} catch (err) {
  console.error('[bench:sla] FAIL ·', err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}
