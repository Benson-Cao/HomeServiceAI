# Changelog

所有版本都遵循 `CONTRACTS.md` 的 A/B/C 变更分档。`CONTRACT_VERSION` 自 v1.2.0 起未变 —— 下表全部是 **A 档填充既有 seam**，未动契约字段、架构图 v1.2、ADR（**5 条**：001/002/003/004/006）。

---

## 阶段 4–8 · 采集 / 前端 / MCP / 身份运维 / 运维闭环（A 档，未升 CONTRACT_VERSION）

> 详细设计与真跑边界见 `docs/PHASE4-8.md`。`verify` **174/174**（148 + 26 项专项）。

- **④ 采集**：`directorySource()` 递归扫目录（后缀 / 字节 / 条数 / 深度 / 隐藏目录边界），`pointer` 只用相对路径；`collect.mjs` 外环 `collect → sync 指纹去重 → retain → 背压`，`--mock` 全离线；合成笔记夹具
- **⑤ 前端**：`web/index.html` 单文件零依赖三屏（写入 / 召回 / 审计状态），显式 REST 端点白名单、token 存 localStorage；`serve-web.mjs` 零依赖静态服务 + 路径穿越防护
- **⑥ MCP**：`mcp-server.mjs` **stdio JSON-RPC 2.0**（`initialize` / `tools/list` / `tools/call` …），4 个工具全部转发既有 daemon 端点，**不绕过内核**；`smoke-mcp.mjs` 离线全往返
- **⑦ 身份运维**：`identity-ops.ts` = 撤销清单（只存 token SHA-256 哈希）/ `withRevocations` 包装既有 gate（原 19 项零改动全绿）/ `reloadableDirectory`（失败保留旧值）/ `deviceAllowed` 双维度；`token:revoke` + SIGHUP 热加载
- **⑧ 运维**：`ops.ts` = 限流（429 + Retry-After）/ 成本预算（超预算**停止发网络、降级离线**）/ 指标（P50·P95·P99 + Prometheus）；daemon 可选注入 `ops`，新增 `GET /metrics`、`/health` 摘要，**不传时行为与 ④ 完全一致**；`bench-sla.mjs` 压测 `accepted→visible`
- 抓到并修掉一个真实安全缺陷：静态服务对 `/%2e%2e/...` 只靠 `normalize` 兜底会静默回落到 index → 显式拒绝 `..` 段
- 四处禁用词表补齐；新增 26 项专项守护采集边界、前端零耦合、MCP 错误码、撤销/热加载、限流/预算/指标

**未改**：`seams/` `src/scenes/` `src/kernel/` `bindings.ts` DEFAULTS / A/B profile / `seam-registry.json` / `CONTRACT_VERSION`（仍 1.2.0）/ 架构图 v1.2 / ADR。
**真跑边界**：沙盒无 Docker daemon、无真 PG / embedding 端点、云 API 出口受限 → 容器端到端、真模型真调、真实并发压测、push、发版全部留给你本机。
**明确未做**：HTTP/SSE MCP、OAuth/SSO/设备证书、真实采集源协议、多实例水平扩展（L0 内存镜像仍单写进程）。

---

## 阶段 3 · 真语义抽取 + 真归纳（A 档，未升 CONTRACT_VERSION）

> 详细设计与降级纪律见 `docs/PHASE3.md`。`verify` **148/148**（129 + 19 项专项）。

- `llmSemanticExtractor` 填既有 `extractor` seam：`prepare()` 异步真调 → 按文本缓存 → 同步 `extract()` 取真事实；**失败 / 解析为空 / 未预取一律降级回分句**
- `parseFactList` 稳健解析：JSON 数组 → 内嵌数组（容忍解释性前缀）→ 编号/bullet 行；去重、限条数、限长度
- `llmSemanticSummarizer` 把 `mental_model` 从「`facts.join('；').slice(0,240)`」换成真归纳；**失败保留 baseline**，记录仍 `visible`
- `phase3-gateway.ts`：`semanticProfile()` 只覆盖 `extractor` seam；`retainWithSemanticFacts()`、`precomputeWithModel()`、`createSemanticPrecompute()`（WeakSet 长期去重）
- 场景插件 `precomputeInternal()` **一行未改** —— 真归纳做成外环，与 ② 的 `reflectWithModel` 同一套纪律
- `daemon` 可选 `semantic` 组件：`/retain` 预取真事实、`/precompute` 返回 `{ precomputed, refined, fallback, stats }`；**不传时响应形状与 ④ 完全一致**
- `examples/daemon.mjs` 配了真模型即默认启用（`MH_SEMANTIC=0` 关闭），复用同一个 `llm` 实例，不新增密钥 / 端点
- `scripts/smoke-phase3.mjs`：`--mock` 离线 / 云 API / 本地网关；无 key SKIP exit 2，不进 `verify` / CI
- 抓到并修掉一个真实解析缺陷：`[]`（模型返回空数组）曾被按行兜底当成事实字符串 `"[]"` → 改为「JSON 数组解析成功即不再按行兜底」，专项 ④ / ⑨ 固化
- 三处禁用词表补齐；新增专项 ⑰ 静态证明场景插件零阶段 3 实现名

