# 阶段 4–8 · 采集 / 前端 / MCP / 身份运维 / 运维闭环（A 档填充）

> 状态：**代码与离线验收已完成**（`verify` **174/174**，新增 26 项专项）。
> 基线不变：`CONTRACT_VERSION` 仍 `1.2.0`，架构图 v1.2、ADR（5 条）、`seams/`、`src/scenes/`、`src/kernel/`、`bindings.ts` DEFAULTS、A/B 两份 profile、`seam-registry.json` **全部未动**。
> **真跑边界**：沙盒无 Docker daemon、无真 PG / 真 embedding 端点、`api.deepseek.com` 出口受限；容器端到端、真模型真调、真实并发压测仍需你本机。

## 阶段 4 · 目录采集器

| 件 | 作用 |
|---|---|
| `src/providers/directory-source.ts` | `directorySource()` 填既有 `source` seam：递归扫 `.md/.txt/.json/.log/.yaml/.yml`，稳定排序、`pointer` 用**相对路径**（不把宿主目录结构写进记忆），后缀白名单 / 单文件字节上限 / 总条数上限 / 递归深度 / 隐藏与 `node_modules` 跳过；`contentFingerprint()` 供 sync 去重 |
| `scripts/collect.mjs` | 外环：`collect → sync 指纹去重 → retain → 背压观测`。`--mock` 完全离线（内置装配，只覆盖 `source`/`sync` 两个 seam）；不带 `--mock` 才打 daemon REST |
| `examples/fixtures/notes/` | 合成笔记（含一条重复规则，验去重口径） |

```bash
npm run collect -- --mock                       # 离线全链路
npm run collect -- --dir /path/to/notes --url http://127.0.0.1:8080
```

**不改 DEFAULTS**：默认仍是 `inlineSource()`；目录采集只在显式装配或 `collect` 外环里生效。原件留在 host，只写 `raw_pointer`。

## 阶段 5 · 薄前端三屏

- `web/index.html`：单文件、零依赖、零构建。三屏（写入 / 召回 / 审计状态），只 `fetch` 既有 REST；**显式端点白名单**，token 存 `localStorage`，页面明确告知「202 ≠ visible」
- `scripts/serve-web.mjs`：零依赖静态服务，`npm run serve:web` → `http://127.0.0.1:5173`。MIME 白名单 + `no-store` + 路径穿越防护 + SPA 回退
- 前端不持有、不转发任何凭据；**不引用底盘任何内部模块**

> 安全加固（本轮抓到）：`/%2e%2e/%2e%2e/etc/passwd` 经 `normalize` 后仍落在 `web/` 内，会被静默回落到 index。现**显式拒绝任何 `..` 段**，返回 403。

## 阶段 6 · 真 MCP 端点

- `scripts/mcp-server.mjs`：**stdio JSON-RPC 2.0**，`initialize` / `ping` / `tools/list` / `tools/call` / `resources/list` / `prompts/list`；4 个工具 `memory_health / memory_retain / memory_recall / memory_reflect`
- 全部**转发到既有 daemon REST 端点**，鉴权、ABAC、defense、审计仍走 L2 执行点；不绕过内核、不新增 seam、不改契约
- `scripts/smoke-mcp.mjs`：离线驱动完整往返 + 错误码 + 行协议 + 批量请求
- 契约层早有 `mcpAgentAdapter()`；这一刀把「请求包装」变成真监听端点

```bash
npm run smoke:mcp                                # 离线自检
MH_HTTP_URL=http://127.0.0.1:8080 node scripts/mcp-server.mjs
```

⚠️ 是 **stdio** 端点（本地 Agent / 编辑器用），不是 HTTP/SSE MCP；要远程 MCP 需另加传输层，属新增部署配置，**A 档但未在本刀**。

## 阶段 7 · 身份运维

| 件 | 作用 |
|---|---|
| `src/runtime/identity-ops.ts`（新） | `revocationList`（**只存 token 的 SHA-256 哈希**）／`withRevocations`（包装既有 gate，撤销优先、其余完全委托 → 原 19 项身份测试零改动全绿）／`reloadableDirectory`（读失败保留上一次成功值，fail-closed）／`deviceAllowed`（全局可信 ∩ 成员允许） |
| `scripts/token-revoke.mjs` | `npm run token:revoke -- --token=...`，文件不含明文、输出不回显 token |
| `examples/daemon.mjs` | 启动加载撤销清单；**SIGHUP 热加载成员目录 + 撤销清单**，原地替换同一 Map 引用，gate 无需重建 |

```bash
npm run token:revoke -- --token=v1.xxx
kill -HUP $(cat pid)     # 热加载，不重启
```

**诚实边界**：仍是自签 HMAC token + 本地 secret。**未接 OAuth / SSO / 外部 IdP，没有设备证书**。接真实 IdP 是换 `identity` 输入源（仍 A 档），但需新增部署配置，不在本刀范围。

## 阶段 8 · 运维三件套

| 件 | 作用 |
|---|---|
| `src/runtime/ops.ts`（新） | `createRateLimiter`（固定窗口，按 `principal\|path`，超限 429 + `Retry-After`）／`createCostBudget`（聚合真模型 token，超预算**停止发网络、降级为离线确定性**）／`createMetrics`（P50/P95/P99、错误率、Prometheus 文本） |
| `src/runtime/daemon.ts` | 可选注入 `ops`：**不传时配额极宽松**，④ 的行为完全不变。新增 `GET /metrics`（JSON 或 `Accept: text/plain` 的 Prometheus 文本）、`/health` 带运维摘要、`/retain` 与 `/reflect` 受预算约束 |
| `scripts/bench-sla.mjs` | `npm run bench:sla -- --mock --n=200` 测 `accepted→visible` P95／吞吐／背压；真模式打 daemon 量 202 往返 |

