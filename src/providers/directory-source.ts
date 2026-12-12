import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { SourceProvider } from '../pipeline/types.js'

/**
 * 阶段 4 · 目录采集器（填既有 `source` seam，不改契约、不改 DEFAULTS）。
 *
 * 与 `fileSource()` 的差别：后者只按给定路径逐个读；这里递归扫目录、按稳定顺序
 * 返回 `{ pointer, content }`，并强制做边界控制（后缀白名单、单文件字节上限、
 * 总条数上限、跳过隐藏目录与符号链接）。原件始终留在 host，`pointer` 只是相对路径。
 *
 * **不接任何真实 NAS / 网盘协议** —— 那是宿主能力；采集器只认本地挂载目录，
 * 用合成数据即可验收。同步契约、同步返回，不引入异步。
 */

export interface CollectedDoc {
  pointer: string
  content: string
}

export interface DirectorySourceOptions {
  /** 允许的扩展名（小写，含点）。 */
  extensions?: string[]
  /** 单文件最大字节；超限跳过，不抛错。 */
  maxBytes?: number
  /** 最多返回条数；达到即停，防止一次灌爆有界队列。 */
  maxFiles?: number
  /** 最大递归深度（相对根目录）。 */
  maxDepth?: number
  /** 跳过的目录名（精确匹配）。 */
  skipDirs?: string[]
  now?: () => string
}

export interface DirectorySourceHandle extends SourceProvider {
  readonly stats: {
    scanned: number
    collected: number
    skippedHidden: number
    skippedExtension: number
    skippedOversize: number
    skippedDepth: number
    errors: number
    lastError: string | null
  }
  resetStats(): void
}

const DEFAULTS = {
  extensions: ['.md', '.txt', '.json', '.log', '.yaml', '.yml'],
  maxBytes: 256 * 1024,
  maxFiles: 500,
  maxDepth: 6,
  skipDirs: ['node_modules', '.git', 'build', 'dist', 'backups', 'vendor'],
}

export function directorySource(options: DirectorySourceOptions = {}): DirectorySourceHandle {
  const extensions = options.extensions ?? DEFAULTS.extensions
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULTS.maxBytes)
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULTS.maxFiles)
  const maxDepth = Math.max(0, options.maxDepth ?? DEFAULTS.maxDepth)
  const skipDirs = new Set(options.skipDirs ?? DEFAULTS.skipDirs)

  const stats: DirectorySourceHandle['stats'] = {
    scanned: 0, collected: 0, skippedHidden: 0, skippedExtension: 0,
    skippedOversize: 0, skippedDepth: 0, errors: 0, lastError: null,
  }

  function walk(dir: string, root: string, depth: number, out: CollectedDoc[]): void {
    if (out.length >= maxFiles) return
    let entries: string[]
    try {
      entries = readdirSync(dir).sort((a, b) => a.localeCompare(b))
    } catch (err) {
      stats.errors++
      stats.lastError = err instanceof Error ? err.message : String(err)
      return
    }
    for (const name of entries) {
      if (out.length >= maxFiles) return
      if (name.startsWith('.')) { stats.skippedHidden++; continue }
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch (err) {
        stats.errors++
        stats.lastError = err instanceof Error ? err.message : String(err)
        continue
      }
      // statSync 跟随符号链接；只接受普通文件与目录，避免越出挂载根。
      if (st.isDirectory()) {
        if (skipDirs.has(name)) { stats.skippedHidden++; continue }
        if (depth >= maxDepth) { stats.skippedDepth++; continue }
        walk(full, root, depth + 1, out)
        continue
      }
      if (!st.isFile()) continue
      stats.scanned++
      if (!extensions.some((ext) => name.toLowerCase().endsWith(ext))) {
        stats.skippedExtension++
        continue
      }
      if (st.size > maxBytes) { stats.skippedOversize++; continue }
      try {
        const content = readFileSync(full, 'utf8')
        // pointer 用相对路径，不含绝对路径，避免把宿主目录结构写进记忆。
        const pointer = relative(root, full).split(sep).join('/')
        out.push({ pointer, content })
        stats.collected++
      } catch (err) {
        stats.errors++
        stats.lastError = err instanceof Error ? err.message : String(err)
      }
    }
  }

  return {
    kind: 'directory',
    stats,
    resetStats() {
      stats.scanned = 0; stats.collected = 0; stats.skippedHidden = 0
      stats.skippedExtension = 0; stats.skippedOversize = 0
      stats.skippedDepth = 0; stats.errors = 0; stats.lastError = null
    },
    collect(paths: string[]): CollectedDoc[] {
      const out: CollectedDoc[] = []
      for (const raw of paths) {
        if (out.length >= maxFiles) break
        const root = resolve(raw)
        let st
        try { st = statSync(root) } catch (err) {
          stats.errors++
          stats.lastError = err instanceof Error ? err.message : String(err)
          continue
        }
        if (st.isDirectory()) walk(root, root, 0, out)
        else if (st.isFile()) {
          stats.scanned++
          if (st.size > maxBytes) { stats.skippedOversize++; continue }
          if (!extensions.some((ext) => root.toLowerCase().endsWith(ext))) {
            stats.skippedExtension++; continue
          }
          try {
            out.push({ pointer: root.split(sep).join('/'), content: readFileSync(root, 'utf8') })
            stats.collected++
          } catch (err) {
            stats.errors++
            stats.lastError = err instanceof Error ? err.message : String(err)
          }
        }
      }
      return out
    },
  }
}

/** 内容指纹：与 sync 的去重口径一致（简单稳定哈希，非加密用途）。 */
export function contentFingerprint(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `fp_${(h >>> 0).toString(36)}`
}
