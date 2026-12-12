# 阶段 2 · 真 Embedding 维度 + SQL ANN（A 档填充）

> 状态：**代码与离线验收已完成**（当时 `verify` 129/129；阶段 3 后为 148/148）。真实 PG 迁移与真 embedding 端点调用需你本机执行 —— 沙盒无 Docker daemon、无 embedding 服务，`api.github.com` / 云 API 出口受限。
> 基线：tag `v1.2.0`（`5f18012`）。**本阶段不动 `CONTRACT_VERSION`、不动架构图 v1.2、不新开 ADR、不动 `seams/`、不动 `src/scenes/`、不改 A/B 两份 profile。**

## 这一刀解决什么

`memory_embeddings` 之前虽已落库，但向量是 **16 维哈希**、四路检索全在内存跑，**没有用 SQL ANN** —— 「语义」其实是假的。阶段 2 把维度、编码器、检索引擎都变成可替换的真实现，并第一次在**持久化层**真检验验收项 ⓘ：换 `embedding_dim` / `quantization_version` 后旧向量被隔离拒检且可观测。

## 新增 / 改动

| 文件 | 作用 |
|---|---|
| `src/providers/embedder.ts`（追加） | `realEmbedder`（可注入同步 encoder，进 provenance）、`localProjectionEncoder`（离线确定性替身，明确不宣称语义） |
| `src/providers/embedding-http.ts`（新） | 异步 `prepare()` → 同步槽；超时 / 429 退避 / 失败不抛穿内核；端点由部署注入，**不写死云厂商 embedding 端点** |
| `src/providers/pg-ann.ts`（新） | `retriever.semantic` 的第三实现：参数化 `ANN_SEARCH_SQL`，`<=>` 余弦 + HNSW，WHERE 按 dim/量化版本/契约版本过滤 |
| `src/runtime/phase2-gateway.ts`（新） | `annProfile()` + `retainWithEmbedding()` / `recallWithAnn()` 外环；沿用 `llm-gateway` 同构桥接 |
| `src/providers/pgvector.ts` | `embeddingSchemaSql(dim)`、`migrationSql(dim)`、`ANN_SEARCH_SQL`、`MIGRATION_TARGET_DIM=1536`；`EMBEDDING_DIM=16` 与 `SCHEMA_SQL` 默认**逐字不变** |
| `src/runtime/l0-stack.ts` | `createL0Stack(client, { dim, quantizationVersion })`；不传时与 v1.2.0 行为完全一致 |
| `scripts/mock-pg.mjs` | 兼容任意维度 DDL + 离线 ANN 分支（与真实 WHERE 同构） |
| `docker/migrations/002-embedding-dim.sql` | `migrationSql(1536)` 的逐字快照，幂等 |
| `scripts/migrate-embedding-dim.mjs` | **备份前置 + 维度一致性**两条机器约束 |
| `scripts/smoke-embedding.mjs` | `--mock` 离线全链路；真跑需 env |
| `tests/phase2-embedding.test.mjs` | 13 项专项；`provider-swap` / `acceptance ⓙ` 禁用词表同步补齐 |

## 推上线（与下面部署独立）

线上 `main` = `5f18012` = tag `v1.2.0` = Release 附件，三方对齐。本刀只以它为父**叠一个替换提交**：不动 tag、不动 Release 附件、不动 branch protection、不动 `CONTRACT_VERSION`。

```bash
npm run push:deferred -- --dry-run --yes   # 离线假远端预演（fast-forward + 幽灵文件删除）
npm run push:deferred -- --yes             # 真实推送，凭据走本机 git credential helper
git ls-remote https://github.com/Benson-Cao/HomeServiceAI.git refs/heads/main
```

脚本不读任何 token、不 `--force`；两条历史无关时 clone 线上再整体复制，让 git 自己 stage 删除。

⚠️ **`db:backup` 是 `migrate:embedding` 的硬前置，不是 push 的前置**。推代码不触碰任何运行中的数据库实例，所以「先推代码」与「先本机真验迁移」互不阻塞；想先验再推也完全可以。

预演里的假远端是刻意造的**导入基线**（含 `OLD_RESIDUE.md`、`build/stale-compiled.js` 等幽灵文件），所以 dry-run 的「新增 / 修改 / 删除」数字与真实推送不同 —— **判据是父提交 `5f18012` + fast-forward + `ls-remote` 回读一致，不是数字相等**。

推完等 `ubuntu-latest` / `windows-latest` 双绿；如需发版再打 `v1.2.1`（`v1.2.0` 已发布，不重打）。

## 部署顺序（你本机，严格按序）

```bash
# 0. 确认起点干净
npm run verify                     # 174/174（阶段 8 后）

# 1. 先备份 —— 迁移脚本会强制校验，不备份直接 REFUSE
npm run db:backup -- backups/pre-phase2.sql.gz

# 2. 离线预演（不连 PG）
npm run migrate:embedding -- --mock

# 3. 真迁移（文件与 env 维度不一致会 REFUSE）
MH_EMBEDDING_DIM=1536 \
MH_BACKUP_PATH=backups/pre-phase2.sql.gz \
npm run migrate:embedding

# 4. 离线全链路自检
npm run smoke:embedding -- --mock

# 5. 真 embedding 端点 + 真 PG（需本地 .env）
#    MH_PG_DSN / MH_EMBEDDING_ENDPOINT / MH_EMBEDDING_MODEL / MH_EMBEDDING_DIM
npm run smoke:embedding
```

