# 意图别名（xiom/*）帮助

把客户端的模型名填成 `xiom/coding` 这样的**虚拟模型**，XIOM 在本机已连接的
渠道里按意图选一个实际模型执行。实际选中谁，以响应头
`x-xiom-selected-model` / `x-xiom-selected-channel` 和用量账本的路由轨迹为准；
响应体里的 `model` 也会回填实际模型（Anthropic Messages 同样回填）。
显式模型名（如 `trae:deepseek-v4`、`openai/gpt-4o-mini`）走旧路径，不受别名影响。

```bash
curl http://127.0.0.1:8326/v1/chat/completions \
  -H "Authorization: Bearer <密钥>" -H "content-type: application/json" \
  -d '{"model":"xiom/coding","messages":[{"role":"user","content":"说句话"}]}'
```

## 六个别名

| 别名 | 语义 | 注意 |
| --- | --- | --- |
| `xiom/auto` | 质量、健康、延迟、成本综合评分 | 默认排除高风险渠道（见下） |
| `xiom/coding` | 优先工具调用已验证的强模型 | 带 `tools` 时只选工具已验证者；验证超过 30 天不进工具候选 |
| `xiom/fast` | 以近期首 Token 延迟与健康为主排序 | 无延迟样本标「样本不足」，不伪造快慢 |
| `xiom/cheap` | 以预估成本排序 | 价格未知默认不进候选（fail-closed） |
| `xiom/subscription` | 只走订阅登录渠道 | 额度不可用直接报错，**绝不落到付费 API** |
| `xiom/free` | 只走免费层渠道 | 无免费候选明确失败，**绝不落到付费 API** |

别名不是新渠道：它只能选你已经登录/登记、且当前健康可用的渠道。
渠道收录数不等于可用数；未验证渠道不会因为出现在目录里就被别名选中
（风险标签未确认的默认不进自动路由）。

## 绝不偷偷花钱：护栏默认

- **付费 fallback 默认关**。生效许可 = 全局开关 **且** 每别名开关同时开启
  （面板里两处都要开）；任一层关、或每密钥护栏关，都不调用付费渠道。
  `xiom/subscription` / `xiom/free` 硬关，不受任何开关影响。
- **单次 / 单日上限**（全局 / 每别名 / 每密钥三层取最严，金额取最小）：
  调用前按预估成本拦截，超限返回 403 `budget_exceeded`，上游零调用，
  文案明示「未产生费用」。单日按账本实际成本累计；无 usage 或无价格时
  成本标未知，不编造数字冒充已花/未花。
- **价格未知 fail-closed**：付费候选查不到价格时，`xiom/cheap` 和带金额
  上限的请求默认过滤它并记 `price_unknown`。可在面板把「价格未知」改
  「放行」，或在 `routing.json` 的 `prices` 里自填价格（手工价优先于内置表）。
  「询问（当前按拦截）」目前没有交互询问，按拦截处理，不要当成已放行。
- **订阅额度未知就明示未知**：厂商不提供余量/重置时间时，界面与轨迹写
  「未知」，不用账本推算冒充余量。额度未知在评分里是中性分，不当充足。
- **降级许可**：默认允许降到较低质量档（`xiom/coding` 下限档位 3，其余 1），
  降级时响应头 `x-xiom-degraded: true`、账本轨迹标「已降级」；
  在 `routing.json` 把别名 `allowDowngrade` 设 `false` 则只留最高档。
  降级标记可通过关闭响应头开关隐藏，但轨迹仍记录。
- **风险渠道默认排除**：`terms_unverified`（条款未确认）、`avoid_auto`
  （不建议自动路由）、`manual_only`（仅手动指定）默认不进别名候选；
  前两类可在渠道行手动开启自动路由（有风险确认 + 审计记录），
  `manual_only` 永不自动，只能显式指定模型名。
- **验证过期降权**：超过 7 天未验证的渠道在评分中降权并在界面标
  「验证已过期」；超过 30 天不进 `xiom/coding` 工具候选。显式指定不受影响。

## 错误码与下一步动作

错误体含中文原因、下一步动作和 `requestId`（与响应头 `x-xiom-request-id`
一致，可拿它去账本对轨迹）。Chat/Responses 是 OpenAI 错误信封，
Messages 是 Anthropic 错误信封，`error.code` 相同。

| code | HTTP | 含义与动作 |
| --- | --- | --- |
| `no_candidate` | 503 | 没有可用候选（文案含跳过原因）。检查渠道登录/健康，或改用显式模型名 |
| `quota_unavailable` | 503 | 订阅/免费无可用渠道，不改走付费。稍后重试，或改用显式模型名 |
| `budget_exceeded` | 403 | 护栏内无候选或超单次/单日上限，未产生费用。调整上限/付费许可，或用 `xiom/subscription` |
| `price_unknown` | 403 | 付费候选价格未知被拦截，未产生费用。自填价格，或显式放行价格未知策略 |
| `risk_excluded` | 503 | 候选都被风险标签默认排除，未调用。核实标签后手动开启，或改用显式模型名 |
| `all_cooling_down` | 503 | 候选全部冷却/熔断（文案给最早恢复时间）。稍后重试，或改用显式模型名 |
| `alias_disabled` | 503 | 意图别名开关已关，不静默改道。改用显式模型名，或在设置中重新开启 |

## 响应头 `x-xiom-route-summary` 与跳过原因码

意图别名请求（开启响应头时）在 `x-xiom-route-summary` 里给出纯 ASCII 的一行轨迹，
格式固定为：

