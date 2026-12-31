# XIOM 功能与边界说明书

版本 1.5.0 · 生成于 2026-12-31 · 本文件描述主干代码（tag `v1.5.0`）的**实际运行行为**（不是愿望清单）；截至 2026-12-31，GitHub Releases 最新已发布安装包为 `v1.5.0`。

## 1. 这是什么

XIOM 是一个独立的 Windows 桌面大模型路由器：自建 Electron 宿主 + 上游插件 `dsh-xdpool` 3.0.7（原始依赖不变，构建期通过补丁脚本生成修改版运行时，可回滚）。它把账号池里的多个渠道（TRAE、CodeArts、WorkBuddy、Qoder、Loomy、Raccoon、MiniMax、豆包…）聚合成一个 OpenAI 兼容网关，你也可以在自己的程序里直接调它。

| 项 | 值 |
| --- | --- |
| 安装目录 | `%LOCALAPPDATA%\Programs\XIOM\XIOM.exe` |
| 安装包 | `release\XIOM Setup 1.5.0.exe`（NSIS，可选安装目录；随 `v1.5.0` GitHub Release 发布） |
| 便携包 | `release\XIOM-Portable-1.5.0.exe`（`npm run dist:portable` 产出，单文件免安装；随 `v1.5.0` GitHub Release 发布） |
| 界面端口 | `http://127.0.0.1:8325`（默认；被占则顺延，见 §6.15） |
| 网关端口 | `127.0.0.1:8326`（OpenAI 兼容；被占则自动换端口并在面板与自检里说明，见 §6.15） |
| 池子内部 relay | `127.0.0.1:8331`（由宿主分配，仅本进程内部使用，不要对外暴露） |
| 应用数据 | `%APPDATA%\XIOM\xiom\` |
| 账号/凭据数据 | `%APPDATA%\XIOM\xiom\pool\`（便携版 `<exe 目录>\XIOM-data\xiom\pool\`） |

## 2. 界面

### 2.1 顶栏（自绘，32px）
- 左：应用图标（与桌面快捷方式同源，`build/icon.ico`）+ `XIOM` 字标；中：网关状态点 +「网关 127.0.0.1:8326 · 已开启 / 网关已关闭」，每 5 秒刷新，可直接反映网关开关；右：「密钥」「用量」「模型」「上游」「自检」「快照」六个按钮 + 系统窗口三键（最小化/最大化/关闭，位置由 `titleBarOverlay` 预留 152px）。
- 左侧网关状态右侧会在**有凭据要过期/已过期时**多出一个红色胶囊「凭据 N 过期 / 凭据 N 将过期」（没有问题时完全不出现，不占位）。
- 右上还有一枚**授权胶囊**（`#xiom-lic`，排在「密钥」之前）：免费版显示「免费版」，激活后显示 `Pro · 还有 N 天`（剩余不足 14 天转警示色）。点开是授权面板：当前档位、七项 Pro 能力已解锁情况、价格、粘贴卡密激活、最近被 Pro 挡住的操作、license 文件路径。详见 6.17。
- 顶栏可拖动窗口（`-webkit-app-region: drag`）、支持双击最大化与 Win11 贴靠（snap layouts）。
- 顶栏颜色跟随客户端主题（见 2.3）。

### 2.2 侧栏（7 个页面 + 底部 2 项）
| 页面 | 作用 |
| --- | --- |
| 账号池 | 8 个已登录账号的余额/可用模型/测试调用；「账号使用方式」可对每个渠道选 priority / round-robin / balanced / sticky / expiry |
| 登录通道 | 目录收录 24 家厂商的登录入口（收录不等于已验证可用，以本机登录与验证状态为准）；每个渠道点「登录」开浏览器，完成后自动接上 |
| 聚合渠道 | 目录收录 77 家外部厂商的 Key 接入（收录不等于已验证可用） + 聚合组合（一条组合 = 一组渠道 + 调度策略） |
| 渠道明细 | 上游的「最近 2000 次调用」汇总：区域视图、重试成功率、缓存明细。**只在内存里，重启清零**；要看长周期、按密钥归属的账本请用顶栏「用量」 |
| 路由 | 链式规则：从上往下匹配、命中即停；链内成员按顺序试 |
| 网关 | 开关、端口、鉴权、监听范围（仅本机 / 局域网）、模型列表口径、Client 配置说明 |
| 备份 | 导出/导入整份配置（**含凭据，后端加密**） |

侧栏底部只有两项：`护眼绿`（浅色主题开关）与版本号（检查更新弹窗入口，版本号取自 `package.json` 的 `version`）。上游的「点 Star」「交流群」「侧栏入口」「品牌字标」都已移除（见 7）。

### 2.3 主题
「护眼绿」切的是客户端自己的浅色调色板（`localStorage['xdpool.theme']`，`.app[data-theme=light]`）。XIOM 的壳会跟随：顶栏背景 `#F9FBF7`、文字 `#4C5A43`、边框 `#DDE7D3`、窗口三键字形改用深色 `#2D3A25`；用户的选择由壳自己记在 `%APPDATA%\XIOM\xiom\ui-theme.json`（**不能**放 `settings.json`，见 6.4），重启保持。

## 3. 网关：协议矩阵

鉴权：`Authorization: Bearer <key>` 或 `x-api-key: <key>`（两者等价，主密钥与附加密钥都认）。不带 key 一律 401；密钥被停用/删除后同样是 401。跨域请求会回 `Access-Control-Allow-Origin`，浏览器类客户端可以直接接。

| 接口 | 方法 | 状态 | 说明 |
| --- | --- | --- | --- |
| `/v1/models` | GET | 可用 | 账号池启用列表 + 已登记的通用上游（后者以 `别名/模型` 出现，见 3.1）；每个模型带 `xiom` 注解（是否支持工具、`toolHistory` 为 `native` 还是 `flattened`，见 4.4） |
| `/v1/chat/completions` | POST | 可用 | 流式/非流式；`tools[]` 用 OpenAI 标准嵌套形状（内部已双写兼容上游扁平形状） |
| `/v1/responses` | POST | 可用 | OpenAI 新版接口；支持 `store`、`previous_response_id` 续接、工具调用、SSE 事件 |
| `/v1/responses/{id}` | GET / DELETE | 可用 | 取回 / 删除上一次响应 |
| `/v1/responses/{id}/input_items` | GET | 可用 | 取回该响应的输入历史 |
| `/v1/messages` | POST | 可用 | Anthropic 协议（Claude Code / Cline 直连）；流式/非流式、`tool_use`、`ping` 心跳 |
| `/v1/messages/count_tokens` | POST | 可用 | 估算值（JSON 长度 / 4），非真实分词 |
| `/v1/embeddings` | POST | **501** | 见 4.1：当前没有向量渠道，明确拒绝而不是假成功；可插拔真实向量服务 |
| `/health` | GET | 可用 | `{ok, models, responses, messages, store, embeddings, modelHealth, channels, channelLimits, timeouts, listen, lan, limits, breakerEvents, routingStats}`；`routingStats` 为进程启动以来意图路由决策摘要（见 INTENT-ROUTING.md） |

**思考挡位**：`/v1/responses` 的 `reasoning.effort`，以及 Anthropic `/v1/messages` 的 `thinking.budget_tokens`（≤2048→low、≤10240→medium、≤32768→high、更大→max），都会翻成上游的 `reasoning_effort`；`none`/`off` 则一个字段都不发。回包里回显 `reasoning: {effort, summary: null}`。
Client 配置：只要把 base URL 指到 `http://127.0.0.1:8326/v1`（Anthropic 客户端指到 `http://127.0.0.1:8326`）+ 网关 key 即可。托盘菜单里可一键复制 `/v1/responses`、`/v1/messages` 示例。

### 3.1 通用上游：用你自己的 API（不依赖账号池的模型来源）

账号池只能服务「有渠道账号的人」。为了让一个刚装好、什么都没登录的人也能立刻用上 XIOM，网关支持**直连上游**：顶栏「上游」里登记任意 OpenAI 兼容端点（OpenAI 官方、OpenRouter、本地 vLLM / LM Studio / Ollama 的 OpenAI 兼容层……），登记后即可调用。