**未改**：`seams/` `src/scenes/` `src/kernel/` `bindings.ts` DEFAULTS / A/B profile / `seam-registry.json` / `CONTRACT_VERSION`（仍 1.2.0）/ 架构图 v1.2 / ADR。
**真跑边界**：沙盒 `api.deepseek.com` 403、无 Docker daemon → 真模型真调与容器端到端留给你本机。

---

## 阶段 2 · 真 Embedding 维度 + SQL ANN（A 档，未升 CONTRACT_VERSION）

> 详细部署与分档自查见 `docs/PHASE2.md`。`verify` **129/129**（116 + 13 项专项）。

- `realEmbedder`（可注入同步 encoder）+ `localProjectionEncoder`（离线形状替身，不宣称语义）；`createHttpEmbeddingEncoder` 用 `prepare()` → 同步槽桥接 HTTP，超时 / 429 退避 / 失败不抛穿内核
- `pgAnnRetriever` 填 `retriever.semantic` 第三实现：参数化 `ANN_SEARCH_SQL`（`<=>` 余弦 + HNSW），WHERE 按 `dim` / `quantization_version` / `contract_version` 过滤
- `pgvector.ts` 新增 `embeddingSchemaSql(dim)` / `migrationSql(dim)` / `MIGRATION_TARGET_DIM=1536`；**默认 `EMBEDDING_DIM=16` 与 `SCHEMA_SQL` 逐字不变**
- `createL0Stack(client, { dim, quantizationVersion })` 可注入；不传时与 v1.2.0 完全一致
- `docker/migrations/002-embedding-dim.sql` 幂等迁移：**只把旧维度向量置 NULL，绝不 DELETE**，行 / dim / 量化版本 / 契约版本全保留
- `scripts/migrate-embedding-dim.mjs` 两条机器约束：真跑前必须有非空备份、文件维度必须与 env 一致；`scripts/smoke-embedding.mjs --mock` 离线全链路
- ⓘ 第一次在**持久化层**真检验：旧 dim / NULL 向量被 SQL 与 provenance 双重拒检、`quarantined()` 可观测、记录仍 `visible`（隔离 ≠ 删除）
- 两处禁用词表补齐；`provider-swap` / `acceptance ⓙ` / 新增 Ⓜ 静态证明场景插件零实现名

**未改**：`seams/` `src/scenes/` `src/kernel/` `bindings.ts` DEFAULTS / A/B profile / `seam-registry.json` / `CONTRACT_VERSION`（仍 1.2.0）/ 架构图 v1.2 / ADR。
**真跑边界**：沙盒无 Docker daemon、无 embedding 端点 → 真实迁移与真模型向量调用留给你本机。

---

## v1.2.0（已发布 tag）

> 发布动作见 `docs/RELEASE.md`。基线：架构图 v1.2 · ADR v1.3 · `CONTRACT_VERSION = 1.2.0`。

### ④ 身份与审计持久化
- `principal` 不再信任请求体自报，改由 HMAC 签名成员 token（`v1.payload.sig`）的 `sub` 派生
- 目录驱动 ABAC：角色 / bank 敏感度·属主 / 设备可信度 / UTC 时间窗（支持跨午夜），执行点仍在 L2 `isolation-policy`
- `pgAudit()` 填 `audit` seam，worker tick 批量落 `memory_audit_log`；`content`/`query`/`token` 一律脱敏，审计不含记忆正文
- 新增 `npm run token:issue`（`--list` / 按成员×设备签发）、`npm run audit:recent`、`npm run smoke:daemon -- --identity`、`config/members.example.json`
- 兼容共享 `MH_HTTP_TOKEN`，但与 `MH_IDENTITY_SECRET` 互斥；两者都空则仅可信内网无鉴权

### ③ 常驻 REST 服务与后台 worker
- 原生 `node:http` 常驻 10 个端点；`app` 改 `restart: unless-stopped`，加 healthcheck
- `createWorkerLoop()` 单并发 tick = `drain()` + `flush()`（records + audit），`retain` 返回 **202 Accepted**，`accepted→visible` 成为真实可测 SLA
- 优雅关停（SIGTERM/SIGINT）：最后一次落库 → 关闭监听 → 关闭 PG；**不调用 `app.dispose()`**（那是插件卸载语义，会归档记录）
- 单写进程约束：daemon 运行时不得再跑 `l0-cli` 写容器

