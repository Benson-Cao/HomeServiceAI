#!/usr/bin/env node
/**
 * 阶段 6 · 真 MCP 端点（stdio JSON-RPC 2.0，零依赖）。
 *
 *   node scripts/mcp-server.mjs --mock     # 离线自检：内置 fake REST
 *   MH_HTTP_URL=http://127.0.0.1:8080 node scripts/mcp-server.mjs
 *
 * 与 REST **平级**：MCP 不绕过内核，所有调用都转发到既有 daemon 端点，
 * 鉴权、ABAC、defense、审计仍然全走 L2 执行点。不新增 seam、不改契约。
 * 契约层早有 `mcpAgentAdapter()`；这里把「请求包装」变成真监听端点。
 *
 * 每行一个 JSON-RPC 消息（stdio 行协议），不依赖任何 SDK。
 */
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadDotEnv } from './pg-connect.mjs'

loadDotEnv()

export const PROTOCOL_VERSION = '2024-11-05'
export const SERVER_INFO = { name: 'memory-harness', version: '1.2.0' }

export const TOOLS = [
  {
    name: 'memory_health',
    description: '检查记忆服务健康与契约版本',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_retain',
    description: '写入一条记忆（返回 202 Accepted，后台 worker 使其 visible）',
    inputSchema: {
      type: 'object',
      properties: {
        principal: { type: 'string' }, bank_id: { type: 'string' },
        content: { type: 'string' }, raw_pointer: { type: 'string' },
        scene: { type: 'string' },
      },
      required: ['bank_id', 'content'],
    },
  },
  {
    name: 'memory_recall',
    description: '按四路检索召回记忆',
    inputSchema: {
      type: 'object',
      properties: {
        principal: { type: 'string' }, bank_id: { type: 'string' },
        query: { type: 'string' }, token_budget: { type: 'number' },
      },
      required: ['bank_id', 'query'],
    },
  },
  {
    name: 'memory_reflect',
    description: '先 recall 再由模型综合，回带 sources',
    inputSchema: {
      type: 'object',
      properties: {
        principal: { type: 'string' }, bank_id: { type: 'string' }, question: { type: 'string' },
      },
      required: ['bank_id', 'question'],
    },
  },
]

const ROUTES = {
  memory_health: { method: 'GET', path: '/health' },
  memory_retain: { method: 'POST', path: '/retain' },
  memory_recall: { method: 'POST', path: '/recall' },
  memory_reflect: { method: 'POST', path: '/reflect' },
}

export function mockFetch() {
  return async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {}
    const payload = url.endsWith('/health')
      ? { ok: true, contract_version: '1.2.0', records: 1 }
      : url.endsWith('/retain')
        ? { accepted: true, job_id: 'job_mock', event_id: 'ev_mock' }
        : url.endsWith('/recall')
          ? { items: [{ fact_id: 'ev_mock', narrative: body.query ?? '' }], contract_version: '1.2.0' }
          : { synthesis: 'MOCK 综合结论', sources: ['ev_mock'], contract_version: '1.2.0' }
    return {
      ok: true, status: 200,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
      headers: { get: () => '1.2.0' },
    }
  }
}

export function createMcpServer(options = {}) {
  const mock = options.mock ?? process.argv.includes('--mock')
  const url = (options.url ?? process.env.MH_HTTP_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '')
  const httpToken = options.token ?? process.env.MH_HTTP_TOKEN ?? ''
  const doFetch = mock ? mockFetch() : (options.fetch ?? ((u, i) => fetch(u, i)))
  const stats = { requests: 0, toolCalls: 0, errors: 0, lastError: null }

  async function callTool(name, args) {
    const route = ROUTES[name]
    if (!route) throw Object.assign(new Error(`unknown tool: ${name}`), { code: -32602 })
    const headers = { 'content-type': 'application/json' }
    if (httpToken) headers.Authorization = `Bearer ${httpToken}`
    const init = { method: route.method, headers }
    if (route.method === 'POST') {
      const body = { ...(args ?? {}) }
      if (body.principal === undefined) body.principal = 'parent'
      init.body = JSON.stringify(body)
    }
    const res = await doFetch(url + route.path, init)
    let data
    try { data = await res.json() } catch { data = { error: 'non-json-response' } }
    if (!res.ok) {
      stats.errors++
      stats.lastError = `HTTP ${res.status}`
      return { isError: true, status: res.status, data }
    }
    return { isError: false, status: res.status, data }
  }

  async function handle(message) {
    stats.requests++
    const id = message?.id ?? null
    const reply = (result) => ({ jsonrpc: '2.0', id, result })
    const fail = (code, msg) => ({ jsonrpc: '2.0', id, error: { code, message: msg } })
    if (!message || message.jsonrpc !== '2.0') return fail(-32600, 'invalid request')
    if (typeof message.method !== 'string') return fail(-32600, 'missing method')
    // notification（无 id）不回包
    const isNotification = id === null && /^notifications\//.test(message.method)
    try {
      switch (message.method) {
        case 'initialize':
          return reply({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          })
        case 'ping': return reply({})
        case 'tools/list': return reply({ tools: TOOLS })
        case 'resources/list': return reply({ resources: [] })
        case 'prompts/list': return reply({ prompts: [] })
        case 'tools/call': {
          const params = message.params ?? {}
          if (typeof params.name !== 'string') return fail(-32602, 'missing tool name')
          stats.toolCalls++
          const out = await callTool(params.name, params.arguments)
          return reply({
            content: [{ type: 'text', text: JSON.stringify(out.data) }],
            structuredContent: out.data,
            isError: out.isError,
          })
        }
        default:
          if (isNotification) return null
          return fail(-32601, `method not found: ${message.method}`)
      }
    } catch (err) {
      stats.errors++
      stats.lastError = err instanceof Error ? err.message : String(err)
      return fail(err.code ?? -32603, stats.lastError)
    }
  }

  async function handleLine(line) {
    if (!line.trim()) return null
    let msg
    try { msg = JSON.parse(line) } catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } } }
    // 批量请求
    if (Array.isArray(msg)) {
      const out = []
      for (const m of msg) { const r = await handle(m); if (r) out.push(r) }
      return out.length ? out : null
    }
    return handle(msg)
  }

  async function run(input = process.stdin, output = process.stdout) {
    const rl = createInterface({ input, crlfDelay: Infinity })
    for await (const line of rl) {
      const res = await handleLine(line)
      if (res !== null) output.write(JSON.stringify(res) + '\n')
    }
  }

  return { handle, handleLine, run, stats, callTool, url, mock }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const server = createMcpServer()
  process.stderr.write(JSON.stringify({ event: 'mcp-ready', mode: server.mock ? 'mock' : 'http', url: server.url, tools: TOOLS.length }) + '\n')
  server.run().catch((err) => {
    process.stderr.write(`[mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
}
