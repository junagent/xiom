---
name: gateway-architect
description: XIOM 桌面端本地大模型路由网关的架构护栏。修改 gateway.mjs、gateway-anthropic.mjs、routing*.mjs、usage.mjs、diagnostics.mjs、main.mjs、renderer 或 scripts/patch-*.mjs 之前必读；每次提交前按验收门禁自检。
---

# gateway-architect — XIOM 架构红线与验收门禁

## 一、六条架构红线（绝对禁止违反）

1. **状态与配置严格隔离**：上游账号池引擎（dsh-xdpool / relay）运行时会整体覆写上游主配置（`xdpool.json` 等）。壳层新增的开关、密钥、主题、客户端接入配置、路由设置一律写入独立 sidecar JSON（如 `xiom-settings.json`、`xiom-routing.json`、`xiom-clients.json`），不得写回上游主配置；新增持久化文件必须登记进 `snapshot.mjs` 的 `defaultFiles`（或 main.mjs 的快照清单），纳入滚动快照与一键回滚。
2. **零缓冲流式透传与资源防泄漏**：`/v1/chat/completions`、`/v1/responses`、`/v1/messages` 的 `stream:true` 路径必须首帧即透传，不做整段缓冲。下游 `res` 触发 `close` 且未 `writableEnded` 时，必须立即 `destroy` 上游请求与上游响应、`state.stats.aborted++`、释放渠道并发槽位（`enterChannelSlot` 的 `release` 幂等）与总并发（`enterFlight`）。禁止无上限的字符串/数组累积：`MAX_REPLY_BYTES`（默认 64 MiB，`XIOM_GATEWAY_MAX_REPLY_MB`）、`MAX_SSE_BUFFER`（8 MiB）、`MAX_BODY_BYTES`（默认 32 MiB，`XIOM_GATEWAY_MAX_BODY_MB`）必须覆盖流式折叠、非流式聚合、错误体缓冲、别名 attempt 非流式聚合全部路径。
3. **成本与预算防御底线**：虚拟意图别名 `xiom/auto|coding|fast|cheap|subscription|free` 的所有分支中，「付费兜底默认关闭」（`allowPaidFallback !== true` 时付费候选一律跳过并记 `paid_fallback_disabled`）、「未知价格模型默认拦截」（`unknownPricePolicy === 'block'` 或缺省时记 `price_unknown`）绝对成立；单次上限（`maxCostPerRequest`）在 `planAliasCandidates` 过滤，单日上限（`maxCostPerDay`，global / perKey / perAlias 三层取最严）在 `executeAlias` 以 `dailyReservations` 预占并在 `finally` 释放，二者都必须在发起任何上游请求前完成。错误码映射保持：`no_candidate`/`quota_unavailable`/`risk_excluded`/`all_cooling_down`/`alias_disabled` 503，`budget_exceeded`/`price_unknown` 403。
4. **跨平台构建与补丁幂等性**：`scripts/patch-*.mjs` 对上游依赖源码的裁剪/修补必须幂等——重复执行不报错、不重复插入（插入前检测标记或已存在片段）。任何依赖或文件清单变动必须同步 `scripts/checksums.mjs` 的打包清单、`scripts/make-notices.mjs` / `THIRD-PARTY-NOTICES.txt` 与 `package.json` 的 `build.files`。`npm run lint` 的 `scripts/check-source.mjs` 必须保持全绿（全部 `.mjs` 可解析、打包清单与文档版本一致）。
5. **零重型外部依赖**：主进程与网关只使用 Node 内置模块；禁止引入原生编译依赖（node-gyp / 预编译二进制）或外部数据库。新增能力优先纯 ESM 单文件模块 + `node:test`。
6. **隐私与凭据安全底线**：日志轮转（`logging.mjs`）与脱敏诊断包（`diagnostics.mjs` 的 `scrubText`/`maskValue`/`maskDeep`/`shortenPath`）必须对所有密钥、令牌（`sk-`、`sk-ant-`、Bearer、`xiom_` 主密钥、上游 key）与本机用户目录路径（`C:\\Users\\<name>`、`/home/<name>`、`/Users/<name>`）执行掩码替换；磁盘只保存密钥哈希（`keyIdHash` → `kh_<12hex>`），任何报告、账本 `routeTrace`、诊断文本不得出现明文 key。`shapeRouteTrace` 白名单之外的字段一律丢弃。

## 二、核心模块职责边界