### ② 真模型 provider
- `openAiCompatibleLlm()` 填 `llm` seam：`fetch` + `AbortController` 超时、429 尊重 `Retry-After` 退避、协议错误不抛穿内核、`usage` 可观测
- 云 API / 本地网关**双通道平级**，无默认通道；默认 profile 不发网络
- 同步契约阻抗：`prepare()` 异步真调 → 同步槽 → `reflect()` 原样消费；场景插件零改动
- `npm run smoke:llm`（先列 `/models` 再真调）、`--local` 模式；真调用不进 `verify` / CI

### L0 自托管持久化
- 多阶段 `Dockerfile` + `docker compose`（db 常驻 PG16+pgvector，app 常驻）+ 命名卷 + healthcheck
- `pgvectorStorage` / `pgVectorIndex` 填 `storage` + `vector` seam；内存镜像 + flush 全量 diff 桥接同步契约与异步 PG
- `memory_records`（三时间戳 / 7 字段溯源 / 状态机）、`memory_embeddings`（`vector(16)` + 量化版本，静默降质拦截）
- `npm run db:backup` / `db:restore`（`--clean --if-exists` / `ON_ERROR_STOP=1`）、`smoke:stack --mock`、`docker compose config -q`

### CI Windows 换行符修复（v1.2.0 收尾）
- 根因：GitHub Windows runner `core.autocrlf=true` 把 checkout 文本转 CRLF；`docker/initdb/01-schema.sql` 变 CRLF，而 tsc 产物里的 `SCHEMA_SQL` 模板字符串规范化为 LF，两个「DDL 逐字一致」断言失败 → `npm run verify` exit 1，`dump-tree` 被跳过。Linux runner 与解压 zip 的本地目录都是 LF，所以本地三种 Node 版本均无法复现。
- 治本：新增 `.gitattributes`（`* text=auto eol=lf`），让所有平台 checkout 保持 LF。
- 治标：两个断言在比较前用 `s.replace(/\r\n/g, '\n')` 归一化，防御未来没有 `.gitattributes` 的环境。
- 同时把 `package.json` 的 `test` 同步为 `node --test`（Windows 下 `node --test tests/` 会被当成模块路径报 `MODULE_NOT_FOUND`）。两个缺陷独立，必须都修。
- 验证：`git archive` 构造的无 `build/` 精确 checkout，在**全 CRLF（105 文件）**下稳定复现 `114/116`；应用修复后 `116/116` + `dump:tree` 全过。

### V0.8 评审回归修复
- Windows 兼容：`fileURLToPath` 路径、纯 JS `tsc.js` 入口、`build/` 不提交 + 六个 pre 钩子
- 三个真实逻辑缺陷：defense `/g` 正则 `lastIndex` 残留漏检、`resumableSync` 断点续传空壳、consolidator 判重口径不一致
- ⓗ 测试与真实 UTC 时钟解耦；CI 增加 `windows-latest` matrix，并修了 YAML flow mapping 与 glob 不展开两处新缺陷

### V0.7 全栈闭环
- `seam-registry.json` 32 个 seam 全部 `implemented`，V0.5 桩整体退役
- 四路检索（semantic / bm25 / graph / temporal）+ 声明式 `CHANNEL_WEIGHTS` RRF 融合 + ranker / reranker
- 增量同步：水位线 / 指纹去重 / 断点续传 / lag 可观测；端侧只缓冲不裁决
- 冲突与过期治理：相同断言证据累积不覆盖、矛盾裁决归档落败方、`valid_from~valid_to` + freshness 归档待审、**永不物理删除**
- Reflect、心智模型预计算、ABAC 四维、defense 脱敏、外围接入（source / agent-adapter / ui / transport / ocr）

### 契约与内核（更早）
- 10 份 JSON Schema + TS 类型，单一版本源 `CONTRACT_VERSION = 1.2.0`
- L1 微内核五件事：生命周期 / 声明式依赖（缺失 PENDING 不崩）/ 类型化事件总线 / `ctx` 逆序回收 / 契约版本 + 强制鉴权（fail-closed）
- 三道机器约束：schema 版本一致、内核破功静态检查、`换 provider 零改动` 静态断言
- 技术债 TD-001 消除：TS 编译链补齐，版本源来自编译产物

---

## 分档提示（给后续贡献者）

| 你想改什么 | 档 | 动作 |
|---|---|---|
| 加真实 provider / 采集器 / 前端 / SQL ANN | **A** | 直接改 `src/providers/` 等，`npm run verify` 过一遍 |
| 新增 seam / 新增可选字段 / 新增 profile | **B** | MINOR → `1.3.0`，跑通换 provider 测试，改 registry |
| 删字段 / 改字段语义 / 推翻决策 / 单文件安装包 | **C** | MAJOR → 必须新 ADR + 升版本 + 同步改架构图版本号 |

**ADR-004「切忌在 V0.5 铺开」是排期纪律，不是契约冻结。**
