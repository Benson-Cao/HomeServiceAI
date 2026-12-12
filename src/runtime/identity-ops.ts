import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { IdentityGate, Identity, MemberDirectory } from './identity.js'

/**
 * 阶段 7 · 身份运维层（不改 `identity.ts`、不改 token 格式、不新增契约字段）。
 *
 * 把 ④ 的自签 HMAC token 补上三件生产必需能力：
 *   - **撤销清单**：按 token 的 SHA-256 存哈希，绝不存明文；包装既有 gate，
 *     `authenticate()` 先查撤销再委托原实现 → 原 19 项身份测试零改动全绿。
 *   - **目录热加载**：SIGHUP / 手动 reload 时重读成员目录，不重启服务。
 *   - **设备绑定检查**：设备必须同时出现在可信列表与成员允许列表里。
 *
 * 诚实边界：**未接 OAuth / SSO / 外部 IdP，也没有设备证书**。token 仍是自签
 * HMAC，secret 仍是本地配置。接真实 IdP 属于换 `identity` 输入源，仍是 A 档，
 * 但要新增部署配置，不在本刀范围。
 */

export function tokenDigest(token: string): string {
  return createHash('sha256').update(token.trim(), 'utf8').digest('hex')
}

export interface RevocationList {
  revoke(token: string): string
  isRevoked(token: string): boolean
  size(): number
  entries(): string[]
  load(): number
  save(): void
  readonly stats: { revocations: number; lastReload: string | null }
}

export interface RevocationOptions {
  /** 持久化文件；不传则纯内存（测试用）。 */
  path?: string
  /** 初始哈希列表。 */
  initial?: string[]
  now?: () => string
}

export function revocationList(options: RevocationOptions = {}): RevocationList {
  const now = options.now ?? (() => new Date().toISOString())
  const digests = new Set<string>(options.initial ?? [])
  const stats = { revocations: 0, lastReload: null as string | null }

  function load(): number {
    if (!options.path || !existsSync(options.path)) return 0
    try {
      const raw: unknown = JSON.parse(readFileSync(options.path, 'utf8'))
      const list = Array.isArray(raw)
        ? raw
        : (raw && typeof raw === 'object' && Array.isArray((raw as { revoked?: unknown }).revoked)
          ? (raw as { revoked: unknown[] }).revoked : [])
      let n = 0
      for (const x of list) {
        if (typeof x === 'string' && /^[a-f0-9]{64}$/i.test(x)) { digests.add(x.toLowerCase()); n++ }
      }
      stats.lastReload = now()
      return n
    } catch {
      // 文件损坏时保持当前内存集合，不静默清空（fail-closed）
      return 0
    }
  }

  function save(): void {
    if (!options.path) return
    writeFileSync(options.path, `${JSON.stringify({ revoked: [...digests].sort() }, null, 2)}\n`, 'utf8')
  }

  load()

  return {
    stats,
    load, save,
    revoke(token: string): string {
      const d = tokenDigest(token)
      if (!digests.has(d)) { digests.add(d); stats.revocations++ }
      return d
    },
    isRevoked(token: string): boolean {
      if (!token) return false
      return digests.has(tokenDigest(token))
    },
    size(): number { return digests.size },
    entries(): string[] { return [...digests].sort() },
  }
}

/** 包装既有 IdentityGate：撤销优先，其余行为完全委托（零回归）。 */
export function withRevocations(gate: IdentityGate, list: RevocationList): IdentityGate {
  return {
    enabled: true,
    authenticate(authorization: string | undefined): Identity | null {
      if (!authorization || !authorization.startsWith('Bearer ')) return null
      const token = authorization.slice(7).trim()
      if (list.isRevoked(token)) return null
      return gate.authenticate(authorization)
    },
  }
}

export interface ReloadableDirectory {
  current(): MemberDirectory
  reload(): MemberDirectory
  readonly stats: { reloads: number; failures: number; lastError: string | null; lastReload: string | null }
}

/** 目录热加载：读失败时保留上一次成功值，绝不静默变成空目录（fail-closed）。 */
export function reloadableDirectory(
  load: () => MemberDirectory,
  options: { now?: () => string } = {},
): ReloadableDirectory {
  const now = options.now ?? (() => new Date().toISOString())
  const stats = { reloads: 0, failures: 0, lastError: null as string | null, lastReload: null as string | null }
  let dir = load()
  stats.lastReload = now()
  return {
    current(): MemberDirectory { return dir },
    reload(): MemberDirectory {
      try {
        dir = load()
        stats.reloads++
        stats.lastError = null
        stats.lastReload = now()
      } catch (err) {
        stats.failures++
        stats.lastError = err instanceof Error ? err.message : String(err)
      }
      return dir
    },
    stats,
  }
}

export interface DeviceBindingOptions {
  /** 全局可信设备集合。 */
  trustedDevices: ReadonlySet<string>
  /** 成员允许的设备列表（按 principal 索引）。 */
  memberDevices?: ReadonlyMap<string, ReadonlySet<string>>
  /** 是否要求「全局可信 ∩ 成员允许」同时成立。 */
  requireBoth?: boolean
}

/** 设备维度独立判定，可单独验收；认证层与策略层各判一次。 */
export function deviceAllowed(device: string, principal: string, options: DeviceBindingOptions): boolean {
  const globallyTrusted = options.trustedDevices.has(device)
  const allowed = options.memberDevices?.get(principal)
  const memberAllows = !allowed || allowed.size === 0 || allowed.has(device)
  return options.requireBoth === false
    ? globallyTrusted || memberAllows
    : globallyTrusted && memberAllows
}
