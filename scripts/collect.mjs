#!/usr/bin/env node
/**
 * 阶段 4 · 采集外环：目录 → source.collect → sync 指纹去重 → retain → 背压观测。
 *
 *   npm run collect -- --mock --dir examples/fixtures/notes
 *   npm run collect -- --dir /path/to/notes --url http://127.0.0.1:8080
 *
 * 不进 verify / CI。真模式才发网络；`--mock` 完全离线，用内置装配跑通全链路。
 * 原件不入库：只把相对路径写进 `raw_pointer`，内容经 defense 后由服务自己处理。
 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { loadDotEnv } from './pg-connect.mjs'
import { directorySource, contentFingerprint } from '../build/src/providers/directory-source.js'
import { bindings } from '../build/src/profiles/bindings.js'
import { assemble } from '../build/src/runtime/assemble.js'

loadDotEnv()

const argv = process.argv.slice(2)
const mock = argv.includes('--mock')
const opt = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const dir = opt('--dir', 'examples/fixtures/notes')
const sourceId = opt('--source', 'notes-dir')
const principal = opt('--principal', process.env.MH_PRINCIPAL || 'parent')
const bank = opt('--bank', process.env.MH_BANK || 'home')
const url = (opt('--url', process.env.MH_HTTP_URL || 'http://127.0.0.1:8080')).replace(/\/$/, '')
const httpToken = process.env.MH_HTTP_TOKEN || ''
const maxFiles = Number(opt('--max-files', '500')) || 500

const settle = () => new Promise((r) => setImmediate(r))

async function httpPost(path, body) {
  const headers = { 'content-type': 'application/json' }
  if (httpToken) headers.Authorization = `Bearer ${httpToken}`
  const r = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) })
  const data = await r.json().catch(() => ({}))
  return { status: r.status, data }
}

async function main() {
  const source = directorySource({ maxFiles })
  const docs = source.collect([resolve(dir)])
  const watermark = new Date().toISOString()

  let accepted = 0
  let duplicate = 0
  let denied = 0
  let deferred = 0
  let backpressure = 0
  const items = docs.map((d) => ({ fingerprint: contentFingerprint(d.content), content: d.content }))

  if (mock) {
    // 离线装配：只覆盖 source / sync 两个既有 seam，其余沿用 DEFAULTS。
    const profile = {
      name: 'profile-collect',
      providers: bindings({
        'source': () => source,
        'sync': () => {
          const seen = new Set()
          return {
            kind: 'collect-sync',
            cursor: () => null,
            ingest: ({ items: batch }) => {
              let a = 0, d = 0
              for (const it of batch) { if (seen.has(it.fingerprint)) d++; else { seen.add(it.fingerprint); a++ } }
              return { accepted: a, duplicate: d, cursor: { source_id: sourceId, watermark, fingerprint: '', last_synced_at: watermark, direction: 'ingest' } }
            },
            downstream: () => ({ items: [], cursor: null }),
            lagMs: () => null,
            buffered: () => 0,
          }
        },
      }),
    }
    const app = assemble(profile)
    const sync = app.kernel.resolve('sync')
    const queue = app.kernel.resolve('queue')
    const ingest = sync.ingest({ sourceId, watermark, items })
    duplicate = ingest.duplicate
    for (let i = 0; i < docs.length; i++) {
      const fp = items[i].fingerprint
      if (sync.cursor(sourceId)?.fingerprint === fp) continue
      const r = app.service.retain({
        principal, bank_id: bank, content: docs[i].content,
        raw_pointer: docs[i].pointer,
        scene: 'collect',
      })
      if (r.accepted) accepted++
      else if (r.reason === 'backpressure' || r.reason === 'queue-full') deferred++
      else denied++
    }
    await settle()
    app.service.drain()
    backpressure = queue.backpressureCount ?? 0
    assert.equal(accepted + duplicate + denied + deferred, docs.length)
  } else {
    const health = await fetch(url + '/health').then((r) => r.json()).catch(() => null)
    if (!health?.ok) throw new Error(`daemon 不可达：${url}/health`)
    const r = await httpPost('/sync', { sourceId, watermark, items })
    if (r.status !== 200) throw new Error(`/sync 失败：${r.status} ${JSON.stringify(r.data)}`)
    duplicate = Number(r.data.duplicate ?? r.data.syncDuplicates ?? 0)
    for (const d of docs) {
      const res = await httpPost('/retain', {
        principal, bank_id: bank, content: d.content,
        raw_pointer: d.pointer, scene: 'collect',
      })
      if (res.status === 202) accepted++
      else if (res.status === 403) denied++
      else deferred++
    }
  }

  console.log(JSON.stringify({
    step: 'collect',
    ok: true,
    mode: mock ? 'mock' : 'http',
    source: sourceId,
    directory: dir,
    docs: docs.length,
    accepted, duplicate, denied, deferred,
    backpressure,
    watermark,
    stats: { ...source.stats },
    note: mock ? '离线装配，未发网络' : '经 daemon REST 写入，accepted ≠ visible',
  }, null, 2))
  console.log(`\n[collect] ${mock ? 'MOCK' : 'HTTP'} PASS · 采集 ${docs.length} 条，去重 ${duplicate}，入队 ${accepted}。`)
}

main().catch((err) => {
  console.error('[collect] FAIL ·', err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