- **寻址规则**：池子的模型照旧写 `渠道:模型`（如 `trae:deepseek-v4`）；直连上游写 **`别名/模型`**（如 `openai/gpt-4o-mini`）。网关在转发前把别名剥掉，只把模型名和密钥发给对应端点 —— 上游看到的始终是它自己的模型名。
- **并存而不是替换**：两条路可以同时用，`/v1/models` 会把两边的模型一起列出来（直连项带 `xiom.direct: true`），四套协议（chat / responses / messages / embeddings 的直连部分）都认 `别名/模型`。
- **密钥**：与网关主密钥同规格，磁盘上只有 `dpapi:v1:<base64>`（Windows DPAPI，换机器/换用户解不开），明文只在进程内存里；DPAPI 不可用时**拒绝保存**而不是退回明文。本地面板可以留空密钥。
- **配置**：`%APPDATA%\XIOM\xiom\upstreams.json`（含 `alias`、`baseUrl`、`keyEnc`、`models[]`、`lastCheck`）。它**不**由池子管理，所以不会被池子重写；同样被「快照」面板按 `upstreams.json` 之外的三份文档保护（见 6.x）无关 —— 这个文件本身建议用备份页导出。
- **失败不丢行**：地址写错、密钥错、端点没起来时，登记行仍然保留，`lastCheck` 里记着原因，就地改完点「测试」即可；不会出现「填错一次就要重来」。

### 3.2 自检（装完第一件事）

顶栏「自检」一次查八项，每项失败都带一个能直接点过去的按钮：

| 检查项 | 通过条件 | 失败时去哪 |
| --- | --- | --- |
| 模型来源 | 有账号池账号，或有一个可用通用上游 | 登录通道 / 上游面板 |
| 网关监听 | 网关已开启且在监听 | 网关页 |
| 调用密钥 | 主密钥或至少一个附加密钥存在 | 网关页 |
| 账号池连通 | 私有中继的 `/v1/models` 有应答（没有账号则跳过）。**先自动修一次再判**：中继没在监听（或被改写到了别的端口）时，这一项会当场把它绑回 XIOM 认定的端口，只有修不动才报红（见 §6.15 的中继守护） | 账号池 |
| 通用上游 | 至少一个上游能提供模型，且没有检查失败的 | 上游面板 |
| 模型目录 | 至少有一个模型可转发 | 上游面板 |

**首次运行引导**：如果启动时既没有账号、也没有上游，且是第一次打开（`localStorage['xiom.welcome']` 未设置），自检面板会自动弹出并说明两条路 —— 陌生人不会对着空模型列表猜原因。


### 3.3 诊断包（出问题时给维护者看的东西）

「自检」面板左上角有一个「诊断包」按钮，托盘里也有「生成诊断包（发给维护者前先看一眼）」。点一下会在桌面写出 `XIOM-诊断-YYYYMMDD-HHMMSS.zip`，大约 13 个文件、15 KB：

| 文件 | 内容 |
| --- | --- |
| `manifest.json` | 产品名/版本、系统、Electron 与 Node 版本、生成时间、打包了哪些文件 |
| `README.txt` | 这份包是什么、里面**没有**明文密钥、建议先自己解压看一眼 |
| `troubleshoot.md` | 与 `GET /xiom/troubleshoot` 同源的结构化排查报告（自检、最近熔断事件、脱敏配置摘要），解压即读；`writeBundle` 自动内嵌 |
| `health.json` / `selfcheck.json` | 网关 `/health` 与自检八项的原始结果（上游不可达时也照实记录） |
| `settings.json` / `keys.json` / `upstreams.json` / `catalog.json` / `context.json` | 本机配置的**脱敏**副本 |
| `ledger.json` | 最近 200 条用量记录 |
| `logs/*.log` | 最近 7 天日志的尾部（每个文件最多 400 KB） |

**脱敏规则**（这是重点，不是承诺）：键名像密钥的（`key`/`secret`/`token`/`password`/`credential`/`cookie`/`authorization`/`apikey`）一律只留**前 4 位 + 后 4 位**，短的直接四个点；`dpapi:v1:` 密文同样只留首尾；日志里 `key xxx`、`Bearer xxx`、`xiom-xxx` 形状的串被整体打码；机器路径里的用户名替换成 `<home>`。包内**没有**凭据原文、没有网关卡密文全文、没有本机用户名。

生成接口是 `POST /xiom/diagnostics`（需要 UI token，见 6.5），参数 `{ "includeLogs": false }` 可以不打包日志（默认打包）。
### 3.4 AI 友好排查报告

自检面板标题栏的「排查报告」按钮调用 `GET /xiom/troubleshoot`（需要 UI token），返回一段纯文本，可直接贴给 AI 或 Issue：

- `# XIOM 排查报告` + 版本与生成时间（UTC ISO）；
- `## 自检（N 项，异常 M 项）`：每项一行 `序号. [正常|异常|跳过] 标题：说明`，还没跑过自检时写明「还没有跑过自检」；
- `## 最近熔断事件（K 条）`：最近 30 条渠道级/模型级熔断（`/health` 只给最近 10 条），每条为 `- 时间 渠道|模型 X 熔断，冷却 S 秒；原因：…`；
- `## 配置摘要（已脱敏）`：端口、网关状态与统计、上游摘要、路由诊断、六个别名的护栏摘要，经 `maskDeep` 后以 JSON 输出。

同一份报告（同一个数据源 `troubleshootInput`）会自动写成 `troubleshoot.md` 放进诊断包 zip 根目录，并列入 `manifest.json` 的 `files`。

整段文本最后再过一遍 `scrubText` 与 `shortenPath`：键名像密钥的只留首尾各 4 位、`key xxx`/`Bearer xxx`/`xiom-xxx` 形状的串打码、本机用户名路径替换成 `<home>`。报告里不会出现网关主密钥明文。

### 3.5 客户端一键配置（自检面板 →「客户端配置」）

`GET /xiom/clients` 返回每个客户端的接入方案（当前网关地址、主密钥、模型留空表示由客户端自选）；`POST /xiom/clients/apply`（body `{ "id": "<客户端 id>" }`）执行写入；`POST /xiom/clients/revert`（body `{ "id": "<客户端 id>" }`）执行一键还原。

| 客户端 id | 名称 | 写入方式 | 目标文件 |
| --- | --- | --- | --- |
| `claude-code` | Claude Code | 合并 JSON 的 `env`：`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`（未指定模型不写 `ANTHROPIC_MODEL`），其余键原样保留 | `~/.claude/settings.json` |
| `codex` | Codex CLI | 在文件最前面写入标记块 `# >>> xiom gateway >>>` … `# <<< xiom gateway <<<`：顶层 `model_provider = "xiom"`、可选 `model`，`[model_providers.xiom]` 的 `name` / `base_url` / `env_key = "XIOM_API_KEY"` / `wire_api = "responses"`；旧的同名顶层键与旧 `[model_providers.xiom]` 表会被清掉，用户其他表保留；密钥不写进 TOML，预览会提示把网关密钥放进环境变量 `XIOM_API_KEY` | `~/.codex/config.toml` |
| `aider` | Aider | 标记块内 `openai-api-base`、`openai-api-key`、可选 `model: openai/<模型>`；旧的同名顶层键被替换 | `~/.aider.conf.yml` |
| `opencode` | OpenCode | 合并 JSON：`provider.xiom` 写入 `npm: "@ai-sdk/openai-compatible"`、`name: "XIOM"`、`options.baseURL` / `options.apiKey`、`models.<模型>`，顶层 `model` 设为 `xiom/<模型>`（默认 `xiom/auto`，对应 `models.auto`）；其他 provider、`$schema`、主题与用户已有模型保留 | `~/.config/opencode/opencode.json` |
| `continue` | Continue | 自动选文件：`~/.continue/config.yaml` 存在用 YAML（在 `models:` 段尾插入两空格缩进的标记块列表项，保留用户已有模型与其他顶层键）；否则 `config.json` 存在用 JSON（过滤旧的 `xiomGateway: true` 条目后追加 `{title:"XIOM", provider:"openai", model, apiBase, apiKey, xiomGateway:true}`）；都没有则新建 `config.yaml`。`models` 是行内数组（`models: [a, b]`）时拒绝写入 | `~/.continue/config.yaml` 或 `~/.continue/config.json` |
| `cline` | Cline / Roo Code | 只读片段；同时检查 `~/.vscode`、`~/.vscode-insiders`、`~/.cursor`、`~/.windsurf` 的 `extensions` 目录是否装了 `saoudrizwan.claude-dev-*` / `rooveterinaryinc.roo-*`，返回 `detected` 与对应提示 | — |
| `cursor` / `cherry-studio` / `open-webui` | 对应客户端 | 只读片段：界面里照着填 Base URL、API Key、模型名，不写磁盘 | — |

