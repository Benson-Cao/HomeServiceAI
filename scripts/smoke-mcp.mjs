#!/usr/bin/env node
/**
 * 阶段 6 自检：离线驱动 MCP server 走完整 JSON-RPC 往返，不进 verify / CI。
 *   npm run smoke:mcp
 */
import assert from 'node:assert/strict'
import { createMcpServer, PROTOCOL_VERSION, TOOLS } from './mcp-server.mjs'

const server = createMcpServer({ mock: true })

async function rpc(method, params, id = 1) {
  const out = await server.handle({ jsonrpc: '2.0', id, method, params })
  assert.equal(out.jsonrpc, '2.0')
  assert.equal(out.id, id)
  assert.ok(!out.error, `RPC 错误：${JSON.stringify(out.error)}`)
  return out.result
}

try {
  const init = await rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'smoke', version: '1' } })
  assert.equal(init.protocolVersion, PROTOCOL_VERSION)
  assert.equal(init.serverInfo.name, 'memory-harness')

  const list = await rpc('tools/list', {}, 2)
  assert.equal(list.tools.length, TOOLS.length)
  assert.deepEqual(list.tools.map((t) => t.name).sort(), TOOLS.map((t) => t.name).sort())

  const health = await rpc('tools/call', { name: 'memory_health', arguments: {} }, 3)
  assert.equal(health.isError, false)
  assert.equal(health.structuredContent.ok, true)

  const retained = await rpc('tools/call', {
    name: 'memory_retain', arguments: { bank_id: 'home', content: '客厅灯晚上七点自动开' },
  }, 4)
  assert.equal(retained.isError, false)
  assert.equal(retained.structuredContent.accepted, true)

  const recalled = await rpc('tools/call', {
    name: 'memory_recall', arguments: { bank_id: 'home', query: '客厅灯' },
  }, 5)
  assert.equal(recalled.isError, false)
  assert.ok(recalled.structuredContent.items.length >= 1)

  const reflected = await rpc('tools/call', {
    name: 'memory_reflect', arguments: { bank_id: 'home', question: '家里的灯什么时候开' },
  }, 6)
  assert.equal(reflected.isError, false)
  assert.ok(reflected.structuredContent.synthesis)

  const bad = await server.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope' } })
  assert.equal(bad.error.code, -32602, '未知工具必须报错，不能静默')

  // 行协议（stdio 真实入口）
  const line = await server.handleLine('{"jsonrpc":"2.0","id":8,"method":"ping"}')
  assert.equal(line.result !== undefined, true)
  const parseErr = await server.handleLine('{not json')
  assert.equal(parseErr.error.code, -32700)

  console.log(JSON.stringify({
    step: 'mcp', ok: true, mode: 'mock',
    protocol: PROTOCOL_VERSION, tools: TOOLS.length,
    flows: ['initialize', 'tools/list', 'health', 'retain', 'recall', 'reflect', 'unknown-tool', 'line-protocol'],
    stats: { ...server.stats },
  }, null, 2))
  console.log('\n[smoke:mcp] MOCK PASS · MCP 端点转发既有 REST，未绕过内核。')
} catch (err) {
  console.error('[smoke:mcp] FAIL ·', err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}