```
alias=xiom/<别名>; selected=<选中模型>; channel=<渠道>; score=<0.00>; candidates=<N>; skipped=<原因码:数量,...>; attempts=<N>; degraded=<true|false>[; error=<错误码>]
```

- `skipped=` 按原因码汇总本次被硬过滤跳过的候选数，多个原因用逗号连接，同一原因只出现一次；
  没有任何跳过时该段为空（`skipped=;` 后接下一字段）。字段值里 ASCII 以外的字符替换成 `_`，整头截断到 400 字符。
- `error=` 只在没有选中任何候选时出现，取值为上方「错误码」表的 `code`。
- 同一份轨迹的中文说明进账本 `routeTrace.routeSummary`，界面账本详情「决策说明」直接展示。

跳过原因码（`skipped=` 的键，与 `routing.mjs` 的 `SKIP` 常量及 `gateway.mjs` 的 `ROUTE_SKIP_REASON_CODES` 一一对应，契约测试锁定）：

| 原因码 | 中文说明 | 触发条件 |
| --- | --- | --- |
| `hidden` | 已隐藏 | 渠道被用户隐藏 |
| `cooling` | 冷却中 | 模型级或渠道级冷却未到期，或健康状态为 cooling |
| `unhealthy` | 不健康 | 渠道健康状态为 dead |
| `risk_tag` | 风险标签 | 标签为 `manual_only`，或不在自动安全标签内且未手动开启自动路由 |
| `alias_pool` | 不在该别名池 | `xiom/subscription` 只收 `subscription_login`，`xiom/free` 只收 `free_tier` |
| `paid_fallback_disabled` | 付费兜底关闭 | 付费候选且护栏 `allowPaidFallback` 未显式开启（默认关闭） |
| `price_unknown` | 价格未知 | 付费且价格未知，处于 `xiom/cheap` 或设置了金额上限，且 `unknownPricePolicy` 不是 `allow`（默认拦截） |
| `over_budget` | 超出预算 | 已知价格且预估成本高于单次上限 `maxCostPerRequest` |
| `context_too_small` | 上下文窗口不足 | 模型上下文窗口小于估算输入 tokens |
| `tools_unverified` | 工具能力未验证 | 请求带工具但渠道 `supportsTools` 不是 true |
| `vision_unverified` | 视觉能力未验证 | 请求带图片输入或使用 `xiom/vision` 别名，但渠道 `supportsVision` 不是 true |
| `json_schema_unverified` | JSON Schema 能力未验证 | 请求的 `response_format.type`（或 Responses 的 `text.format.type`）为 `json_schema`，但渠道 `supportsJsonSchema` 不是 true |
| `verification_expired` | 验证过期 | `xiom/coding` 带工具请求，且最近验证时间超过 30 天 |
| `downgrade_disabled` | 禁止降级 | 别名不允许降级，低于最高质量层的候选被跳过 |
| `below_downgrade_floor` | 低于降级下限 | 候选质量层低于允许降级的最低层 |
| `unknown` | 未知原因 | 轨迹里的跳过条目缺少 reason 时的兜底 |

流式请求在首块发出后渠道即锁定：中途断开不会切换到别的渠道续写，
轨迹标「中断」。首块前失败（429/5xx/超时）会换下一个候选，
每次尝试都记在轨迹 `attempts` 里。

## 轨迹与审计

每次别名请求在用量账本留一条路由轨迹：别名、实际渠道/模型、候选数、
跳过原因、尝试过程、评分、护栏、预估/实际成本、是否降级/中断。
轨迹不含 prompt 全文与密钥；可按别名/渠道/降级/拦截筛选并导出 CSV。
风险标签与自动路由开关的每次变更写审计记录，可导出 CSV/Markdown。
信任功能（轨迹、审计、风险标签、护栏）免费；Pro 只限保留期与批量导出等
规模能力，不锁安全功能。

## 开关与回滚

面板可关意图别名总开关：关后 `xiom/*` 直接报错（不静默改走显式模型），
显式模型与旧路由链照常；`GET /v1/models` 也不再列别名。
`routing.json`（别名/护栏/风险标签）纳入配置快照，可一键回滚；
回滚把别名/护栏/风险标签/审计恢复到快照时点；用量轨迹不在快照内，不会被回滚删除；回滚前会自动再存一份。

## 决策统计（`GET /health` 的 `routingStats`）

网关进程启动以来每次意图路由决策（含被护栏拦截的失败请求）都计入内存统计；
显式模型请求不计入，重启归零。`/xiom/selfcheck` 返回同一份 `routingStats`，
自检面板以「意图路由决策（本进程累计 N 次）」区块展示。

| 字段 | 含义 |
| --- | --- |
| `total` | 意图路由请求总数 |
| `since` | 统计起点（毫秒时间戳） |
| `aliases[]` | 按 `xiom/*` 聚合：`requests`、`models[{model,count}]`、`channels[{channel,count}]`、`errors[{code,count}]`、`costBasis{free,subscription,paid,unknown,none}`；按请求数降序 |
| `skipReasons[]` | 全部请求的跳过原因频次 `[{reason,count}]`，按次数降序；`reason` 即上表 16 个原因码 |
| `topModels[]` / `topChannels[]` | 命中模型 / 渠道 Top 12 `[{model|channel,count}]` |
| `costBasis` | 全局成本类型分布：`free`、`subscription`、`paid`、`unknown`、`none`（未选中任何渠道） |
| `utilization` | `free` / `subscription` / `freeOrSubscription` / `paid` 占比（0–1，四位小数） |
| `recent[]` | 最近 20 条决策（倒序）：`{at, alias, selectedModel, channel, costBasis, errorCode, skipped[]}`，`skipped` 为去重后的原因码（最多 8 个） |