写入规则：写前把原文件原样复制为 `<文件>.xiom-backup-YYYYMMDD-HHmmss`（本地时间，同一秒内重复写入顺延为 `-1`、`-2`…，不覆盖旧备份）；目标目录不存在时自动创建；写入先落同目录临时文件再改名替换（写到一半中断不会留下半截配置）；重复执行同一配置字节一致（幂等）。文件已被 XIOM 接管时（Claude Code 看 `env.ANTHROPIC_BASE_URL` + `env.ANTHROPIC_AUTH_TOKEN`，OpenCode 看 `provider.xiom` 的 `npm`/`name` 与顶层 `model`，Continue JSON 看 `xiomGateway: true` 条目，其余看标记块）不再生成新备份：内容没变返回 `unchanged: true, backup: null`，只轮换密钥则原地替换，唯一那份备份始终是用户原文件。

还原规则（`POST /xiom/clients/revert`）：优先恢复最近一份**干净**备份（`mode: "backup"`），带 XIOM 配置的旧式脏备份会被跳过；没有备份时移除 XIOM 写入的内容（`mode: "block"`），移除后文件为空则直接删除文件（`mode: "removed"`）。未知客户端、只读模板、配置文件不存在都返回 `{ok:false, error}`。Aider 只清理顶格的同名键，缩进在其他映射下的 `model:` 原样保留。拒绝写入且不落盘、不留备份的情况：未知客户端 id、该客户端只读、当前网关没有可用密钥、密钥含换行、Claude Code 的现有 `settings.json` 或 OpenCode 的现有 `opencode.json` 不是合法 JSON（错误信息写明「不是合法 JSON」，原文件不动）。

## 4. 边界与已知限制（重要，请先读）

### 4.1 向量接口
- 本机 8 个渠道**都只提供对话补全**，池 relay 也不转发 `/v1/embeddings`；`/v1/models` 的 71 个模型里没有向量模型。
- 因此默认返回 **501**，并说明原因与替代方案。XIOM **不会**本地伪造向量（会静默毒化下游 RAG 索引）。
- 想真用：新建 `%APPDATA%\XIOM\xiom\embeddings.json`，内容 `{"base":"http://127.0.0.1:11434/v1","key":""}`（例如本地 Ollama），重启后 `/v1/embeddings` 转发到该服务，`model` 原样透传（如 `bge-m3`）。托盘菜单「向量接口：如何接入」有同样说明。

### 4.2 Anthropic 协议
- 不支持 extended thinking / `thinking` 块、`document`(PDF) 块、prompt caching（`cache_control` 被忽略）、`top_k`；reasoning 内容会被丢弃或按需转成正文。
- 未带密钥时返回的仍是 **OpenAI 形状** 401 信封（Anthropic 客户端能读 `message`，但不认 `error.type`）。

### 4.3 Responses 的 store
- 只存在**内存**（最多 200 条 / 24 小时 TTL），重启即失效；旧 id 会返回 400 并说明原因。
- 不实现 conversation 对象、不落盘（避免明文会话写磁盘）。

### 4.4 工具调用：并行拆包 + 二轮结果改写（这两条是「工具无法使用」的成因）
**并行调用**（1.1.3 起）：trae、minimax 这类中转给同一请求里的每个并行调用都盖 `index: 0`，只有 `id` 不同，而且每帧重复发完整工具名。网关现在按 `id` 认调用（`tool-calls.mjs` 的 `createToolCallTracker`），流式只发增量，名字与参数不会再粘成一个。`/v1/chat/completions`、`/v1/responses`、`/v1/messages` 的流式与非流式行为一致。

**二轮结果**（1.1.4 起）：有一半渠道根本不读历史里的工具往来——把 assistant 的 `tool_calls` 与随后的 `role: "tool"` 当没看见，模型以为结果没回来，于是把同一个调用原样再发一遍，永远收不了口。2026-12-05 用「一望即知不可能的数据」做判据，对 38 个模型逐个探针，结论按**渠道**而非按模型：

| 渠道 | 历史里的工具结果 | 网关动作 |
| --- | --- | --- |
| `buddy`（26 个模型） | 原生可见 | 原样透出（`toolHistory: native`） |
| `trae`、`minimax`、`qodercn`、`raccoon`（12 个模型） | **看不见**，会重复调用 | 把**已作答**的那一轮改写成句子，末尾追加「直接依据结果作答、不要重复调用」（`toolHistory: flattened`） |

改写的样子：assistant 正文变成「（我调用了工具 get_weather，参数 {"city":"北京"}）」，工具结果变成 user 正文「工具 get_weather 返回：晴，18℃」。工具**定义**照旧下发，所以第一轮仍然是原生工具调用；未被作答的调用原样保留（否则模型永远发不出工具调用）；改写是幂等的，`/v1/responses`（`function_call` + `function_call_output`）与 `/v1/messages`（`tool_use` + `tool_result`）两路都会在翻译成 chat 之后统一改写。

代价与残留：改写后上游看到的不是标准工具往来，因此模型的「正在调用工具」段落对上游不可见（客户端这边仍然看到完整的调用与结果）；codearts 的适配器会把工具消息内容丢成空（该渠道当前无可用账号）；loomy 的 Hy4-Flash / GLM-5.3-Flash 偶发上游 429 或长时间无响应——与改写无关。

### 4.5 账号使用方式（每渠道调度策略）的语义是**近似**实现
上游 3.0.7 把该设置写进环境变量后没有任何代码读取（已确认），XIOM 用 `scripts/patch-usage-strategy.mjs` 注入读取与选择逻辑：
- `priority`：完全按候选顺序（= 上游原生行为）；
- `round-robin`：按「渠道 + 模型」轮转；
- `balanced`：最近最少使用优先（LRU，不是加权随机）；
- `sticky`：按模型绑定同一账号（池子没有会话键，无法做到按对话粘住）；
- `expiry`：按凭据到期时间早的优先。
- 修改后对**新请求**生效；通过界面改（`POST /plugins/dsh-xdpool/channels/usage`）会同步内存，直接改文件需重启。

### 4.6 通用上游的边界
- 只认 **OpenAI 兼容**协议（`/v1/models`、`/v1/chat/completions`）。Anthropic 原生端点、Google 原生端点、以及需要特殊签名的云厂商网关不能直接登记 —— 请用它们的 OpenAI 兼容层。
- 直连上游的模型**不经过池子**，所以池子的账号调度、余额显示、渠道熔断对它不适用；能用的只有网关自己的重试、超时与用量记账。
- 别名是 XIOM 内部的前缀（`别名/模型`），改了别名等于改了对外模型名；已写好配置的客户端要同步改。
- `upstreams.json` 不在「备份」页的导出范围内（备份是池子配置），迁移请单独拷贝该文件，或重新登记。
- 登记时会去问一次 `/v1/models`；端点不允许列模型（如部分中转）时，保存仍成功但模型列表为空，需要手动填模型名（`models` 字段可逗号分隔）。

### 4.7 其他
- 「检查更新」是**假的**：固定显示「已是最新版本 v<package.json 的 version>」（当前 1.5.0），没有自更新通道（按用户指示保持现状）。
- 快照**不含凭据**（`.credentials.yaml` 与密钥）；换机迁移请用「备份」页导出。
- 快照回滚需重启 XIOM 生效（池子把配置缓存在内存）。
- 网关 key 用 Windows DPAPI（safeStorage）加密存在 `settings.json` 的 `gatewayKeyEnc`；绑定当前 Windows 账号，换用户/换机需重置。
- 备份导出/导入的加解密在**后端**完成，渲染层不接触明文。
- 「用量账本」只记**元数据**（模型、渠道、密钥、耗时、token、状态、错误摘要），**不记对话正文**；账本与模型目录都不在「备份」导出范围内（备份是池子的配置，这两样是宿主的副产物）。
- 流式调用只学到 token 与延迟；「支持工具 / 只推理」这两个能力标记来自**非流式**答复（上游每帧会重复发完整工具名，流式解析故意保守，不去猜）。
- 体检失败**一次**即进 10 分钟冷却（真实调用要连续失败两次才冷却）：体检是一次刻意的测量，不该等第二次证据。
- 思考挡位在**不受支持时会静默退化**：上游对不认识的 `reasoning_effort` 不报错，只回落到它自己的默认值（实测 `zzz-nonsense` 与不传几乎一致）。所以 XIOM 只转发有依据的挡位，不去猜。
- 账本按天一个文件、保留 30 天（Pro 保留 10 年）；模型目录与账本都是本机明文文件，不加密（里面没有凭据）。
- 请求体上限 **32 MiB**（`XIOM_GATEWAY_MAX_BODY_MB` 可改）：超过的请求立刻回 `413`，说清上限与怎么调，不会把进程顶住、也不会被转发给上游。`GET /health` 的 `limits.maxBodyBytes` 公布当前值（字节）。
- 回包也有上限：非流式 **64 MiB**（`XIOM_GATEWAY_MAX_REPLY_MB` 可改，超出回 `502`），流式缓冲与模型列表/体检回包各 **8 MiB**。转发请求时不带客户端的 `accept-encoding`（上游因此不会回 gzip），重建过的流式应答不转发上游的 `content-length`。
- 非流式请求有 120 秒的「整段回答」上限（超时即 504）：如果要让模型写很长的非流式内容，请改用流式，或调大 `XIOM_GATEWAY_NONSTREAM_MS`。
- 渠道熔断是**本机进程内**的判断（内存计数 + 目录冷却），重启 XIOM 会清掉失败计数（冷却截止时间仍在目录里）。
- 渠道熔断按「模型名的渠道前缀」归并，所以同一个渠道的不同账号共享这一个开关；它**不区分是哪个账号坏了** —— 账号级证据由下面的「凭据哨兵」与账本的 `accounts` 列补上（见 6.10）。
- 凭据哨兵**只读** `channel-pack/state.json`、只按 `expiresAt` 算天数，不猜测、不自动刷新、不外推；没有 `expiresAt` 的账号记为「无期限」，不当作健康也不当作过期。
- 「整个渠道无凭据可用」只在**该渠道所有账号都已过期**时成立：一个渠道有 2 个账号、坏 1 个仍然算健康（池子会自动换号）。

