#!/usr/bin/env node
/**
 * 阶段 2 维度迁移（运维动作，不进 verify / CI）。
 *
 *   npm run migrate:embedding -- --mock                    离线自检，不连 PG
 *   npm run db:backup -- backups/pre-phase2.sql.gz        先备份（必须）
 *   MH_BACKUP_PATH=backups/pre-phase2.sql.gz npm run migrate:embedding
 *
 * 两条机器约束（不是自觉）：
 *   1. 真跑前必须有非空备份文件，且由 MH_BACKUP_PATH 显式指认 —— 否则 REFUSE；
 *   2. 迁移文件必须与 migrationSql(dim) 逐字一致 —— env 改了维度却没改文件，直接拒绝，
 *      杜绝「文件写 1536、代码按 768 装配」的静默降质。
 *
 * 幂等且不删除：旧维度向量置 NULL，行 / dim / quantization_version / contract_version
 * 全部保留，供 recall 拒检与 quarantined() 观测。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, loadDotEnv, resolveDsn, connectPg } from './pg-connect.mjs'
import { migrationSql, MIGRATION_TARGET_DIM } from '../build/src/providers/pgvector.js'

const args = process.argv.slice(2)
const mock = args.includes('--mock')
const dimArg = args.find((a) => a.startsWith('--dim='))
loadDotEnv()
const dim = dimArg
  ? Number(dimArg.slice('--dim='.length))
  : Number(process.env.MH_EMBEDDING_DIM || MIGRATION_TARGET_DIM)
const file = join(ROOT, 'docker/migrations/002-embedding-dim.sql')
const lf = (s) => s.replace(/\r\n/g, '\n')

if (!Number.isInteger(dim) || dim < 1 || dim > 16000) {
  console.error(`[migrate] FAIL · 非法目标维度 ${dim}`)
  process.exit(1)
}

let sql
try {
  sql = lf(readFileSync(file, 'utf8'))
} catch (err) {
  console.error(`[migrate] FAIL · 读不到迁移文件 ${file}：${err.message}`)
  process.exit(1)
}

if (sql !== lf(migrationSql(dim))) {
  console.error(`[migrate] REFUSE · 迁移文件与 --dim=${dim} / MH_EMBEDDING_DIM 不一致。`)
  console.error('  改维度时请同步修改 docker/migrations/002-embedding-dim.sql 里的数字，再重跑。')
  process.exit(1)
}
console.log(`[migrate] 文件校验 PASS · 目标 vector(${dim}) · 不含 DELETE`)

if (mock) {
  console.log('[migrate] MOCK · 不连 PG。真跑会强制校验备份。将执行：')
  console.log(sql.trimEnd())
  process.exit(0)
}

const backup = process.env.MH_BACKUP_PATH
if (!backup || !existsSync(backup) || !statSync(backup).isFile() || statSync(backup).size === 0) {
  console.error('[migrate] REFUSE · 未找到有效备份。')
  console.error('  先执行：npm run db:backup -- backups/pre-phase2.sql.gz')
  console.error('  再执行：MH_BACKUP_PATH=backups/pre-phase2.sql.gz npm run migrate:embedding')
  process.exit(1)
}
console.log(`[migrate] 备份已确认 · ${backup}（${statSync(backup).size} bytes）`)

let client
try {
  client = await connectPg(resolveDsn())
  // 无参数 → simple query protocol，允许多语句；三条语句全部幂等。
  await client.query(sql)
  console.log(`[migrate] OK · vector(${dim}) + HNSW 索引就绪；旧维度向量置 NULL（行未删除）`)
} catch (err) {
  console.error(`[migrate] FAIL · ${err.message}`)
  console.error('  如需回滚：npm run db:restore -- <上面的备份文件>')
  process.exitCode = 1
} finally {
  if (client) await client.end()
}
