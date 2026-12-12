#!/usr/bin/env node
/**
 * 阶段 7 · 撤销成员 token。
 *
 *   npm run token:revoke -- --token=v1.xxxx
 *   MH_REVOCATIONS_FILE=config/revocations.json npm run token:revoke -- --token=...
 *
 * 文件里**只存 token 的 SHA-256 哈希**，绝不存明文；输出也不回显 token。
 * 服务重启或 SIGHUP 时由 examples/daemon.mjs 加载；当前运行中的进程需重载才生效。
 */
import { loadDotEnv } from './pg-connect.mjs'
import { revocationList, tokenDigest } from '../build/src/runtime/identity-ops.js'

loadDotEnv()

const argv = process.argv.slice(2)
const tokenArg = argv.find((a) => a.startsWith('--token='))
const file = process.env.MH_REVOCATIONS_FILE || 'config/revocations.json'
const checkOnly = argv.includes('--check')

if (!tokenArg) {
  console.error('用法：npm run token:revoke -- --token=<token>')
  console.error('      npm run token:revoke -- --token=<token> --check   # 只查是否已撤销')
  process.exit(2)
}
const token = tokenArg.slice('--token='.length).trim()
if (!token) { console.error('token 为空'); process.exit(2) }

const list = revocationList({ path: file })

if (checkOnly) {
  console.log(JSON.stringify({ step: 'check', revoked: list.isRevoked(token), size: list.size(), file }, null, 2))
} else {
  const digest = list.revoke(token)
  list.save()
  // 不打印 token 本身，也不打印完整哈希（避免可用于关联）
  console.log(JSON.stringify({
    step: 'revoke', ok: true, file,
    digest_prefix: digest.slice(0, 12),
    total_revoked: list.size(),
    note: '只存哈希，不存明文；运行中的服务需 SIGHUP / 重启加载',
  }, null, 2))
}
