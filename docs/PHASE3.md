# 阶段 3 · 真语义抽取 + 真归纳（A 档填充）

> 状态：**代码与离线验收已完成**（当时 `verify` 148/148；阶段 4–8 后为 174/174，专项 19 项保持全绿）。真实模型真调需你本机执行 —— 沙盒 `api.deepseek.com` 出口受限，真调只在 `smoke:phase3` 显式运行时发生。
> 基线：`CONTRACT_VERSION` 仍 `1.2.0`，架构图 v1.2、ADR（5 条）、`seams/`、`src/scenes/`、`src/kernel/`、`bindings.ts` DEFAULTS、A/B 两份 profile、`seam-registry.json` **全部未动**。

## 这一刀解决什么

之前 `extractor` 是 `sentenceExtractor()`（按 `。；\n` 分句）、`precompute` 是「`facts.join('；').slice(0, 240)`」截断拼接，加上向量是哈希 —— **「语义」其实是假的**。阶段 3 把这两处换成真模型结果，同时保住「换 provider 零改动」：

- `retain` 的 `facts` 来自真模型抽取的结构化断言，不是分句
- `precompute` 的 `mental_model` 是压缩后的一句归纳，不是 240 字截断
- 失败 / 未预取 / 解析为空 **一律降级回分句或保留 baseline**，绝不抛穿内核、绝不在同步路径发网络

## 同步契约阻抗怎么桥接的

`ExtractorProvider.extract(text): string[]` 是**同步**契约，HTTP 是异步的。沿用 ② / 阶段 2 / L0 已验证的同构桥接：

```
异步外环 prepare(text)  ──真调 LLM──▶  按文本缓存的事实数组
                                          │
同步内核 retain() ─▶ extractor.extract(text) ─┘ 取真结果；无结果则降级分句
```

`precompute` 同理，但场景插件的 `precomputeInternal()` **一行未改**：外环先调 `service.precompute()` 让它产出 baseline，再对 `visible && mental_model` 且未被真归纳过的记录逐条真归纳、覆写 `mental_model`。

**这是刻意的**：把真归纳做成外环，而不是改 `src/scenes/`，才能证明「换 provider 不改场景代码」。代价是场景插件内部单独调用时仍产出 baseline；REST `/precompute` 与显式外环才拿到真归纳 —— 与 ② 的 `reflectWithModel` 完全同一套纪律。

## 新增 / 改动

| 文件 | 作用 |
|---|---|
| `src/providers/semantic-extractor.ts`（新） | `parseFactList` 稳健解析（JSON 数组 → 内嵌数组 → 编号/bullet 行；去重、限条数、限长度）；`llmSemanticExtractor` = `ExtractorProvider` + `prepare()` + 按文本缓存 + 分句降级 + `stats` |
| `src/providers/semantic-summarizer.ts`（新） | `cleanSummary`/`buildSummarizePrompt`；`llmSemanticSummarizer` 真归纳，失败不抛、错误可观测 |
| `src/runtime/phase3-gateway.ts`（新） | `semanticProfile()`（只覆盖 `extractor` seam）、`retainWithSemanticFacts()`、`precomputeWithModel()`、`createSemanticPrecompute()`（WeakSet 长期去重） |
| `src/runtime/daemon.ts` | 可选 `semantic` 组件：`/retain` 预取真事实、`/precompute` 返回 `{ precomputed, refined, fallback, stats }`；**不传时响应形状与 ④ 完全一致** |
| `examples/daemon.mjs` | 配了真模型时默认启用阶段 3（`MH_SEMANTIC=0` 可关），复用同一个 `llm` 实例，不新增密钥/端点 |
| `scripts/smoke-phase3.mjs`（新） | `--mock` 离线全链路 / 真模型真调 / 本地网关；无 key 时 SKIP exit 2 |
| `tests/phase3-semantic.test.mjs`（新） | 19 项专项：解析健壮性、降级纪律、同步零网络、外环覆写、daemon 接入、静态纯度 |
| 三处禁用词表 | `provider-swap` / `acceptance ⓙ` / `phase2 Ⓜ` 补齐阶段 3 实现名 |

## 失败降级纪律（机器约束，不是提醒）

