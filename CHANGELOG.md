# 更新记录

XIOM 的版本号为三段式：**主版本.次版本.修订**。任何能改变外部行为的东西（新增协议、新增面板、配置格式变化）都会升次版本；只修 bug 的升修订。

## 1.1.0 — 2026-12-05

**装得下、看得懂、改得动**（P3「让人愿意装」）

- **便携版**：`XIOM-Portable-1.1.0.exe` 免安装，数据放 exe 旁的 `XIOM-data\`，U 盘拷走即带走。判定依据是 `PORTABLE_EXECUTABLE_DIR` 或同目录的 `xiom-portable.json` / `portable.flag`；`/xiom/info` 的 `portable` 字段如实报告。代价：启动约慢 30 秒（单文件先自解压），与安装版同时运行会抢 8326。
- **README 重写成「三分钟跑起来」**：两条模型来源（自带账号走「登录通道」／自备 key 走顶栏「上游」）、取密钥、自检、接客户端（含 `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` 与 curl），加四张界面截图（`docs/shots/`）。
- **拆出 `gateway-anthropic.mjs`**：Anthropic 协议整层（请求与工具转换、响应与流式翻译）搬出去，用 `createAnthropicTranslator(deps)` 显式注入依赖；`gateway.mjs` 从 2,239 行降到 1,974 行。
- **拆出 `logging.mjs`**：按天轮转、保留 7 份、密钥只留前 4 后 4、未捕获异常交主进程弹窗并退出；新增 4 条单测。
- 修：日志轮转 7 天变 8 份的差一（今天的文件名没算进配额）。
- 修：`scripts/patch-app-icon.mjs` 在已打过补丁的树上会以退 1 结束，从而中断整条 strip 链并跳过后续补丁；现在遇到「品牌块已被置空」的既成状态时明确报告 superseded 并退 0。
- 版本号统一由 `package.json` 的 `version` 驱动（界面侧栏、检查更新弹窗、第三方声明、安装包名），不再手写。

## 1.0.0 — 2026-12-04

首个可用版本：

- 自建 Electron 宿主 + 内嵌 `dsh-xdpool` 3.0.7（构建期打补丁，不改依赖源码），账号池聚合为一个本地网关。
- 网关 `127.0.0.1:8326`：`/v1/models`、`/v1/chat/completions`、`/v1/responses`（含流式事件与工具）、`/v1/messages`（Anthropic 协议，Claude Code 可直连）、`/v1/embeddings`、`/v1/models/count_tokens`。
- 界面 `127.0.0.1:8325`：账号池、登录通道、聚合渠道、渠道明细、路由、网关、备份、护眼绿（深/浅主题，窗口与自绘顶栏跟随）。
- 顶栏工具：密钥（多密钥）、用量（账本）、模型（目录与冷却）、上游（任意 OpenAI 兼容端点）、自检（六项冷启动体检）、快照（三份配置的滚动快照与一键回滚）。
- 加固：死渠道快速失败与渠道熔断、渠道级并发上限、凭据过期哨兵、账号级归因、上下文与 `max_tokens` 兜底、脱敏诊断包。
- 许可：MIT；`THIRD-PARTY-NOTICES.txt` 声明 139 个组件并标注哪些文件是修改版。
