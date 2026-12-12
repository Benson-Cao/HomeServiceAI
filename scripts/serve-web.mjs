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
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, relative, resolve, sep } from 'node:path'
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

/**
 * 只对 ROOT 内的绝对路径放行。所有进入 stat/readFile 的 file 都必须过这一关，
 * 让「路径是否越界」成为数据流上不可绕过的单一检查点（也是 CodeQL 的 sanitizer）。
 */
function inRoot(file) {
  return file !== null && (file === ROOT || file.startsWith(ROOT + sep)) ? file : null
}

export async function handleWeb(req, res) {
  const path = (req.url ?? '/').split('?')[0]
  const requested = safePath(path)
  if (requested === null) { res.writeHead(403, { 'content-type': MIME['.json'] }); res.end('{"error":"forbidden"}'); return }

  // 目录 → index.html；SPA 回退也走同一常量相对路径，再统一过 inRoot。
  let relForFile
  try {
    const st = await stat(requested)
    relForFile = st.isDirectory() ? join(relative(ROOT, requested), 'index.html') : relative(ROOT, requested)
  } catch {
    relForFile = 'index.html' // SPA 回退：未知路径交给前端
  }
  const file = inRoot(safePath('/' + relForFile.split(/[\\/]+/).join('/')))
  if (file === null) { res.writeHead(403, { 'content-type': MIME['.json'] }); res.end('{"error":"forbidden"}'); return }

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
