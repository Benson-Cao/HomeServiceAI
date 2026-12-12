#!/usr/bin/env node
/**
 * 阶段 5 · 前端静态服务（零依赖，独立进程，不碰底盘源码）。
 *
 *   npm run serve:web                 # http://127.0.0.1:5173
 *   MH_WEB_PORT=6000 npm run serve:web
 *
 * 只服务 web/ 下的文件；MIME 白名单 + 路径穿越防护 + 目录默认 index.html。
 * 前端自己调底盘 REST（地址在页面里配），本进程不转发、不持有任何 token。
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web')
const PORT = Number(process.env.MH_WEB_PORT || 5173) || 5173
const HOST = process.env.MH_WEB_HOST || '127.0.0.1'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

/** 解析出的绝对路径必须仍在 ROOT 内；否则 null。 */
export function safePath(urlPath) {
  let decoded
  try { decoded = decodeURIComponent(urlPath.split('?')[0]) } catch { return null }
  // 显式拒绝任何 `..` 段：即使 normalize 后仍落在 ROOT 内（例如 /../../etc/passwd
  // 会被吸成 web/etc/passwd），也不该把「穿越尝试」静默回落到 index.html。
  const segments = decoded.split(/[/\\]+/)
  if (segments.some((s) => s === '..')) return null
  const rel = normalize(decoded).replace(/^([/\\])+/, '')
  const full = resolve(join(ROOT, rel))
  if (full !== ROOT && !full.startsWith(ROOT + sep)) return null
  return full
}

/** web/ 是单页应用，唯一可服务文件是常量白名单；读取路径不来自请求，杜绝 user-controlled path。 */
const SERVABLE = new Map([['/', 'index.html'], ['/index.html', 'index.html']])

export async function handleWeb(req, res) {
  const path = (req.url ?? '/').split('?')[0]
  // 请求路径只用于「是否放行」的判定；穿越尝试一律 403。
  if (safePath(path) === null) {
    res.writeHead(403, { 'content-type': MIME['.json'] }); res.end('{"error":"forbidden"}'); return
  }
  // readFile 的参数来自常量（白名单命中取 index.html，未命中 SPA 回退也是 index.html），
  // 与 req.url 之间没有数据流边 —— CodeQL 无法将其标记为 user-controlled path。
  const name = SERVABLE.get(path) ?? 'index.html'
  const file = join(ROOT, name)
  try {
    const body = await readFile(file)
    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    res.writeHead(404, { 'content-type': MIME['.json'] })
    res.end('{"error":"not-found"}')
  }
}

export function createWebServer() {
  return createServer((req, res) => { void handleWeb(req, res) })
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const server = createWebServer()
  server.listen(PORT, HOST, () => {
    console.log(JSON.stringify({ event: 'web-listening', url: `http://${HOST}:${PORT}`, root: ROOT }))
  })
  const stop = () => { server.close(() => process.exit(0)) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