| 模块 | 职责 | 不得越界做的事 |
| --- | --- | --- |
| `gateway.mjs` | HTTP 入口 `createGateway`、限流/并发槽位、渠道熔断与模型冷却、SSE 折叠 `createSseFold`、`proxy`/`chatOnce`/`chatStream`、意图别名执行 `executeAlias`、`/v1/models`、`probe` | 不读写上游主配置；不直接操作磁盘（经 `options` 注入） |
| `gateway-anthropic.mjs` | Anthropic Messages ⇄ OpenAI Chat 双向翻译（请求、非流式响应、流式事件状态机） | 不持有隐藏闭包状态，依赖全部由 `createAnthropicTranslator(deps)` 注入 |
| `tool-calls.mjs` | `mergeFragment` 累积式/增量式参数合并、`createToolCallTracker` 按 id/index 识别并行工具调用 | 无 I/O、无全局状态 |
| `sse.mjs` | 公共 SSE 事件解析：CRLF/CR 归一、多行 `data:` 拼接、注释行与截断行容忍、事件块切分 | 纯函数/纯状态机，不感知 HTTP |
| `routing.mjs` / `routing-config.mjs` | 别名解析、候选打分 `scoreCandidates`、`planAliasCandidates` 护栏过滤与跳过原因、`routing.json` 归一与护栏默认值 | 默认护栏不得放宽：付费兜底默认关、未知价格默认拦 |
| `prices.mjs` | 内置价格表、`normalizePrice`、`estimateCost`/`actualCost`、价格过期标记 | 缺失价格返回 `null` 而非 0 |
| `channel-health.mjs` | 渠道健康度、验证等级/新鲜度、审计导出、安全态势 | 纯计算 |
| `usage.mjs` | 用量账本 JSONL、`shapeRouteTrace` 白名单、成本汇总、`scrubLedgerText` | 只落盘哈希与白名单字段 |
| `snapshot.mjs` | 滚动快照与一键回滚（含 sidecar 文件） | 新持久化文件必须登记 |
| `diagnostics.mjs` | 诊断包 zip、脱敏 `scrubText`/`maskDeep`、`readmeText`、AI 友好排查报告 `troubleshootReport` | 输出前必须脱敏 |
| `clients.mjs` | 主流客户端配置生成、时间戳备份 + 合并写入 + 一键还原（可写：Claude Code、Codex CLI、Aider、OpenCode、Continue；只读片段：Cline / Roo Code 带本机扩展检测、Cursor、Cherry Studio、Open WebUI）。`managedByUs` 判断文件是否已被接管：已接管不重复备份，还原优先恢复干净备份，其次移除标记块/接管键 | 只写用户主目录下目标配置文件，写前必须备份用户原文件；原文件损坏或无法安全合并时拒绝写入；不触碰上游主配置 |
| `sse.mjs` | 公共 SSE 解析（多行 data、CRLF、截断末帧、8 MiB 缓冲上限） | 流式透传的唯一解析入口 |
| `routing.mjs` / `retry-policy.mjs` | 意图路由候选打分与 `SKIP` 原因码常量；重试/熔断判定 | `SKIP` 值即 `x-xiom-route-summary` 与 `INTENT-ROUTING.md` 契约，改枚举必须三处同步 |
| `main.mjs` | Electron 主进程、UI 后端 `/xiom/*` 路由、sidecar 读写、调用 `createGateway` | 不把壳层配置写进上游主配置 |
| `renderer/app.js`、`index.html` | 管理界面：模型目录、用量账本、快照列表（长列表分页/增量渲染）、错误人话翻译并保留原始 `error.code` | 不吞掉后端错误码 |
| `scripts/patch-*.mjs` | 打包前对上游依赖的源码补丁 | 必须幂等 |

## 三、强制验收门禁（每个阶段完成后依次执行）

```powershell
cd C:\Users\16400\Documents\xiom
node scripts/check-source.mjs        # 源码语法 + 打包清单 + 文档版本一致性
node --test test/*.test.mjs          # 无网契约测试全集（node:test，禁止外网/真实账号）
node scripts/scan-secrets.mjs        # 受版本控制文件凭据扫描
node build-renderer.mjs              # 前端资源构建
```

- 四条命令零报错、零新增警告才算过关；`npm run verify` 等价于前三条。
- 新增/修改测试必须离线可跑，使用 `test/channel-stub.mjs`、`test/stub-relay.mjs` 等本地替身。
- 任何涉及 `attemptChat`/`proxy`/`chatStream` 的改动，必须同时验证：下游断开后上游被中止且 `channelInFlight`/`inFlight` 归零。
- 交付前对照本文件逐条自检六条红线，并在交付报告中列出对应证据。

## 四、常见回归点（历史缺陷）

- `attemptChat` 非流式聚合曾无 `MAX_REPLY_BYTES` 上限 → 已补；任何新的聚合循环都必须带上限。
- `upstreamErrorText` 曾只解析两层嵌套错误 → 现为深度有界递归提取（对象/数组/多层 `error.error.message`）。
- Anthropic 响应 `usage` 曾漏 `cache_read_input_tokens` / `cache_creation_input_tokens` → 必须从 OpenAI `prompt_tokens_details.cached_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens` 映射。
- 响应头只暴露 `x-xiom-selected-*` 三个字段不足以解释决策 → 新增 ASCII `x-xiom-route-summary`，账本 `routeTrace.routeSummary` 保存中文决策说明。
- `shapeRouteTrace` 是隐私边界：新增字段必须先在这里登记白名单，否则不会入账本。