### 4.8 上下文兜底的三个前提

1. **窗口表要你自己写。** 账号池的 `/v1/models` 只给 id/object/created/owned_by，没有上下文长度，XIOM 也不去猜 —— 不写 `context.json` 就只有被动兜底（上游报错了帮你翻译），没有主动拦截。
2. **直连上游（`别名/模型`）只认显式条目。** 别名后面对接的是别人家的端点，用池子的 `default` 去套它是瞎猜；要拦就得在 `context.json` 的 `models` 里按 `别名/模型` 全名写一条。
3. **token 数是估算的。** 按 4 字符 ≈ 1 token 粗估，中文与代码会偏；它的用途是「别把明显超长的请求送去浪费一次调用」，不是精确计费。
## 5. 配置文件地图

下表的 `%APPDATA%\XIOM\` 在**便携版**里整体换成 `<exe 所在目录>\XIOM-data\`（见 6.14）。

| 文件 | 内容 | 谁写 |
| --- | --- | --- |
| `%APPDATA%\XIOM\xiom\settings.json` | 网关开关/端口/key 密文/关窗行为（`gatewayKeyEnc`、`closeToTray`…） | 宿主 + 池子（池子会用自身快照整体重写，**勿存自定义键**） |
| `%APPDATA%\XIOM\xiom\ui-theme.json` | 顶栏主题 `{theme}` | 宿主 sidecar |
| `%APPDATA%\XIOM\xiom\embeddings.json` | 可选向量上游 `{base,key}` | 用户手写 |
| `%APPDATA%\XIOM\xiom\context.json` | 可选上下文窗口表 `{default, models}`（不写就不做主动超窗检查，见 6.13） | 用户手写 |
| `%APPDATA%\XIOM\xiom\keys.json` | 附加网关密钥（**只有 sha256 + 明文提示片段**）+ 全局并发上限 + 每渠道并发 `perChannel` | 宿主 sidecar |
| `%APPDATA%\XIOM\xiom\logs\xiom-YYYY-MM-DD.log` | 运行日志（保留 7 天，密钥已脱敏） | 宿主 |
| `%APPDATA%\XIOM\xiom\snapshots\<fileId>\*.json` | 配置快照（每个含 full content + sha256） | 宿主（`snapshot.mjs`） |
| `<桌面>\XIOM-诊断-YYYYMMDD-HHMMSS.zip` | 诊断包（脱敏，见 3.3） | 宿主按需生成 |
| `%APPDATA%\XIOM\xiom\usage\usage-YYYY-MM-DD.jsonl` | 用量账本，一天一个文件，每行一次调用（无对话正文），保留 30 天（Pro 保留 10 年） | 宿主（`usage.mjs`） |
| `%APPDATA%\XIOM\xiom\catalog.json` | 模型能力目录：实测延迟、成功/失败数、工具/只推理标记、别名/收藏/隐藏、冷却截止 | 宿主（`catalog.mjs`） |
| `%APPDATA%\XIOM\xiom\pool\.xdpool\aggregate.json` | 聚合渠道 store：路由链、API Key、中继端口 | 池子 |
| `%APPDATA%\XIOM\xiom\pool\channel-pack\state.json` | 账号索引（每个账号含各自 `expiresAt`） | channel-pack（XIOM **只读**，见 6.10） |
| `%APPDATA%\XIOM\xiom\pool\.xdpool\channel-usage.json` | 每渠道调度策略 | 池子 |
| `%APPDATA%\XIOM\xiom\pool\.credentials.yaml` | 真实凭据（records + legacy refs） | channel-pack |
| `%APPDATA%\XIOM\xiom\pool\migrated.json` | 旧目录拷贝完成的时间与条目 | 宿主（`pool-home.mjs`） |

## 6. 关键机制

### 6.1 配置快照 + 一键回滚
顶栏「快照」按钮：`aggregate.json` / `state.json` / `channel-usage.json` 三份各存快照（另有 XIOM 自己的 `routing.json` 与 `catalog.json`）。启动、退出各存一份，之后每 2 分钟一份（**内容未变则跳过**），每个文件最多 40 份。回滚前先自动存一份 `pre-restore`（回滚本身可再回滚），恢复为原子替换，完成后提示重启（面板内有「立即重启 XIOM」）。不存在的文件也记录为「当时不存在」，所以误删同样能回滚。脚本/单元测试：`snapshot.mjs`、`scripts/test-snapshot.mjs`。

### 6.2 关窗到托盘
关闭窗口 → 窗口隐藏，网关继续跑（首次会弹气泡提示）；彻底退出用托盘菜单「退出」。托盘菜单可勾选「关闭窗口时缩到托盘」取消该行为，另有「开机自启」。

### 6.3 凭据自动修复
`repair-accounts.mjs` 在启动时扫描 `.credentials.yaml` 里的 `<PREFIX>_ACCOUNT_<HEX>` 引用，把缺失的账号行补进 `state.json`（**只增不删**，写前备份 `state.json.before-repair.bak`）；随后宿主预热各 store。账号索引与凭据不一致时会通过 `/xiom/info` 的 `warnings[]` 在界面顶部提示。注意：channel-pack 的 `account.list` RPC 必须带 `provider` 参数，不带时永远返回空列表——核对账号数请读 `state.json` 或看界面。

### 6.4 多密钥、限额与局域网共享
顶栏「密钥」面板：新建附加密钥、停用/启用、删除、给每条密钥设「每分钟请求数」和「并发数」，以及全局并发上限。
- 磁盘上只存 sha256（`keys.json`），明文只在新建那一刻显示一次；丢了只能重新生成。
- 主密钥始终有效，所以给别的设备发附加密钥时不必外传主密钥。
- 超出限额返回 429 + `Retry-After`；被限流**不计入**该密钥的失败数。
- 「网关」页把监听地址改成 `0.0.0.0` 保存后，`/health` 的 `lan` 与面板、托盘「复制局域网地址」会给出 `http://<局域网 IP>:8326/v1`。Windows 防火墙首次可能弹窗，需要允许专用网络。
- 局域网暴露即意味着同一网段任何人都能拿 key 来调你的账号池：务必给每台设备单独发密钥、设好限额，用完即停用。
- **免费版的上限（真实会拦，不是文案）**：监听地址只能是 `127.0.0.1`；自建上游 3 个；附加密钥 3 条（主密钥始终有效）。超过时的返回是 `402` + `{needPro:true, feature, offers}`，界面会把授权面板弹出来。Pro 这三项都不设上限。

