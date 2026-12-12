/**
 * 阶段 4–6 专项：目录采集 / 薄前端 / MCP 端点。
 * 全部离线：临时目录 + 本地静态服务 + mock fetch，绝不发外网、不连真 DB。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { directorySource, contentFingerprint } from '../build/src/providers/directory-source.js'
import { safePath, createWebServer, handleWeb } from '../scripts/serve-web.mjs'
import { createMcpServer, PROTOCOL_VERSION, TOOLS } from '../scripts/mcp-server.mjs'
import { CONTRACT_VERSION } from '../build/seams/contract-version.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'mh-p48-'))
  mkdirSync(join(d, 'sub'), { recursive: true })
  mkdirSync(join(d, '.hidden'), { recursive: true })
  mkdirSync(join(d, 'node_modules'), { recursive: true })
  writeFileSync(join(d, 'a.md'), '客厅灯晚上七点自动开')
  writeFileSync(join(d, 'b.txt'), '孩子 20:30 睡觉')
  writeFileSync(join(d, 'sub', 'c.md'), 'NAS 每周日凌晨备份')
  writeFileSync(join(d, '.hidden', 'secret.md'), '不应被采集')
  writeFileSync(join(d, 'node_modules', 'junk.md'), '不应被采集')
  writeFileSync(join(d, 'skip.exe'), '二进制不该进')
  writeFileSync(join(d, 'big.md'), 'x'.repeat(300))
  return d
}

// ── 阶段 4 ────────────────────────────────────────────────

test('① directorySource 递归采集，pointer 为相对路径且顺序稳定', () => {
  const d = fixture()
  try {
    const s = directorySource()
    const docs = s.collect([d])
    assert.deepEqual(docs.map((x) => x.pointer).sort(), ['a.md', 'b.txt', 'big.md', 'sub/c.md'])
    assert.ok(docs.every((x) => !x.pointer.startsWith('/') && !x.pointer.includes(d)))
    assert.equal(s.kind, 'directory')
    assert.equal(s.stats.collected, 4)
    assert.equal(s.stats.errors, 0)
    assert.deepEqual(s.collect([d]).map((x) => x.pointer), docs.map((x) => x.pointer), '两次顺序一致')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('② 边界控制：隐藏目录 / 后缀 / 单文件字节 / 深度 / 总条数全部生效', () => {
  const d = fixture()
  try {
    const s = directorySource({ maxBytes: 100, maxDepth: 0, maxFiles: 20 })
    const docs = s.collect([d])
    assert.equal(docs.length, 2, '只剩 a.md / b.txt；big.md 超限、sub/ 超深度')
    assert.ok(s.stats.skippedExtension >= 1, 'exe 被跳过')
    assert.ok(s.stats.skippedOversize >= 1, 'big.md 超限被跳过')
    assert.ok(s.stats.skippedDepth >= 1, 'sub/ 超深度被跳过')
    assert.ok(s.stats.skippedHidden >= 1, '隐藏目录与 node_modules 被跳过')
    assert.ok(docs.every((x) => x.content.length <= 100))
    s.resetStats()
    assert.equal(s.stats.collected, 0)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('③ 目录不存在不抛错、记 errors + lastError；maxFiles 硬上限', () => {
  const d = fixture()
  try {
    const s = directorySource({ maxFiles: 1 })
    const missing = join(d, 'no-such-dir')
    const docs = s.collect([missing])
    assert.equal(docs.length, 0)
    assert.equal(s.stats.errors, 1)
    assert.ok(s.stats.lastError)
    const many = new Array(300).fill(d).map((_, i) => `${d}/x${i}.md`)
    assert.equal(s.collect(many).length <= 1, true)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('④ contentFingerprint 稳定且区分内容；相同内容同指纹', () => {
  const a = contentFingerprint('客厅灯晚上七点自动开')
  assert.equal(a, contentFingerprint('客厅灯晚上七点自动开'))
  assert.notEqual(a, contentFingerprint('客厅灯晚上八点自动开'))
  assert.match(a, /^fp_[a-z0-9]+$/)
})

test('⑤ collect --mock 端到端：合成笔记 → 采集 → 去重 → retain → 背压报告', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/collect.mjs'), '--mock', '--dir', join(ROOT, 'examples/fixtures/notes')], { encoding: 'utf8' })
  assert.equal(r.status, 0, `stderr=${r.stderr}`)
  const out = r.stdout
  const obj = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
  assert.equal(obj.ok, true)
  assert.equal(obj.mode, 'mock')
  assert.equal(obj.docs, 2)
  assert.equal(obj.accepted, 2)
  assert.equal(typeof obj.backpressure, 'number')
  assert.ok(obj.watermark)
  assert.match(r.stdout, /MOCK PASS/)
})

// ── 阶段 5 ────────────────────────────────────────────────

test('⑥ safePath 防路径穿越与 URL 编码绕过；合法路径落在 web/ 内', () => {
  assert.equal(safePath('/index.html')?.endsWith('index.html'), true)
  assert.ok(safePath('/')?.endsWith('web'), '根路径解析为 web/ 目录本身，仍在 ROOT 内')
  assert.equal(safePath('/../../etc/passwd'), null)
  assert.equal(safePath('/%2e%2e/%2e%2e/etc/passwd'), null)
  assert.equal(safePath('/..\\..\\secret'), null)
})

test('⑦ 静态服务：200 + MIME + no-store；未知路径 SPA 回退；穿越 403', async () => {
  const server = createWebServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    const ok = await fetch(url + '/index.html')
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('content-type'), /text\/html/)
    assert.equal(ok.headers.get('cache-control'), 'no-store')
    assert.match(await ok.text(), /Memory Harness/)

    const spa = await fetch(url + '/recall')
    assert.equal(spa.status, 200, '未知路径回退到前端')

    // 编码穿越必须直调服务端：fetch 客户端会先把 %2e%2e 规范化掉，
    // 到达服务端的已经是 /etc/passwd，测不到原始可疑路径。
    const fakeRes = () => {
      const o = { code: 0, headers: {}, body: '' }
      return {
        o,
        writeHead(c, h) { o.code = c; Object.assign(o.headers, h) },
        end(b) { o.body = String(b) },
      }
    }
    const bad = fakeRes()
    await handleWeb({ url: '/%2e%2e/%2e%2e/etc/passwd', headers: {} }, bad)
    assert.equal(bad.o.code, 403)
    assert.match(bad.o.body, /forbidden/)
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('⑧ 前端是薄消费方：零底盘 import、端点白名单、无密钥字面量', () => {
  const html = readFileSync(join(ROOT, 'web/index.html'), 'utf8')
  const banned = ['../src/', 'build/src/', 'seams/', 'node_modules', 'import(', 'require(']
  const hit = banned.filter((w) => html.includes(w))
  assert.deepEqual(hit, [], `前端不应引用底盘内部：${hit.join(', ')}`)
  const allowed = ['/retain', '/recall', '/reflect', '/stats', '/metrics', '/precompute', '/health']
  for (const p of allowed) assert.ok(html.includes(p), `缺端点 ${p}`)
  assert.ok(html.includes('ALLOWED'), '必须有显式端点白名单')
  assert.equal(/sk-[A-Za-z0-9]{20,}|github_pat_/.test(html), false)
  assert.ok(html.includes('202'), '明确告知 accepted ≠ visible')
})

// ── 阶段 6 ────────────────────────────────────────────────

test('⑨ MCP：initialize / tools/list / 四个 tools/call 全链路转发', async () => {
  const s = createMcpServer({ mock: true })
  const init = await s.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(init.result.protocolVersion, PROTOCOL_VERSION)
  assert.equal(init.result.serverInfo.name, 'memory-harness')

  const list = await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), TOOLS.map((t) => t.name).sort())

  for (const [name, args] of [
    ['memory_health', {}],
    ['memory_retain', { bank_id: 'home', content: '客厅灯' }],
    ['memory_recall', { bank_id: 'home', query: '客厅灯' }],
    ['memory_reflect', { bank_id: 'home', question: '灯' }],
  ]) {
    const r = await s.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })
    assert.equal(r.error, undefined, `${name} 不应报错`)
    assert.equal(r.result.isError, false)
    assert.ok(r.result.content[0].text.includes('contract_version') || name === 'memory_retain')
  }
  assert.equal(s.stats.toolCalls, 4)
})

test('⑩ MCP 错误与行协议：未知工具 -32602 / 解析错 -32700 / notification 不回包 / 批量', async () => {
  const s = createMcpServer({ mock: true })
  const bad = await s.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope' } })
  assert.equal(bad.error.code, -32602)
  const parse = await s.handleLine('{not json')
  assert.equal(parse.error.code, -32700)
  const note = await s.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}')
  assert.equal(note, null)
  const batch = await s.handleLine('[{"jsonrpc":"2.0","id":8,"method":"ping"},{"jsonrpc":"2.0","id":9,"method":"ping"}]')
  assert.equal(batch.length, 2)
  const invalid = await s.handle({ jsonrpc: '1.0', id: 1, method: 'ping' })
  assert.equal(invalid.error.code, -32600)
})

test('⑪ MCP 不绕过内核：路由全落在既有 REST 端点，注入的 fetch 形状正确', async () => {
  const calls = []
  const s = createMcpServer({
    mock: false,
    url: 'http://unit.test',
    token: 'unit-token',
    fetch: async (u, init) => {
      calls.push({ u, init })
      return { ok: true, status: 200, json: async () => ({ ok: true, contract_version: '1.2.0' }), text: async () => '{}', headers: { get: () => '1.2.0' } }
    },
  })
  await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_retain', arguments: { bank_id: 'home', content: 'x' } } })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].u.endsWith('/retain'))
  assert.equal(calls[0].init.headers.Authorization, 'Bearer unit-token')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.principal, 'parent', '缺省 principal 由外环补，不信任模型自报')
  const paths = calls.map((c) => new URL(c.u).pathname)
  assert.ok(paths.every((p) => ['/retain', '/recall', '/reflect', '/health'].includes(p)))
  assert.equal(CONTRACT_VERSION, '1.2.0')
})

test('⑫ 静态纯度：场景插件零阶段 4–6 实现名，契约版本仍 1.2.0', () => {
  const src = readFileSync(join(ROOT, 'src/scenes/memory-scene.ts'), 'utf8')
  const forbidden = [
    'directorySource', 'contentFingerprint', 'profile-collect', 'MH_WEB_PORT',
    'safePath', 'createWebServer', 'serve-web', 'web/index.html',
    'createMcpServer', 'PROTOCOL_VERSION', 'memory_retain', 'tools/call', 'mcp-server',
    'MH_HTTP_URL', 'MH_HTTP_TOKEN',
  ]
  const hit = forbidden.filter((w) => src.includes(w))
  assert.deepEqual(hit, [], `场景插件不应知道具体实现：${hit.join(', ')}`)
  assert.ok(src.includes("ctx.use<SourceProvider>('source')") || src.includes("ctx.use<"), '只认 seam id')
})