```bash
curl -s -H 'Accept: text/plain' http://127.0.0.1:8080/metrics
npm run bench:sla -- --mock --n=200
```

## 分步检查（每步落地即验）

| 步 | 检查 |
|---|---|
| 1 | tsc strict 编译 PASS；**148 项旧回归全绿**（新增文件不碰 DEFAULTS） |
| 2 | 37 个 `.mjs` 语法全过；7 个新脚本实跑 PASS |
| 3 | 专项首轮 **22/26** → 抓到 4 个问题，逐个修后 26/26；全量 **174/174** |
| 4 | 四处禁用词表补齐 → 48/48 相关测试全绿 |
| 5 | 内核违例注入 FAIL→还原 PASS；场景插件静态纯度四处注入精确 FAIL |
| 6 | 全 CRLF 模拟 Windows checkout → 174/174 + `dump:tree` rc=0 |
| 7 | `npm pack` 新文件全可见；从 zip 解压态 174/174 + smoke；凭据精确扫描 0 |

### 抓到的 4 个问题（2 个产品 / 2 个检查编排）

1. **产品·安全**：静态服务对编码穿越 `%2e%2e` 只靠 `normalize` 兜底，会静默回落到 index → 改为显式拒绝 `..` 段
2. **产品·目录采集**：`maxFiles` 达上限即 return，导致后续「后缀/超限」统计不发生 —— 这是**上限语义**，不是缺陷；把专项拆成「边界统计」与「硬截断」两条独立用例
3. **编排**：测试 ① 把 300 字节的 `big.md` 当成「默认超限」，但默认上限是 256KB → 改预期
4. **编排**：用 `fetch` 测编码穿越会被客户端先规范化，服务端收不到原始路径 → 改为直调 `handleWeb`

还有几处**检查编排自身**的问题，按「汇总输出本身也要检查」的纪律如实记录：

- bash 循环把 `"scripts/x.mjs --mock"` 整串当成一个路径 → `MODULE_NOT_FOUND`，重跑才成立
- `node --test` 输出的是 spec 格式（`ℹ tests N`）而非 TAP（`# tests N`），用 `grep '^#'` 会得到空结果 —— **「grep 没匹配」不等于「没跑过」**
- 违例注入的还原用了 `shutil.copy2`，当前沙盒对 `copystat` 返回 EPERM；虽然内容已写回，仍显式改用 `write_bytes` 并复验字节一致、内核纯度 PASS、六处静态纯度 74/74
- CRLF 副本同样因 `copytree` 的 `copystat` EPERM 整体失败，改为 `os.walk + copyfile` 后才跑出 174/174 + `dump:tree` rc=0
- **本轮 `docker` 不在 PATH**，`compose config -q` 返回 127，未验证；compose 文件本刀未改，上一轮曾 PASS。不冒充本轮通过
- 交付前从 zip 解压态复验时，`unzip` 因无法写文件时间戳返回 **rc=1**（EPERM warning），`&&` 链条直接断掉，后续 `node --test` 从未执行，却打印了一串 `rc=1`。改为忽略解压退出码、显式断言关键文件存在、再逐条独立跑，才拿到 **174/174 + 5 个 smoke + dry-run 全绿**
- 另一次核验把关键词写成 `docker 不在 PATH`，而文档里是 `` `docker` 不在 PATH ``（带反引号），判定误报「未落盘」；实读源与 zip 逐字一致，是**核验词写错**，不是内容缺失

**「rc≠0」不等于「产品挂了」；「核验没命中」也不等于「内容不存在」。**

## A 档自查

| 落点 | 判定 |
|---|---|
| `src/providers/` `src/runtime/` `web/` `scripts/` `tests/` `docs/` `examples/` `.env.example` `package.json` | ✅ A 档填充 |
| `src/profiles/bindings.ts` DEFAULTS / `profile-a.ts` / `profile-b.ts` | ✅ **未改动** |
| `seams/*.ts` `*.schema.json` | ✅ **未改动**（无新契约字段） |
| `src/scenes/` `src/kernel/` | ✅ **未改动**，四处静态纯度断言守护 |
| `seam-registry.json` | ✅ **未改动**（32 seam，零新增） |
| `CONTRACT_VERSION` / package version / 架构图 v1.2 / ADR | ✅ 仍 1.2.0 / 未动 |

## 真跑 / 发版：仍需你本机

1. **推代码**：`npm run push:deferred -- --dry-run --yes` → `--yes`，以线上为父叠一个提交，不 force、不动 tag / Release / protection
2. **真环境**：`db:backup → migrate:embedding → smoke:embedding`、`smoke:phase3`（真模型）、`docker compose up -d` 容器端到端、备份**恢复演练**
3. **真并发**：`bench:sla --n=200 --url=...` 测 202 往返；`GET /metrics` 看服务端 P95
4. **真身份**：填 `MH_IDENTITY_SECRET` + 成员目录，用 `token:issue` 签 token，`token:revoke` 验撤销
5. **发版**：双平台 CI 绿 → `v1.2.1` tag / Release（按 `docs/RELEASE.md`）；**不要重打 `v1.2.0`**

> 沙盒 `github.com` Git 通道 403、无写凭据 → 以上全部未代做。

## 明确未做（不算本版欠账）

单文件安装包 / Go·Rust（**C 档**，ADR-006 唯一触发条件）、OpenViking / Home Assistant（已排除）、HTTP/SSE MCP、OAuth/SSO/设备证书、真实采集源协议（CalDAV / 网盘 / 穿戴）、多实例水平扩展（L0 内存镜像仍是单写进程）。