### 6.6 用量账本（顶栏「用量」）
每一次真正打到上游的调用落一行账：时间、接口路径、模型、渠道、密钥标签、状态、总耗时、首字节、输入/输出 token、其中**推理 token** 与**缓存命中 token**、是否流式/是否被中止、错误摘要。落在 `usage/usage-YYYY-MM-DD.jsonl`（按天一个文件；**免费版保留 30 天**，Pro 保留 3650 天，超出按当前窗口自动修剪），**不落对话正文**——这台机器上的账本只回答「谁花了多少」，不该变成聊天记录。
- 面板长列表分批渲染：「归因」先显示 14 项、「最近调用」先显示 12 条，其余点「显示更多」追加（每次 +30 / +40），重新载入回到首屏；模型目录同理（首屏 60 行，每次 +60）。点开一条调用记录的详情里有「决策说明」，即账本 `routeTrace.routeSummary` 的中文内容。
- 面板：7 天 / 30 天切换；（Pro 另有「导出报表」，把当前窗口压成一份 Markdown：总览 / 按模型 / 按渠道 / 按天，见 6.17）；调用数、失败数、成功率、入/出 token、其中推理 token、缓存命中 token、**解码速率（tok/s）**、平均首字节与全程；按「模型 / 密钥 / 渠道 / 接口」四种口径归因（每行也带 tok/s）；按天列表；最近调用；「导出 CSV」（12 列，直接落到下载文件夹，同名自动加 ` (1)`）。
- 解码速率的算法：`(输出 token) ÷ (总耗时 − 首字节)`，只统计首字节之后至少 200ms 的样本 —— 40ms 吐出 12 个 token 是测量误差，不是「三百 tok/s 的神模型」。样本不足时显示 `—`，不编数字。
- 和侧栏「渠道明细」的分工：那一页是上游自己的内存统计（最近 2000 次，重启清零，带区域视图与「重试成功」），本页是**落盘 30 天的权威账本**（按密钥与协议归属、含未到上游就被拒的 401/429、可导出）。两者都留着：短窗口排查看「渠道明细」，算账与追责任看「用量」。
- 路由轨迹：别名调用的响应带 `x-xiom-selected-model`、`x-xiom-selected-channel`、`x-xiom-degraded`、`x-xiom-alias` 与纯 ASCII 的 `x-xiom-route-summary`（`alias=…; selected=…; channel=…; score=…; candidates=N; skipped=cooling:2,over_budget:1; attempts=…; degraded=…; error=…`）；账本同一行的 `routeTrace.routeSummary` 保存中文说明：选中渠道与得分、各跳过原因的中文计数（冷却中、超出预算、付费兜底关闭、价格未知等）、尝试次数、是否降级、错误码人话。
- 不计入账本：`/health`、`/v1/models` 这类不产生 token 的读接口。
- 已知边界：token 数从上游响应里读（`usage` 块，含嵌套的 `prompt_tokens_details.cached_tokens` 与 `completion_tokens_details.reasoning_tokens`；也认 `prompt_cache_hit_tokens`、`cache_read_input_tokens`），有些渠道流式末尾不给 usage，这类行 token 记 0 而不是去猜。`/v1/chat/completions` 的**流式**调用只学到 token 与延迟，学不到「是否支持工具」。

### 6.7 模型能力目录 + 一键体检（顶栏「模型」）
以「XIOM 见过的模型」为单位记事实：滚动平均首字节、成功/失败次数、最后错误、是否支持工具调用、是否只回推理、体检结果、冷却截止时间；可给模型起**别名**、标**收藏**、**隐藏**（隐藏的模型默认不出现在 `/v1/models`，加 `?all=1` 才列）。这些都会立刻反映在 `/v1/models` 每一项的 `xiom` 块里。
- **没有账号的渠道会自己清掉**：启动 8 秒后、以及之后每 60 秒账号集合一变，XIOM 拿「池子登录通道名单」减去「还有账号的渠道」，把剩下的渠道的模型从 `catalog.json` 删掉并写盘（日志：`已清理无账号渠道的模型 N 个（渠道名）`）。只动 XIOM 自己的目录，不碰池子文件；渠道重新登录后模型随池子刷新再出现。读不到账号时整批跳过，绝不用空集合当「全都没账号」。面板默认也不列这些行，可点「含无账号」展开核对。
- 「全量体检」用一句 `ping`（`max_tokens: 8`、`temperature: 0`）把上游全部模型量一遍（并发 6，每个 12 秒上限），面板有进度（done/total、可用/不可用），结果写进目录并**当场把失败的模型打进 10 分钟冷却**。实测 70 个模型约 75 秒，可用 43 / 不可用 27。
- 目录跨重启保留（`catalog.json`，写入 500ms 防抖 + 原子替换）；重启后仍在冷却窗口内的模型会被自动重新置为冷却。
- 与网关健康表的关系：健康表在内存里（`/v1/models` 的 `xiom.state` 与 `?healthy=1` 用它），目录是它的持久化影子与历史。

### 6.9 死渠道快速失败 + 渠道熔断
池子最坏的情况不是「报错」，而是**什么都不回**：凭据过期的渠道会把请求挂住（实测 `loomy:spark-x` 90 秒零字节），而原来的非流式路径只受 300 秒总超时约束——调用方在那里白等五分钟。
- **非流式也有看门狗**：非流式没有中间字节，所以那 120 秒（`XIOM_GATEWAY_NONSTREAM_MS`）是「整段回答」的期限，超时立刻 504 `upstream_slow`，文案直接说明"这个渠道是死的不是慢的"。流式仍是三道闸：首字节 45s / 空闲 60s / 总 300s。
- **渠道级熔断**：同一个渠道（模型名冒号前那段，如 `loomy`）连续 3 次**渠道级**硬失败（5xx / 429 / 408 / 超时 / 「无可用凭据」「余额不足」这类文案），且至少涉及 2 个模型，就把整个渠道停 10 分钟。停用期间该渠道的请求**立即** 503 `channel_cooling_down`（实测 <700ms 返回），不再逐个模型等超时；提示里会给出同家族还能用的模型。
- 单模型连败只停那个模型（两次即冷却 10 分钟），不会被误判成渠道故障。
- 渠道被停时，它名下的模型也会以同一截止时间写进 `catalog.json`，所以「模型」面板显示「冷却中」、`/v1/models?healthy=1` 也不再推荐它们；重启后冷却时段继续有效。
- 流式流量现在也进健康表（此前只有非流式调用会记账，流式失败无人知晓）。
- 可用环境变量调：`XIOM_GATEWAY_NONSTREAM_MS`（默认 120000）、`XIOM_GATEWAY_CHANNEL_FAILS`（默认 3）、`XIOM_GATEWAY_CHANNEL_COOLDOWN_MS`（默认 600000）。

### 6.10 账号凭据哨兵 + 账号级归因
池子最安静的故障是**凭据过期**：账号还在、卡片还写「已连」，但它名下的模型会从 `/v1/models` 里悄悄消失（实测 loomy 凭据过期 15 天、16 个模型全消失，日志里零条相关记录）。两件事补上：
- **哨兵（只读）**：`accounts.mjs` 每 10 分钟读一次 `channel-pack/state.json`，按 `expiresAt` 分四态：**已过期 / 24 小时内过期 / 正常 / 无期限**。状态变化才写日志（`[xiom] accounts: loomy/cred-18f086d5 ok -> expired (已过期 0h)`），不会刷屏。
- **顶栏徽章**：有问题时出现红色胶囊「凭据 1 过期」，点开是「账号凭据健康」面板：按渠道分组、每个账号的状态胶囊 + 剩余时长 + 到期时刻；整个渠道全过期时红字标「整个渠道无凭据可用：loomy（这些渠道的模型已从 /v1/models 摘掉）」。托盘菜单也有同名入口。
- **出口一致**：`/v1/models` 每条模型的 `xiom` 里多出 `credential: 'expired' | 'ok' | 'missing'`，整渠道过期时 `state: 'dead'`。**默认不列出这类渠道的模型**（`xiom.deadModels` 说明摘掉几条，`xiom.deadProviders` 点名渠道），排查时加 `?all=1` 仍能看到它们；`?healthy=1` 同样剔掉；`/health` 与目录冷却口径一致。
- **「试刷新」是真核验**：`POST /xiom/accounts/refresh` 调上游 `account.refresh` 前后比自己读到的 `expiresAt`。上游常年回 `{"success":true}` 而时间**一毫秒不动**（实测 loomy），这时面板直接说「上游说成功了，但 expiresAt 一个毫秒都没动 —— 这是假成功：请到『登录通道』重新授权这个账号。」，不把假的成功当成功。
- **账号级归因进账本**：上游错误串里本来就带账号标签（`after 1 account(s) [176****6560#59f7581a]`），以前被丢掉；现在 `accountTag()` 抽出来写进账本每行的 `account` 字段，顶栏「用量」面板有「账号」维度，CSV 第 4 列是 `accounts`（形如 `176****6560#59f7581a:3; (unknown):1`）。成功调用没有账号归属（上游不回），所以只对失败有意义。
- 阈值与缓存：24 小时算「即将过期」，快照缓存 30 秒（面板上是「重新读取」强制刷新）。
- **刷新判定不会早于上游落盘**：池子先回包、后写 `expiresAt`，所以「试刷新」在回读时最多等 5 次（约 1.6 秒），有效期一动就停 —— 不会把成功的刷新说成假成功。同一账号同时只允许一个刷新，第二次点回 `409` 并提示正在刷新。
- **修复索引写盘要有退路**：`state.json` 的原子替换在 Windows 上被占用（杀软、索引器）时短暂重试；写不成只返回原因，不会让 XIOM 起不来。`.before-repair.bak` 只保留第一份（索引坏掉之前的那一份）。
- 一句话边界：**它只告诉你哪个账号该重新登录，不会替你登录、不会替你改凭据文件。**