| 情形 | 行为 |
|---|---|
| `complete()` 抛错 / 超时 | `prepare()` **不抛**，`ok=false`，错误进 `stats.lastError`；`extract()` 走分句 |
| 模型返回 `[]` / 空串 / 无法解析出事实 | 同样 `ok=false`，缓存不写，降级分句 |
| 未调用 `prepare()` | `extract()` 直接分句，`stats.fallbacks++`，`requests` 不变 |
| 归纳失败 | `mental_model` 保留 baseline（截断版），`fallback++`，记录仍 `visible` |
| 同步路径 | **绝不发网络、绝不抛错**；返回的数组是副本，外部改动不污染缓存 |

> 解析缺陷已固化为回归：`[]` 曾被按行兜底当成事实字符串 `"[]"`，现改为「JSON 数组解析成功（含空数组）即不再按行兜底」。见专项 ④ / ⑨。

## 怎么用

```bash
# 离线（不需要任何密钥）
npm run smoke:phase3 -- --mock

# 本机真调（复用 ② 的 key；key 只放本地 .env）
cp .env.example .env        # 填 DEEPSEEK_API_KEY，DEEPSEEK_MODEL 建议按 /models 实读回填
npm run smoke:phase3
npm run smoke:phase3 -- --local     # 本地 Ollama / vLLM / LM Studio

# 常驻服务：配了真模型即自动启用；MH_SEMANTIC=0 关闭
docker compose up -d
curl -s -X POST http://127.0.0.1:8080/precompute -H 'Content-Type: application/json' -d '{}'
# → { "precomputed": 0, "refined": 1, "fallback": 0, "stats": {...} }
```

`/precompute` 响应保留 `precomputed` 字段兼容 ④；`refined` 是被真归纳覆写的条数，`fallback` 是失败保留 baseline 的条数。

**成本提醒**：开启后每次 `/retain` 真调一次抽取、每条新记录预计算时真调一次归纳。`createSemanticPrecompute` 用 `WeakSet` 按记录对象去重，同一条不会重复烧钱；`MH_SEMANTIC=0` 或干脆不配真模型即可完全回退到离线确定性行为。

## A 档自查（`git diff` 落点）

| 落点 | 判定 |
|---|---|
| `src/providers/` `src/runtime/` `examples/` `scripts/` `tests/` `docs/` `.env.example` `package.json` | ✅ A 档填充 |
| `src/profiles/bindings.ts` DEFAULTS / `profile-a.ts` / `profile-b.ts` | ✅ **未改动**，默认仍是 `sentenceExtractor` |
| `seams/*.ts` `*.schema.json` | ✅ **未改动**（无新字段；`mental_model` 早就是可选字符串） |
| `src/scenes/` `src/kernel/` | ✅ **未改动**，场景插件只认 `extractor` seam id |
| `seam-registry.json` | ✅ **未改动**（不新增 seam） |
| `CONTRACT_VERSION` / `package.json version` | ✅ 仍 `1.2.0` |
| 架构图 v1.2 / `docs/ADR.md` | ✅ 未改动 |

> 判据照 `CONTRACTS.md`：填既有 seam 是 A 档。把「事实类型 / 归纳置信度」升格成 `seams/*.ts` 字段 → **B 档 1.3.0**；改字段语义 / 推翻 ADR → **C 档，停，先写 ADR**。

## 真跑边界（诚实）

- 沙盒 `api.deepseek.com` 返回 `403 policy_default_denied`（环境策略拦截，不是 401），**真模型真调未在此验证**；离线由 19 项专项 + `smoke --mock` 覆盖
- 真模型的抽取质量取决于提示词与型号，返回的 JSON 可能不合规 —— 组件按降级处理，**不保证每条都能抽出事实**
- 沙盒无 Docker daemon → 常驻容器端到端未在此验证；`daemon.test` 与阶段 3 专项用的是 mock PG client
- 单写进程仍是 L0 内存镜像：`daemon` 跑着时别用 `l0-cli` 写；**不要调 `app.dispose()`**

## 后续阶段

**阶段 4–8 已完成**（见 `docs/PHASE4-8.md`）：目录采集、薄前端三屏、stdio MCP 端点、撤销清单/目录热加载/设备绑定、限流/成本预算/指标与 `GET /metrics`。契约、场景插件、A/B 全部未动，`verify` 174/174。

仍未做：HTTP/SSE MCP、OAuth/SSO/设备证书、真实采集源协议、Reflect 多轮归纳、SQL ANN 与真语义抽取的联合压测、多实例水平扩展。
