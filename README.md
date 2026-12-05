# XIOM Desktop

XIOM 是基于开源项目 [dsh-xdpool](https://github.com/XDTrees/dsh-xdpool)（MIT）构建的**独立大模型路由桌面应用**。
上游插件原样运行，宿主、界面、网关和运维设施是我们自己的。

## 它做什么

- **账号池**：自动发现本机已登录的 WorkBuddy / CodeArts 等账号，多账号自动容错（429 冷却换号）
- **登录通道**：24 家厂商扫码 / 网页登录，登一次即可用其免费模型
- **聚合渠道**：77 家外部厂商填 API Key 即接入
- **路由**：把多个模型串成一条链（兜底 / 轮转），被限流自动切下一个
- **网关**：本机 OpenAI / Anthropic 兼容端点 `http://127.0.0.1:8326/v1`，固定密钥，可对局域网开放
- **不会白等**：非流式也有 120 秒看门狗（死渠道立刻 504，而不是等五分钟），同一个渠道连续硬失败会整体熔断 10 分钟并立即 503
- **用量 / 渠道明细**：落盘 30 天的调用账本（按模型、密钥、渠道、协议归因，含推理与缓存 token、解码 tok/s、导出 CSV），外加上游自己的内存渠道明细（最近 2000 次、重启清零）
- **凭据哨兵**：按 `expiresAt` 盯住每个账号（顶栏红色「凭据 N 过期」胶囊 + 「试刷新」核验上游是不是假成功），过期的渠道其模型会从 `/v1/models` 摘掉；账本里也按账号归因
- **思考挡位 + 回写监测**：把可用模型（含上下文、最大输出、思考挡位）写进 DeepSeek Harness 的 profile；DSH 保存设置时若把旧副本整份换回来，5 秒内发现并自动补回（一次启动最多补 3 次），面板上直接显示磁盘现状
- **不糊你一脸报错**：上游说「超上下文」会被翻成一句人话（原文保留）；配了 `context.json` 还能提前拦下明显超长的请求、把 `max_tokens` 夹到剩余窗口，并在响应头 `x-xiom-max-tokens-clamped` 说明改过
- **一个慢渠道不会拖垮整条线**：并发按渠道分槽（默认每渠道 8，可 1..64，`0` 关），超出的最多等 1 秒，再不行回可读的 `429 channel_busy`
- **出问题有包可发**：「自检」面板一键生成脱敏诊断包（配置/日志/自检结果，密钥只留前 4 后 4 位、用户名替换成 `<home>`），扔给维护者就能定位
- **备份**：加密导出/导入整份配置

## 网关协议

| 路径 | 说明 |
| --- | --- |
| `GET /v1/models` | 模型列表，每条带健康标记；`?healthy=1` 只看当前可用 |
| `POST /v1/chat/completions` | OpenAI Chat Completions，流式/非流式，工具调用透传 |
| `POST /v1/responses` | OpenAI Responses；支持 `store`、`previous_response_id` 续接、`GET /v1/responses/{id}`、`…/input_items`、`DELETE` |
| `POST /v1/messages` | Anthropic Messages（Claude Code / Cline 直连），含 `count_tokens` |
| `POST /v1/embeddings` | 仅在配置了向量上游时转发；没有就**明确 501**，不编造向量 |
| `GET /health` | 六条协议的路径、超时档位、渠道熔断状态、并发与密钥限额 |

鉴权：`Authorization: Bearer <key>` 或 `x-api-key: <key>`。主密钥之外可以在顶栏「密钥」面板新建若干把，
每把可单独设置 rpm 与并发，明文只在创建时显示一次（磁盘上只有 sha256）。

## 架构

```
Electron 主进程 (main.mjs)
 ├─ backend.mjs  cordis 容器 + DSH 宿主服务(llm/webServer/settings/credentials/connection)
 │               └─ 原版 dsh-xdpool 插件 apply()  → 全部 lane + OpenAI shim + LAN relay
 ├─ accounts.mjs 只读凭据健康哨兵（顶栏徽章、试刷新核验、/v1/models 的 credential 标记）
 ├─ dsh-models.mjs / capabilities.mjs  DSH 模型表的读写与漂移判定、模型能力目录
 ├─ gateway.mjs  对外 8326：四个协议、多密钥、限额、熔断、快照不在这里（见 snapshot.mjs）
 ├─ snapshot.mjs 三份不可重建配置的滚动快照与一键回滚
 └─ BrowserWindow → http://127.0.0.1:<port>/  渲染原版 React 卡片 (renderer/)
```

端口：UI `8325` · 网关 `8326` · 池子 relay `8331`（仅本机）。

## 开发

```sh
npm install --legacy-peer-deps
npm run build:renderer   # 打包 react 到 renderer/vendor.js
npm start                # 开发运行
npm test                 # 45 条契约测试（约 2 秒，不联网、不碰账号池）
npm run dist             # 生成安装包到 release/
```

`npm run strip` 会在打包前对 `node_modules/dsh-xdpool` 打一串补丁（去社区入口、改文案、修显示等），
`predist` 已把它挂在 `dist` 之前，所以直接 `npm run dist` 即可。

上游插件数据目录沿用 `~/.dsh/.xdpool`（与 DSH 共享账号池、路由链、API Key）；
XIOM 自己的设置放 `%APPDATA%\XIOM\xiom\`（`settings.json` 会被上游整体重写，因此壳层偏好走 sidecar：
`ui-theme.json`、`keys.json`、`embeddings.json`、`snapshots/`、`dsh-sync.json`、`logs/`）。

## 测试

```sh
npm test
```

`test/contract.test.mjs` 用 `test/stub-relay.mjs` 这个脚本化的假 relay 顶替上游，真网关跑在
`127.0.0.1:0`，覆盖四个协议的形状、翻译、错误面、渠道熔断与凭据哨兵，以及踩过的坑（上游每帧重复工具名、只回
推理内容、客户端断开要中止上游、上游把错误套两层 JSON）。不依赖账号池、不联网、可重复。

## 文档

- [`XIOM-功能与边界.md`](XIOM-功能与边界.md)：端口、页面、协议矩阵、边界清单、配置地图、构建验收配方（随包发布）
- [`THIRD-PARTY-NOTICES.txt`](THIRD-PARTY-NOTICES.txt)：上游与 137 个随包依赖的许可声明（随包发布）

## 许可与署名

XIOM 自有代码以 **MIT** 许可发布（见 [`LICENSE`](LICENSE)），Copyright (c) 2026 XIOM contributors。

本项目的运行依赖两个上游（均为 MIT，声明随安装包发布）：

- **XD Pool**（[XDTrees/dsh-xdpool](https://github.com/XDTrees/dsh-xdpool)）—— 账号池、渠道登录、模型聚合。
  随包分发的 `dsh-xdpool` 运行时文件是**修改版**（打包前由 `scripts/strip-community.mjs` 与
  `scripts/patch-*.mjs` 生成），修改范围与理由写在 `THIRD-PARTY-NOTICES.txt` 第一节。
- **channel-pack**（Jet，[deepseek-harness-codearts](https://gitee.com/iJetLi/deepseek-harness-codearts)）—— 渠道适配层，原样拷贝。

XIOM 是独立桌面应用，**不是** XD Pool 的官方版本，也未获其背书。

## 风险声明（请务必阅读）

1. **账号与密钥由你自己提供。** XIOM 不附带、不分发、不上传任何账号或 API Key；所有凭据只保存在
   本机（`~/.dsh/`、`%APPDATA%\XIOM\`），密钥经 Windows DPAPI 加密。
2. **合规责任在使用者。** 用自动化方式登录第三方服务、聚合其额度，可能违反该服务的用户协议。
   由此产生的账号封禁、费用或纠纷由使用者自行承担，与本项目作者无关。
3. **无担保。** 本软件按「现状」提供，不保证可用性、不保证不丢配置（尽管有快照与回滚）。
4. **凭据只在本机可解。** DPAPI 加密与机器和用户绑定，把 `%APPDATA%` 拷到另一台电脑上解不开。
5. 请在**你自己的账号**上使用；本项目不提供、也不鼓励共享账号或转售额度。