### 6.5 为什么壳自己的设置不写 settings.json
池子会用自身快照**整体重写** `settings.json`，写进去的自定义键会在下次启动被抹掉。因此壳的偏好（主题等）一律走 `ui-theme.json` 这类 sidecar。

### 6.12 渠道级并发上限（一个慢渠道不能拖垮整条线）

以前只有全局并发（默认 32，`keys.json` 的 `maxConcurrent`），一个卡住的渠道能把这 32 个槽位全占满，其它渠道一起等。现在多了一层**按渠道**的上限：默认每渠道 8 个在跑请求，超出的请求**最多等 1 秒**（`channelWaitMs`），还没空位就回 `429 channel_busy` 并带 `retry-after`，正文说清是哪个渠道满了，例如 `channel “trae” is already running 8 request(s) (cap 8); retry shortly, or pick another model`（网关的接口报错统一用英文，方便客户端日志与脚本匹配）。

- 渠道 = 模型名的冒号前缀（`trae:deepseek-v4` → `trae`）；直连通用上游的别名同理（`openai/gpt-4o` 归到 `openai`）。
- 排队与拒绝都只影响请求本身，不影响账号健康、余额与熔断计数。
- `0` 表示关掉这一层（老装机升级上来的行为完全不变）；取值范围 1..64。
- 改法：网关页的并发设置（`PATCH /xiom/limits` 或 `keys.json` 的 `perChannel`），`/health` 的 `channelLimits.perChannel` 与 `channelLimits.inFlight` 会报当前值以及每个渠道正在跑几个。

### 6.13 上下文与 `max_tokens` 兜底

上游对超长请求的报错通常是英文、套两层 JSON、还带着内部字段名，客户端看到只会得到一句没头没尾的 400。现在网关在两头都做了兜底：

**被动的（永远生效，不需要配置）**：上游回「context length / too many tokens / input is too long / 上下文超限」这类错误时，改写成一句人话，例如 `the request is too long for “trae:deepseek-v4”: it does not fit the context window. Shorten the prompt or lower max_tokens. Upstream said: This model's maximum context length is 8192 tokens…` —— **上游原话保留**在末尾。不认识的错误一律原样透传，不会被瞎改写。

**主动的（需要一份 `context.json`，不写就不检查）**：放在数据目录（默认 `%APPDATA%\XIOM\xiom\context.json`），格式：

```json
{
  "default": 128000,
  "models": {
    "trae:deepseek-v4": 64000,
    "openai/gpt-4o-mini": 128000
  }
}
```

写了之后，入站请求会被估算 token 数（按字符量粗估，约 4 字符 = 1 token）：

- 输入本身就超窗 → 直接 400，说清「约 N tokens，模型窗口 M」，不浪费一次上游调用（实测：`the request is about 140 tokens, which does not fit the 64-token context window of “buddy:hy4flash-free”. Shorten the prompt, then retry.`）；
- 输入 + `max_tokens` 超窗 → 把 `max_tokens` 夹到剩余额度（不低于 256），并在响应头打 `x-xiom-max-tokens-clamped: <夹后的值>` 说明被改过（三种协议都加，实测窗口 64 时 `max_tokens: 4000` → 头值 256）；
- 没超窗、或者没配 `context.json` → 一个字节都不动（升级上来的老装机行为不变）。

`/health` 的 `contextWindows` 字段会说清来源：`unknown`（没配）、`context.json`（读了文件）。
### 6.14 便携模式（免安装，数据跟着走）

产物 `release\XIOM-Portable-<版本>.exe`（`npm run dist:portable`）是一个**单文件免安装 exe**：双击即用，不写 `%APPDATA%`、不建开始菜单项。