`.env` 新增变量见 `.env.example`。**密钥只放本地 `.env`，不进仓库、不进日志、不进 CI Secrets。**

回滚：`npm run db:restore -- backups/pre-phase2.sql.gz`。

## 迁移语义（关键纪律）

```sql
UPDATE memory_embeddings SET embedding = NULL WHERE dim IS DISTINCT FROM 1536;
ALTER TABLE memory_embeddings ALTER COLUMN embedding TYPE vector(1536);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_ann
  ON memory_embeddings USING hnsw (embedding vector_cosine_ops);
```

- **绝不 `DELETE` / `TRUNCATE` / `DROP`**。旧向量只置 NULL，行、`dim`、`quantization_version`、`contract_version` 全保留
- 旧记忆在 `recall` 时由**两道闸**拒检：① `ANN_SEARCH_SQL` 的 `WHERE e.dim = $2 AND e.quantization_version = $3`；② 场景插件的 provenance 比对并发 `memory.vector.quarantined` 事件
- `pgVectorIndex.quarantined()` 与 `RecallResult.quarantined` 提供可观测；记录 `state` 仍是 `visible`（**隔离 ≠ 删除**，证据链完整）

## 同步契约阻抗怎么桥接的

`EmbedderProvider.embed()` 与 `RetrieverProvider.search()` 都是**同步**的，HTTP / PG 是异步的。沿用 ② 与 L0 已验证的同构桥接：

- HTTP：`prepare(text)` 真发网络 → 按文本缓存 → `encodeSync()` 同步取
- PG ANN：`prepare(queryVector, bankId, k)` 真发 SQL → 结果进同步槽 → `search()` 从槽取并按场景插件的 `records` 再过滤
- 失败一律**不抛穿内核**：返回空列表 / 降级到确定性投影，错误留在 `stats.lastError`

`src/scenes/memory-scene.ts` **一行未改**，`CHANNEL_WEIGHTS` 不动，四路融合仍按声明式权重。

## A 档自查（`git diff` 落点）

| 落点 | 判定 |
|---|---|
| `src/providers/` `src/runtime/` `scripts/` `tests/` `docker/migrations/` `docs/` | ✅ A 档填充 |
| `src/profiles/bindings.ts` DEFAULTS / `profile-a.ts` / `profile-b.ts` | ✅ **未改动** |
| `seams/*.ts` `*.schema.json` | ✅ **未改动**（维度是代码常量 `MIGRATION_TARGET_DIM`，不是契约字段） |
| `src/scenes/` `src/kernel/` | ✅ **未改动** |
| `seam-registry.json` | ✅ **未改动**（seam 清单与状态都没变） |
| `CONTRACT_VERSION` / `package.json version` | ✅ 仍 `1.2.0` |
| 架构图 v1.2 / `docs/ADR.md` | ✅ 未改动（ADR 头部「适用 v1.1 图 + V0.5 切片」按冻结纪律保留，已在消费方 `docs/BASELINE-CORRECTIONS.md` 登记） |

> 判据照 `CONTRACTS.md`：填既有 seam 是 A 档。若把 `dim` 升格成 `seams/*.ts` 字段 → **B 档 1.3.0**；改字段语义 / 推翻 ADR → **C 档，停，先写 ADR**。
> 唯一触发 C 档的仍是「无 Node runtime 的单文件安装包」（ADR-006）。

## 真跑边界（诚实）

- 沙盒**无 Docker daemon** → 真实 PG 迁移、HNSW 索引创建、ANN 性能未在此验证；离线由 13 项专项 + `smoke --mock` 覆盖
- 沙盒**无 embedding 端点** → 真模型向量未在此调用；`localProjectionEncoder` 明确只是形状替身，不宣称语义
- `docker/migrations/002-embedding-dim.sql` 硬编码 1536。换维度时**必须同步改文件数字**，否则迁移脚本直接 REFUSE（这是机器约束，不是提醒）
- HNSW 索引需要 pgvector ≥ 0.5；compose 用的 `pgvector/pgvector:pg16` 满足
- L0 仍是**单写进程**（内存镜像在进程内）：daemon 跑着时别用 `l0-cli` 写；**不要调 `app.dispose()`**，那是插件卸载语义，会把记录标成归档待审

## 后续阶段

**阶段 3 已完成**（见 `docs/PHASE3.md`）：`extractor` 接真模型抽事实、`precompute` 换真归纳，失败降级回分句 / 保留 baseline。契约、`seams/`、场景插件、A/B 全部未动。

**阶段 3–8 均已完成**（见 `docs/PHASE3.md`、`docs/PHASE4-8.md`）：真语义抽取/归纳、目录采集、薄前端、stdio MCP、身份运维、限流/预算/指标。契约、场景插件、A/B 全部未动，`verify` 174/174。

剩余：真实环境端到端（真 PG / 真模型 / 容器 / 并发压测）、HTTP/SSE MCP、OAuth/SSO、真实采集源协议、联合压测。
