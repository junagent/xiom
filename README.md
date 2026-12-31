# XIOM Desktop

[![CI](https://github.com/junagent/xiom/actions/workflows/ci.yml/badge.svg)](https://github.com/junagent/xiom/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-416D08.svg)](LICENSE) [![Release](https://img.shields.io/github/v/release/junagent/xiom?color=416D08)](https://github.com/junagent/xiom/releases/latest)

<!-- EN-SUMMARY -->
<details open>
<summary><b>English summary</b> (the rest of this README is in Chinese)</summary>

**XIOM** is a Windows desktop app that turns the model access you already have — accounts you are signed into, plus API keys you paste in — into one local **OpenAI / Anthropic-compatible endpoint** at `http://127.0.0.1:8326/v1`.

Point any client that accepts a custom base URL at it (Cherry Studio, Cline, Cursor, Claude Code, Open WebUI, your own scripts). It handles per-channel rate limiting by rotating accounts, circuit-breaks dead channels, and keeps a per-call usage ledger.

- **Local only.** The gateway binds to loopback. Nothing is proxied through us, and there is no account to create.
- **Free tier is not crippled.** Unlimited use, no time limit. Pro is a single buyout (¥49 / ~$7 equivalent, lifetime license with 12 months of updates) that only lifts scale limits: routes per chain, upstream count, concurrent keys, LAN sharing, ledger retention.
- **Offline license.** Pro is an Ed25519-signed string you paste in. Verification happens on your machine with a bundled public key — no activation server that can be shut down.
- **One-click client setup.** Nine clients are covered. Claude Code, Codex CLI, Aider, OpenCode and Continue are written for you — timestamped backup of the old file first, atomic replace, idempotent marker block, and a one-click revert. Cline / Roo Code (with local extension detection), Cursor, Cherry Studio and Open WebUI get ready-to-paste config or env templates.
- **Troubleshooting a stranger can read.** The diagnostics zip now ships `troubleshoot.md`: the eight self-checks, recent breaker events and a scrubbed config summary in plain text, safe to paste into an issue or hand to an AI.

### How XIOM differs from other gateways

| | **XIOM Desktop** | LiteLLM | One-API | APP_1xy / new-api class (online relay panels) |
| --- | --- | --- | --- | --- |
| **Deployment** | Windows desktop exe, double-click, loopback only | Self-hosted Python proxy (server / container) | Self-hosted Go service + database | Operated service or self-hosted web panel |
| **Accounts already signed in on this PC** | Core feature: aggregates the local logged-in account pool | No — credentials must be supplied | No — upstream keys must be supplied | No |
| **Client setup** | 9 clients: 4 written safely (backup + atomic replace + revert), 5 get templates | YAML config; each client configured by hand | Web console; clients configured by hand | Web console; clients configured by hand |
| **Intent routing & cost guardrails** | 6 virtual models; paid fallback off by default; unknown-price models blocked; per-request and per-day budgets checked before any upstream call | Configurable router and budgets, defined in server config | Quotas and billing configured on the server | Billing handled by the platform |
| **License / telemetry** | Ed25519 offline buyout; no activation server; no telemetry | Open-source core + paid enterprise tier | Open-source, self-hosted | Per operator |
| **Best fit** | One person on one Windows PC | Teams with servers and ops staff | Teams with servers and ops staff | Users who want a hosted relay |

```bash
# 30-second check once it is running
curl http://127.0.0.1:8326/v1/models -H "Authorization: Bearer <your-master-key>"
```

**Quick verification:** run `npm run verify` (source gate + offline test suite + secret scan) or see [出问题怎么办](#出问题怎么办) for the built-in self-check and diagnostics bundle. **Troubleshooting:** [troubleshooting guide](https://junagent.github.io/xiom/guide/troubleshooting/) · [troubleshoot.md in the diagnostics zip](#出问题怎么办) · [INTENT-ROUTING.md](INTENT-ROUTING.md).

**Download:** [latest release](https://github.com/junagent/xiom/releases/latest) (Windows installer or portable exe) · **Site:** [junagent.github.io/xiom](https://junagent.github.io/xiom/) · **Guides:** [configuration](https://junagent.github.io/xiom/guide/)

> The installer is unsigned, so Windows SmartScreen will warn about an unknown publisher. Compare `SHA256SUMS.txt` from the release, or build it yourself with `npm run dist`.

</details>

**[下载最新版本](https://github.com/junagent/xiom/releases/latest)** · **[官网 / 介绍页](https://junagent.github.io/xiom/)** · [功能与边界说明](XIOM-功能与边界.md) · **[先白用 14 天](https://junagent.github.io/xiom/buy/#trial)** · **[购买 Pro](https://junagent.github.io/xiom/buy/)** · **[配置指南](https://junagent.github.io/xiom/guide/)** · [购买与激活](购买与激活.md) · [更新记录](CHANGELOG.md)

**把你在各家平台上能用的模型，变成一个本机的 OpenAI / Anthropic 兼容端点。**

XIOM 是一个 Windows 桌面应用：它把本机已登录的账号和你自己配的 API Key 汇成一张模型表，
然后在 `http://127.0.0.1:8326/v1` 上对外提供 Chat Completions、Responses、Anthropic Messages 三种协议 —— 
任何支持自定义 baseURL 的客户端（Cherry Studio、Cline、Claude Code、Open WebUI、自写脚本）都能直接接进来，
限流自动换号、死渠道自动熔断、用量逐次记账。

![主界面](docs/shots/main-dark.png)

## 三分钟跑起来

1. **装**：下 `XIOM Setup <版本>.exe`（安装版）或 `XIOM-Portable-<版本>.exe`（免安装，数据跟着 exe 走，放 U 盘也能用）。
> **装的时候 Windows 弹「未知发布者」？** 这是正常的：安装包没有买商业代码签名证书（个人项目负担不起），所以 Windows 会对无签名 exe 一律提示。点「更多信息」→「仍要运行」。不放心就用 [SHA256SUMS.txt](https://github.com/junagent/xiom/releases/latest) 比对哈希，或者直接从源码 `npm run dist` 自己打一个。

2. **给模型来源**，两条路随便走一条，也可以都走：
   - **自带账号**：左侧「登录通道」→ 选一家厂商扫码/网页登录 → 回「账号池」点「刷新」，模型就出来了。
   - **自带 API Key**：顶栏「上游」→「添加」→ 填别名 + baseURL + Key（例如别名 `openai`、地址 `https://api.openai.com/v1`）→ 模型形如 `openai/gpt-4o-mini`。
3. **拿密钥**：顶栏「网关」页生成/查看主密钥。
4. **自我确认**：顶栏「自检」八项全绿即通。哪项红，那行右边就有按钮带你去修。
5. **接客户端**：顶栏「网关」→「客户端配置」里选你的客户端，点「写入配置」即可 —— 写之前会按时间戳备份原文件，写坏了能点「还原」。覆盖 9 款：Claude Code、Codex CLI、Aider、OpenCode、Continue 可直接写入（Continue 自动选 `~/.continue/config.yaml` 或 `config.json` 并保留你已有的模型）；Cline / Roo Code（自动检测本机编辑器扩展）、Cursor、Cherry Studio、Open WebUI 给出可复制的配置或环境变量模板。也可以手填下面的环境变量（密钥换成本机主密钥）：

```bash
# OpenAI Chat Completions / Responses
export OPENAI_BASE_URL=http://127.0.0.1:8326/v1
export OPENAI_API_KEY=<XIOM 主密钥>

# Anthropic Messages（Claude Code、Cline 的 anthropic 模式）
export ANTHROPIC_BASE_URL=http://127.0.0.1:8326
export ANTHROPIC_API_KEY=<XIOM 主密钥>
```

```bash
# 30 秒验证
curl http://127.0.0.1:8326/v1/models -H "Authorization: Bearer <密钥>"
curl http://127.0.0.1:8326/v1/chat/completions \
  -H "Authorization: Bearer <密钥>" -H "content-type: application/json" \
  -d '{"model":"<模型名>","messages":[{"role":"user","content":"说句话"}]}'
```

**模型名怎么写**：账号池的模型带渠道前缀（`trae:deepseek-v4`），直连上游的模型是 `别名/模型`（`openai/gpt-4o-mini`）。
不知道有哪些？`GET /v1/models` 会把两边一起列出来。

## 出问题怎么办

1. 顶栏「自检」—— 八项直接告诉你卡在哪（账号来源、网关、端口、密钥、账号池、通用上游、模型目录、授权）。
2. 还不行就点「自检」面板里的**诊断包**：桌面上得到一个脱敏 zip（配置、日志、自检结果；密钥只留前 4 后 4 位，
   路径里的用户名换成 `<home>`）。压缩包根目录里的 `troubleshoot.md` 是给 AI 和人看的结构化排查报告：八项自检状态、
   最近熔断事件、脱敏配置摘要，直接贴进 issue 或对话即可，维护者不用再问你十个问题。

![自检与诊断包](docs/shots/selfcheck.png)

## 它做什么

| 能力 | 说明 |
| --- | --- |
| 账号池 | 自动发现本机已登录的 WorkBuddy / CodeArts 等账号，多账号容错（429 冷却换号） |
| 登录通道 | 目录收录 24 家厂商的扫码 / 网页登录入口（收录不等于已验证可用，以本机登录与验证状态为准） |
| 聚合渠道 | 目录收录 77 家外部厂商的 API Key 接入方式（收录不等于已验证可用） |
| 通用上游 | 任意 OpenAI 兼容端点（自建 vLLM / OpenRouter / 官方 API），按 `别名/模型` 寻址，不依赖账号池 |
| 路由 | 把多个模型串成一条链（兜底 / 轮转 / 加权），被限流自动切下一个；`/health` 给出最近 24 小时的意图路由决策摘要（各虚拟模型命中分布、跳过原因频次排行、免费/订阅渠道利用率） |
| 意图别名 | 模型名填 `xiom/auto`/`coding`/`fast`/`cheap`/`subscription`/`free` 按意图选渠道；付费 fallback 默认关、预算护栏调用前拦截、风险渠道默认排除、每次选择有轨迹。详见 [INTENT-ROUTING.md](INTENT-ROUTING.md) |
| 网关 | 本机三种协议的端点，多密钥（各自 rpm 与并发）、可对局域网开放 |
| 客户端配置 | 9 款主流编码代理与对话客户端：Claude Code / Codex CLI / Aider / OpenCode / Continue 一键写入（时间戳备份 + 同目录临时文件原子替换 + 幂等标记块），并可一键还原为写入前内容；Cline / Roo Code / Cursor / Cherry Studio / Open WebUI 提供只读模板 |
| 不会白等 | 非流式 120 秒看门狗（死渠道立刻 504）；同一渠道连续硬失败整体熔断 10 分钟 |
| 并发分槽 | 按渠道限流（默认每渠道 8），一个慢渠道吃不满全局 |
| 报错说人话 | 上游「超上下文 / 没额度 / 没凭据」翻成可读文案并保留原话；配 `context.json` 可提前拦截、夹 `max_tokens` |
| 用量账本 | 落盘 30 天（Pro 保留 10 年），按模型 / 密钥 / 渠道 / 协议归因，含推理与缓存 token、解码 tok/s，可导出 CSV，Pro 还能一键导出 Markdown 报表 |
| 凭据哨兵 | 按 `expiresAt` 盯每个账号（顶栏红色胶囊 + 「试刷新」核验假成功），过期渠道的模型会从 `/v1/models` 摘掉 |
| 配置快照 | 三份不可重建的配置（聚合渠道 / 账号索引 / 渠道策略）滚动快照 + 一键回滚，回滚前会自动再存一份 |
| 备份 | 加密导出/导入整份配置 |

## 意图别名：填 `xiom/coding`，绝不偷偷花钱

客户端模型名填六个虚拟模型之一（`xiom/auto` 综合、`xiom/coding` 编程、
`xiom/fast` 快速、`xiom/cheap` 省钱、`xiom/subscription` 只用订阅、
`xiom/free` 只用免费），XIOM 在你已连接的渠道里按意图选实际模型，
响应头与账本轨迹写明选了谁、为什么。付费 fallback 默认关
（全局与每别名两处都开才生效），`subscription`/`free` 永远不落付费渠道；
单次/单日上限调用前拦截、价格未知默认拦截、风险渠道默认排除。
渠道数字口径：目录数是「收录」，可用数只认最近 7 天验证通过并注日期。
完整语义、护栏默认与错误动作见 [INTENT-ROUTING.md](INTENT-ROUTING.md)。

## 免费版与 Pro

**免费版是完整可用的软件，不限期、不阉割。** 路由链、组合、拆分、上游登记、本地网关、密钥限流、用量账本、模型体检、配置快照、诊断包——全都在免费版里。

Pro 解锁的是 7 位「团队 / 规模化」能力，每一条在免费版里都有一个明确的上限：

| 能力 | 免费版 | Pro |
| --- | --- | --- |
| 局域网共享（监听 `0.0.0.0`） | 只能 `127.0.0.1` | 任意网卡，一台机器给全组用 |
| 上游数量 | 3 个 | 不限 |
| 网关密钥 | 主密钥 + 3 条附加 | 不限 |
| 路由链条数与层数 | 1 条 | 不限 |
| 用量账本 | 保留 30 天 | 保留 10 年 + 每天自动存一份 Markdown 报表（`reports/`）+ 可导出报表 |
| 渠道预热与自动恢复 | — | ✅ 启动即测活，之后每 30 分钟补一次 |
| 优先支持（私有 issue / 远程协助） | — | ✅ |

| 档位 | 价格 |
| --- | --- |
| 免费版 | ¥0（长期可用，不限期限） |
| Pro 买断 | **¥49 一次买断**（终身授权，含 12 个月更新） |

授权是 **Ed25519 离线卡密**：本机验签，断网可用，不连任何服务器，不采集任何信息。激活在顶栏右上角的授权胶囊里（粘贴卡密 → 验证 → 激活），详见 [`购买与激活.md`](购买与激活.md)。

**想先试试？** [购买页](https://junagent.github.io/xiom/buy/#trial)上可以领 14 天试用卡：填联系方式 + 机器指纹即可，不用付款、不绑支付方式，到期不扣钱。试用开 6 项 Pro 能力（只差「优先支持」），卡绑机器，同一台只能领一次。

## 网关协议

| 路径 | 说明 |
| --- | --- |
| `GET /v1/models` | 模型列表（账号池 + 通用上游），每条带健康标记；`?healthy=1` 只看当前可用 |
| `POST /v1/chat/completions` | OpenAI Chat Completions，流式/非流式，工具调用透传 |
| `POST /v1/responses` | OpenAI Responses；支持 `store`、`previous_response_id` 续接、`GET /v1/responses/{id}`、`…/input_items`、`DELETE` |
| `POST /v1/messages` | Anthropic Messages（Claude Code / Cline 直连），含 `count_tokens` |
| `POST /v1/embeddings` | 仅在配置了向量上游时转发；没有就**明确 501**，不编造向量 |
| `GET /health` | 协议路径、超时档位、渠道熔断与并发、密钥限额、上下文窗口表来源、通用上游摘要、最近意图路由决策摘要（`routing.decisions`：按虚拟模型命中分布与跳过原因频次） |

鉴权：`Authorization: Bearer <key>` 或 `x-api-key: <key>`。明文只在创建时显示一次（磁盘上只有 sha256）。

请求体上限 32 MiB（`XIOM_GATEWAY_MAX_BODY_MB` 可改）：超限立刻 `413`，不进上游，不占内存。

## 安装方式与数据在哪

| 方式 | 程序 | 数据 |
| --- | --- | --- |
| 安装版 | `%LOCALAPPDATA%\Programs\XIOM\XIOM.exe` | `%APPDATA%\XIOM\xiom\` |
| 便携版 | 你放 exe 的地方 | **exe 旁边的 `XIOM-data\xiom\`**（`PORTABLE_EXECUTABLE_DIR` 自动识别；解包的副本放一个空的 `portable.flag` 也一样） |

便携版不写 `%APPDATA%`，拔掉 U 盘就把账号、配置、账本一起带走（凭据仍是 DPAPI 加密，换机器要重新登录 —— 这是故意的）。

## 架构

```
Electron 主进程 (main.mjs)
 ├─ backend.mjs   cordis 容器 + 账号池运行所需的宿主服务(llm/webServer/settings/credentials/connection)
 │                └─ 原版 dsh-xdpool 插件 apply() → 全部 lane + OpenAI shim + LAN relay
 ├─ gateway.mjs   对外 8326：路由、代理、多密钥、限额、熔断、账本接线
 ├─ gateway-anthropic.mjs  Anthropic Messages 的请求/响应/流式翻译（含工具调用与 reasoning 兜底）
 ├─ upstreams.mjs 通用上游（OpenAI 兼容端点 + `别名/模型` 路由）
 ├─ accounts.mjs  只读凭据健康哨兵    catalog.mjs  模型目录与冷却
 ├─ usage.mjs  账本  snapshot.mjs  快照与回滚  diagnostics.mjs  脱敏诊断包  logging.mjs  按天日志与脱敏
 └─ BrowserWindow → http://127.0.0.1:<port>/  渲染原版 React 卡片 (renderer/)
```

端口：UI `8325` · 网关 `8326` · 池子 relay `8331`（仅本机）。

## 开发

```sh
npm install --legacy-peer-deps
npm run build:renderer   # 打包 react 到 renderer/vendor.js
npm start                # 开发运行
npm run lint             # 源码门禁：所有 .mjs 可解析、打包清单完整、文档版本一致
npm test                 # 运行当前 test/*.test.mjs 集合（不联网、不碰账号池）
npm run dist             # 安装版 → release/XIOM Setup <版本>.exe
npm run dist:portable    # 便携版（免安装，单 exe）
```

`npm run strip` 会在打包前对 `node_modules/dsh-xdpool` 打一串补丁（去社区入口、改文案、修显示等），
`predist` 已把它挂在 `dist` 之前，所以直接 `npm run dist` 即可。

账号池的数据在 `%APPDATA%\XIOM\xiom\pool\`（便携版在 `XIOM-data\xiom\pool\`）：账号、凭据、路由链、API Key 都在这里。第一次启动会把旧位置（`~/.dsh`、`~/.xdpool`）的文件拷过来，原文件保留；
XIOM 自己的设置放 `%APPDATA%\XIOM\xiom\`（`settings.json` 会被上游整体重写，因此壳层偏好走 sidecar：
`ui-theme.json`、`keys.json`、`embeddings.json`、`snapshots/`、`dsh-sync.json`、`logs/`）。

## 测试

```sh
npm test
```

`test/contract.test.mjs` 用 `test/stub-relay.mjs` 这个脚本化的假 relay 顶替上游，真网关跑在
`127.0.0.1:0`，覆盖四个协议的形状、翻译、错误面、渠道熔断与凭据哨兵，以及踩过的坑（上游每帧重复工具名、只回
推理内容、客户端断开要中止上游、上游把错误套两层 JSON）。不依赖账号池、不联网、可重复。
`test/hardening.test.mjs` 另用 41 条纯函数断言覆盖公共 SSE 解析（多行 data、CRLF、截断末帧、缓冲上限）、深度错误归一化、usage 结构化提取、路由轨迹说明、Anthropic 缓存统计映射与流式错误类型归一化、九款客户端的检测/写入/幂等/还原/拒绝损坏文件、路由决策统计，以及排查报告与诊断包 zip 的脱敏。`test/contract.test.mjs` 的 `/health` 契约同时断言 `routingStats` 的别名分布、跳过原因与错误码记录。

## 校验与自行构建

安装包**没有代码签名**，所以提供两条不花钱的路：

- **校验下载**：发布页附带 `SHA256SUMS.txt`。`certutil -hashfile "XIOM Setup <版本>.exe" SHA256`（Windows）或 `shasum -a 256 -c SHA256SUMS.txt` 对一下，一致即说明你手里的文件与本项目上传的逐字节相同。
- **自己构建**：`node scripts/build-from-source.mjs` 一条命令产出两个安装包与校验和；另附 `ASAR-MANIFEST.txt`（`app.asar` 内每个文件的 SHA256 + 总摘要 `asar-tree-sha256`），你可以把自己构建的东西和发布包逐文件比一遍。详见 [`BUILDING.md`](BUILDING.md)。

没签名的代价是首次运行会有「未知发布者」提示 —— 那是 Windows SmartScreen 对任何未签名程序的固定表现，与文件是否被篡改无关；篡改与否请用上面的哈希判断。
## 配置指南

不装 XIOM 也用得上。这几篇讲的是「把多个上游收成一个地址」这件事本身 —— 协议怎么拼、客户端怎么配、哪里最容易卡住：

- [什么是 OpenAI 兼容接口](https://junagent.github.io/xiom/guide/openai-compatible/) —— baseURL 该填到哪、401/404/400 各查什么
- [为什么要在本机跑一个 AI 网关](https://junagent.github.io/xiom/guide/multi-model-gateway/) —— N 个客户端 × M 个上游，为什么不该配 N×M 次
- [Claude Code 换模型 / 走中转](https://junagent.github.io/xiom/guide/claude-code/) —— `ANTHROPIC_BASE_URL` 的正确写法与最常见的 400
- [Cherry Studio 接多模型](https://junagent.github.io/xiom/guide/cherry-studio/) —— 自定义提供商、模型名撞车怎么办
- [Codex CLI 配置自定义端点](https://junagent.github.io/xiom/guide/codex-cli/) —— `config.toml` 与 Responses 协议
- [本地网关的安全边界](https://junagent.github.io/xiom/guide/local-gateway-safety/) —— 127.0.0.1 与 0.0.0.0 差多大事、密钥怎么发

## 文档

- [`XIOM-功能与边界.md`](XIOM-功能与边界.md)：端口、页面、协议矩阵、边界清单、配置地图、构建验收配方（随包发布）
- [`THIRD-PARTY-NOTICES.txt`](THIRD-PARTY-NOTICES.txt)：上游与 137 个随包依赖的许可声明（随包发布）
- [`BUILDING.md`](BUILDING.md)：从源码构建、校验和说明、常见构建问题

## 许可与署名

XIOM 自有代码以 **MIT** 许可发布（见 [`LICENSE`](LICENSE)），Copyright (c) 2026 XIOM contributors。

本项目的运行依赖两个上游（均为 MIT，声明随安装包发布）：

- **XD Pool**（[XDTrees/dsh-xdpool](https://github.com/XDTrees/dsh-xdpool)）—— 账号池、渠道登录、模型聚合。
  原始依赖不变，构建期通过补丁脚本生成修改版运行时（`scripts/strip-community.mjs` 与
  `scripts/patch-*.mjs`），修改范围与理由写在 `THIRD-PARTY-NOTICES.txt` 第一节。
- **channel-pack**（Jet，[deepseek-harness-codearts](https://gitee.com/iJetLi/deepseek-harness-codearts)）—— 渠道适配层，原样拷贝。

XIOM 是独立桌面应用，**不是** XD Pool 的官方版本，也未获其背书。

## 风险声明（请务必阅读）

1. **账号与密钥由你自己提供。** XIOM 不附带、不分发、不上传任何账号或 API Key；所有凭据只保存在
   本机（`%APPDATA%\XIOM\`，账号池在其中的 `pool\`），密钥经 Windows DPAPI 加密。
2. **合规责任在使用者。** 用自动化方式登录第三方服务、聚合其额度，可能违反该服务的用户协议。
   由此产生的账号封禁、费用或纠纷由使用者自行承担，与本项目作者无关。
3. **无担保。** 本软件按「现状」提供，不保证可用性、不保证不丢配置（尽管有快照与回滚）。
4. **凭据只在本机可解。** DPAPI 加密与机器和用户绑定，把 `%APPDATA%` 拷到另一台电脑上解不开。
5. 请在**你自己的账号**上使用；本项目不提供、也不鼓励共享账号或转售额度。