- 判据（`main.mjs` 顶部，`app.setPath('userData', …)` 之前）：`process.env.PORTABLE_EXECUTABLE_DIR`（electron-builder 的 portable target 会设，指向用户放 exe 的真实目录，因为运行时其实解压到 `%TEMP%`）→ 数据放 `<exe 目录>\XIOM-data\xiom\`；
- 解包运行（比如装了 `--dir` 版本）另可用标记文件：exe 旁放空文件 `portable.flag` 或 `xiom-portable.json`；
- `GET /xiom/info` 现在多一个 `portable: true/false`，诊断包的 manifest 也照实记录；
- 端口与设置照旧：UI 8325 / 网关 8326 / relay 8331。**同时跑便携版和安装版会抢 8326**，先关一个——1.1.5 起即使抢了也不会哑掉：网关会换端口并把新地址写在卡片和自检里（见 §6.15）；
- 便携版启动比安装版慢约 30 秒（117 MB 单文件要先解压到临时目录，这是 portable 格式的固有代价）；
- 数据带走 ≠ 凭据解密：DPAPI 与机器/用户绑定，换机器后要在「登录通道」重新登录（这是设计，不是缺陷）。

### 6.15 端口被占用时（1.1.5 起）

XIOM 对外用三个端口：界面 8325、网关 8326、池子 relay 8331（内部）。池子自己的**默认 relay 端口也是 8326** —— 和网关公布出去的号码一样，谁先起来谁占住它，所以「端口被占用」在默认配置下是常事，不是意外。

- **网关（8326）**：绑定失败先找出占用者（`netstat -ano` + `tasklist`/`wmic`，显示成 `XIOM.exe（PID 56556）`），再换到 8326 之后第一个空闲端口，并把一句中文说明放进网关卡片与自检：`8326 被 … 占用，网关这次改用 8340 —— 客户端要把地址改成 http://127.0.0.1:8340/v1（密钥不变）；占用解除后重启会回到 8326`。`settings.json` 里存的是**意图**（你填的端口），一次性的占用不会把它改掉。**地址变了要自己去改客户端**：XIOM 不会去改任何客户端里的 Base URL。在网关页把端口填回 8326 并保存即可重试，仍被占则返回 409 并带原因。
- **界面（8325）**：取端口的顺序是 **8325 → 上次用过的（记在 `%APPDATA%\XIOM\xiom\ui-port.json`）→ 8350 起第一个空闲端口**，用哪个就记哪个。渲染层存储跟着 origin 走，**换端口等于换一个应用**（页签、备份历史会像是第一次运行）——所以只在被占时才挪，占用一解除就回到 8325，原来的页签与备份历史也跟着回来。仍然一个都拿不到才退回临时端口（此时界面能用，但存储不落地）。
- **relay（8331）**：由宿主分配，避开网关端口。每次先试 8331，被占（常见原因：上一轮自己刚退出、端口还没放手）会等 1.2 秒复探一次，再顺延到 8332 起第一个空闲端口。**顺延结果不写进设置**，所以下次启动还是先试 8331 —— 这样不会每重启一次就把内部端口往前挪一格。实际端口看自检面板的「监听端口」一行，或 `GET /plugins/dsh-xdpool/relay`。
- 常见占用者：同一台机器上同时开着**安装版和便携版**；上一次退得不干净的 `XIOM.exe`（托盘里还有图标就是它）。任务管理器里结束残留的 `XIOM.exe`，网关就会回到 8326。
- 日志里查这件事：`[xiom] ui port … is taken by …`、`[xiom] gateway cannot listen on … — held by …`、`[xiom] gateway moved to …`、`[xiom] relay port … is taken; using …`。日志现在按本地时间写（1.1.5 起），文件在 `%APPDATA%\XIOM\xiom\logs\`。

#### 6.15.1 中继守护（1.3.6 起）

中继的端口记在**池子自己那份文档**里（`pool\.xdpool\aggregate.json` 的 `relay.port`），而 XIOM 只借用不拥有它 —— 这就是它能被别人改坏的原因：池子读不到端口号时会回落到默认的 **8326**，也就是 XIOM 网关公布出去的号码；而 XIOM 的「网关」卡片本来就把 8326 显示给用户（那张卡片说的就是网关）。于是**任何一次把卡片上的号写回中继配置的保存**，都等于让中继自己去绑网关的端口：`EADDRINUSE` → 中继干脆不监听 → 网关的上游还指着开机时选定的那个端口 → 所有渠道调用 `ECONNREFUSED`。

实测（2026-12-11 22:45）：启动时 8331 被上一轮进程占着，中继落到 8332；之后文档被改成 8326，中继停了，自检只剩一行「连不上池子中继：`connect ECONNREFUSED 127.0.0.1:8332`」，`/health` 里 buddy/minimax 的 `lastError` 是同一条 errno，**只有重启 XIOM 才能恢复**。

1.3.6 起由 `relay-guard.mjs` 守着，不需要用户干预：

- **谁说了算**：端口由 XIOM 决定（避开网关端口），中继守护把它当成不变式 —— 池子的文档说「不监听 / 跑在别的端口 / 被关掉了」都算异常，不是「用户的配置」；
- **怎么修**：先按 XIOM 认定的端口重新绑（绝大多数情况是文档被改了号，绑回去就好）；只有那个端口**真的**被别人占住，才顺延到下一个空闲端口，并且**跳过网关端口**；
- **网关跟着走**：网关的上游地址与中继 key 都是每次请求现读的（不再在启动时冻结成字符串），所以中继换号不等于断线；
- **什么时候修**：启动后立刻一次 + 每 20 秒一次；点「自检」时也会先修一次再判红。绑定失败有 5 分钟冷却 —— 必然失败的绑定不该每 20 秒往日志里写一行。
- **手上有按钮**：托盘 →「检查 / 修复池子中继」，会直接说现在是「中继正常 127.0.0.1:8332」还是「已修复」/「原端口被占，已换号」。自检的「监听端口」一行在本次运行修过中继时会附上次数。
- **日志**：`[xiom] 中继守护：中继跑在 8326，不是 XIOM 要的 8332，重新绑到 8332`、`[xiom] pool relay re-asserted on 127.0.0.1:8332 (tick)`、`[xiom] pool relay moved to 127.0.0.1:8337 (tick)`、`[xiom] pool relay still down (tick): …`。

### 6.16 代码拆分（为什么 2026-12 之后文件变了）

`gateway.mjs` 曾 2,239 行。现在：

| 文件 | 职责 |
| --- | --- |
| `gateway.mjs`（约 3,280 行） | 监听、鉴权、限额与渠道并发、代理、`/v1/responses` 的会话存储与流式、模型列表与探测 |
| `gateway-anthropic.mjs`（约 286 行） | Anthropic Messages 的全部翻译（请求体、工具、stop_reason、流式事件、reasoning 兜底），通过 `createAnthropicTranslator(deps)` 显式注入依赖 |
| `logging.mjs`（约 100 行） | 按天日志、7 天保留、`registerSecret` + 脱敏 |

拆分原则：**只拆能显式注入依赖的层**。`/v1/responses` 与 `responseStore`、`chatStream`、`trace` 互相咬合，硬拆会把共享状态复制成两份 bug，所以留在原处。`npm test` 当前测试集合（含四协议形状/流式/工具/错误面/授权与额度/账本窗口与报表）是拆分的验收标准；测试文件由 Node 自动收集，不在文档中固定条数。

### 6.17 授权与 Pro（1.2.0 起，1.3.0 补实闸门）

**卡密是离线签名串，不是在线账号。** 形如 `base64url(payload).base64url(ed25519-signature)`，产品里只内置公钥（`pro.mjs` 的 `PUBLIC_KEY_PEM`），私钥只在卖方机器上。所以：断网、内网、飞行模式都能激活和验证；验签失败、过期、绑机不符、文件损坏 **一律安静降级为免费版**，绝不抛异常、绝不阻塞启动。

- 存储位置：`%APPDATA%\XIOM\xiom\license.key`（便携版 `<exe 目录>\XIOM-data\xiom\license.key`）。
- 校验时机：启动时读一次；之后每次 `GET /xiom/license` 与每个闸门判定都基于内存里那份授权。
- **激活失败不会顶掉好授权**：`activate` 先验后写，验不过就不落盘，内存里原来那份继续有效。
- `previewToken`（面板里的「验证」）只读，不写盘。

**免费版不阉割既有功能。** 网关、路由、账号池、密钥限流、用量账本（30 天）、模型体检、配置快照、诊断包全都在免费版里。Pro 只解锁七位「团队 / 规模化」能力：

| 功能位 | 免费版 | Pro | 闸门位置 |
| --- | --- | --- | --- |
| `lan-share` 局域网共享 | 只能 `127.0.0.1` | 任意网卡 | `POST /xiom/gateway` host ≠ 回环 → 402 |
| `multi-upstream` 上游数量 | 3 个 | 不限 | `POST /xiom/upstreams` action=add 第 4 个 → 402 |
| `unlimited-keys` 网关密钥 | 主密钥 + 3 条附加 | 不限 | `POST /xiom/keys` action=create 第 4 条 → 402 |
| `chain-routes` 路由链条数 | 1 条 | 不限 | 渲染层拦 `POST /plugins/dsh-xdpool/combos/save`；启动/激活/注销时裁 `aggregate.json` |
| `ledger-export` 账本 | 30 天、只能导出 CSV | 3650 天 + 每天自动生成 Markdown 报表 + 可导出 | `GET/POST /xiom/report`、`usage.csv?days` 被夹到 30 |
| `pool-warm` 渠道预热 | 不跑 | 启动 4 秒后 + 每 30 分钟各测活一次 | `POST /xiom/warm` → 402 |
| `priority-support` 优先支持 | — | 私有 issue / 远程协助 | 无代码闸门（承诺项） |

**路由链裁剪是可回退的。** 免费版把链裁到 1 条之前，先把整份 `aggregate.json` 备份成 `aggregate.json.over-limit.bak`，日志写 `[xiom] chain limit: kept N of M chains in <file> (free tier; original saved as .over-limit.bak, reason=...)`。买了 Pro 或回退版本都能原样找回——**不会静默删掉用户的规则**。

**启动顺序有一处容易踩的坑（1.3.0 修）**：`usage.prune()` 原先跑在授权读取之前，那一刻窗口还是免费版的 30 天，Pro 用户每次重开软件都可能丢掉 30 天前的账本且找不回。现在固定为 **读授权 → 按档位设窗口（`setKeepDays`）→ prune**。

**激活/注销立即生效，不用重启**：激活后放开链上限、账本窗口、启动预热定时器；注销后退回 1 条 / 30 天（链照旧先备份，账本等下次 prune 再收）。

**自检第 8 行（`license`）永远 `ok:true`** —— 免费版是完整可用的软件，不是故障态，不该出红。detail 会写档位、剩余天数、路由链现状、以及 Pro 的预热结果，全部取自运行时。

**报表落在哪**：`%APPDATA%\XIOM\xiom\reports\xiom-report-YYYYMMDD.md`（同一天覆盖，自动清 90 天前的）。触发点是启动 90 秒后一次 + 每 6 小时一次 —— 用户机器不会整天开着，所以不锚 0 点。

## 7. 对上游的改造（全部在构建期脚本里，源码可回滚）

`npm run strip`（= `predist`，19 个脚本按序执行：前 18 个为补丁脚本，全部幂等、支持 `--dry`、写前备份 `*.orig-*`；最后 1 个为打包前校验脚本）：

| 脚本 | 作用 |
| --- | --- |
| `strip-community.mjs` | 去掉「点 Star」「交流群」、二维码资源、26 条 locale、更新面板外链、宿主品牌替换成 XIOM、版本号钉到 `package.json` 的 `version` |
| `patch-usage-strategy.mjs` | 让每渠道「账号使用方式」真正生效（见 4.5） |
| `patch-combo-platforms.mjs` | 组合成员的展开要认得登录渠道（否则 `trae:x` 被改写成 `trae/x`） |
| `patch-split-platforms.mjs` | 把成员还原成编辑器分组时保留 `channel:model` 形式 |
| `patch-chain-catalog.mjs` | 链路目录拿到登录渠道名单（上游只给了个返回 `[]` 的占位） |
| `patch-catalog-refresh.mjs` | 成员变了但 id 与数量没变时也要刷新目录（上游只比较 id 与长度） |
| `patch-host-roster.mjs` | 登录渠道名单按渠道累积，不要因 60 秒缓存而闪空 |
| `patch-lane-cache.mjs` | 未就绪渠道的「空模型列表」不要被缓存 60 秒 |
| `patch-test-model.mjs` | 「账号池 → 测试」要探测账号真能调的模型（不是目录里第一个） |
| `patch-failure-reason.mjs` | 渠道类模型失败时显示上游真实原因，而不是笼统错误 |
| `patch-channel-prefix.mjs` | 失败信息里渠道前缀被打印两遍（`codearts: codearts: …`） |
| `patch-minimax-tool-name.mjs` | MiniMax 的 SSE 丢了 `tool_call.name`，补回 |
| `patch-backup-crypto.mjs` | 备份加解密下沉到后端 |
| `patch-pool-display.mjs` | 账号池显示修复（今日已领、签到状态、凭据到期标识、冷启动「预热中」自愈） |
| `patch-app-icon.mjs` | 侧栏品牌图标换成应用图标 `/icon.png` |
| `patch-brand-icon-only.mjs` | 侧栏品牌区整块置空（品牌只在顶栏） |
| `patch-remove-rail-links.mjs` | 移除无意义的「侧栏入口」开关（插件面向宿主、XIOM 里没有对象的功能） |
| `patch-rename-dashboard.mjs` | 将上游「数据看板」重命名为「渠道明细」，并在副标题与提示中注明仅内存、重启清零，指向顶栏「用量」长周期账本 |
| `verify-community-clean.mjs` | **校验脚本**（打包前闸门）：检查上游 `client.js` 与 `assets/` 是否已移除交流群、点 Star、侧栏入口、侧栏品牌块与群二维码，命中即中止打包 |

## 8. 构建与验收

完整构建（推荐，一条命令走完 依赖 → 补丁 → 测试 → 声明 → 打包 → 校验和，已开源给外部用户，见 `BUILDING.md`）：
```
npm run build:src                 # = node scripts/build-from-source.mjs
```
它内部按顺序执行：`npm ci --legacy-peer-deps` → 检查/补拉 Electron 二进制 → `npm run strip` → `node --test test/*.test.mjs`（307 例）→ `scripts/scan-secrets.mjs` → `electron-builder --win --dir` → `scripts/make-notices.mjs`（必须吃预打包的 asar）→ `electron-builder --win nsis portable` → `scripts/checksums.mjs`。实测干净树约 10 分钟。

只重打包（跳过依赖安装，node_modules 已就绪时）：
```
node scripts\build-from-source.mjs --skip-install
```
env 需要：`PATH`（含 `C:\Program Files\nodejs`）、`SystemRoot`、`ComSpec`、`windir`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP`、`ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR`、`npm_config_cache`。实测：只做安装包约 190 秒；同时做 `nsis` + `portable` 约 415 秒（产物 `release\XIOM Setup <版本>.exe` 约 130 MB、`release\XIOM-Portable-<版本>.exe` 约 117 MB）。

校验和（`release\SHA256SUMS.txt` + `release\ASAR-MANIFEST.txt`，后者含 `asar-tree-sha256`，自建者可用它逐项比对包内容）：
```
node scripts\checksums.mjs
```

静默安装并核对包内容（asar 路径**不带**前导反斜杠）：
```
spawnSync('release\\XIOM Setup 1.5.0.exe', ['/S'])                 // 约 36–44 秒
asar.extractFile(arch, 'gateway.mjs')                            // 核对代码版本
asar.extractFile(arch, 'renderer\\app.js')
```
注意：`fs.statSync(asar).size` 在 Electron 运行时里读作 0、`readFileSync` 会抛异常——必须用 `@electron/asar` 读。

UI 自动化（需要调试端口时用计划任务，不要直接 spawn，子进程会随命令结束而退出）：
```
start "" "...\\XIOM.exe" --remote-debugging-port=9339
schtasks /Create /F /TN xiom_dbg /TR <上句所在的 .cmd> /SC ONCE /ST 23:59   // 不要加 /RL HIGHEST
schtasks /Run /TN xiom_dbg
```
CDP 工具：`audit/lib.mjs`（`connect(9339)` → `{evaluate, shot, sleep}`）。**教训**：`lib.CLICK_BY_TEXT` 在窗口非前台时不可靠，验证一律用 `element.click()`。

## 9. 许可、署名、合规与风险

### 9.1 许可
- XIOM 自有代码：**MIT**（根目录 `LICENSE`，Copyright (c) 2026 XIOM contributors）。
- 上游两个 MIT 组件（声明随包发布）：XD Pool / dsh-xdpool（XDTrees）；channel-pack（Jet）。
- 随安装包 `resources\THIRD-PARTY-NOTICES.txt`：自有代码声明 + 被修改的上游文件说明 + 三个上游 + 137 个 npm 依赖表 + 许可全文索引；托盘「第三方许可与组件声明」一键打开。
- `resources\LICENSE`（本项目 MIT 全文）+ `resources\licenses\` 下 MIT / Apache-2.0 / BSD-3-Clause / ISC / 0BSD / Unlicense 全文。
- 生成器 `scripts/make-notices.mjs`（`npm run notices`）扫的是**实际打包的 asar**；正确顺序：构建 → 生成清单 → 再构建。

### 9.2 署名（为什么托盘里有「关于 XIOM」）
随包分发的 `node_modules/dsh-xdpool/lib/client.js` 等文件是 **XD Pool 的修改版**（打包前由 `scripts/strip-community.mjs` 与 `scripts/patch-*.mjs` 生成）。MIT 要求在副本中保留版权与许可声明**并注明已修改**，因此：
- 上游 `LICENSE` 原样保留在 asar 内，未被移除或替换；
- `THIRD-PARTY-NOTICES.txt` 第一节写明「哪些文件被改、改了什么、为什么」；
- 托盘「关于 XIOM」直接给出上游名称、作者、链接与 MIT 许可，用户不需要翻源码才能看到归属。

XIOM 是**独立应用**，不是 XD Pool 的官方版本，也未获其背书。上游界面里的交流群 / Star 入口在打包时被移除（那是插件面向宿主的东西，XIOM 里点它没有意义），但**署名与链接不删除** —— 删掉入口和删掉署名是两件事。

### 9.3 仓库卫生
- `npm run scan`（`scripts/scan-secrets.mjs`）扫描所有受版本控制的文件：DPAPI 块、网关密钥、`sk-*` / `sk-ant-*` / `ghp_*` / `AKIA*` / 私钥块、字面量 Bearer 与 `x-api-key`。命中即 `exit 1`；`--all` 另附「本机痕迹」（个人绝对路径、个人邮箱）提示，第三方版权行豁免。
- CI（`.github/workflows/ci.yml`）：Windows + Node 22，跑 `npm ci`（跳过 Electron 二进制下载）→ `scan-secrets` → `npm test`。
- `.gitignore` 排除 `node_modules/`、`release/`、`*.bak-*` / `*.orig-*`、验收截图，以及 `audit/` 下的一次性探针（只保留 `audit/lib.mjs` 与 `audit/wmclose.ps1`）。
- 历史里的本机网关密钥已通过 `git filter-branch` 从**全部提交**中清除（改写前的完整备份为仓库外的 `xiom-prepublic-backup.bundle`）。

### 9.4 风险声明（随 README 一起发布）
1. 账号与 API Key 由使用者自行提供，XIOM 不分发、不上传任何凭据；密钥经 Windows DPAPI 加密，只在本机本用户可解。
2. 用自动化方式登录第三方服务、聚合其额度，**可能违反该服务的用户协议**；账号封禁、费用与纠纷由使用者承担，与本项目作者无关。
3. 软件按「现状」提供，不保证可用性，也不保证不丢配置（尽管有快照与回滚）。
4. 请在**自己的账号**上使用；本项目不提供、也不鼓励共享账号或转售额度。
## 10. 一句话总结

目录收录：24 家登录通道 / 77 家外部厂商（收录不等于已验证可用，以本机连接与验证状态为准），经 8326 提供 Chat Completions、Responses（含续接）、Anthropic Messages 三套协议 + 配置快照回滚 + 用量账本（含账号归因）+ 模型能力目录与一键体检 + 凭据过期哨兵 + 意图别名（xiom/auto|coding|fast|cheap|subscription|free）与预算护栏、路由轨迹、渠道风险标签。
不能用：向量接口（默认 501，需外接向量服务）、Anthropic thinking/PDF/cache_control、Responses 持久化会话、真正的自更新通道。
