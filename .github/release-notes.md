## XIOM 1.3.5 — Pro 买断定版为终身授权（含 12 个月更新）

这一版只做一件事：把买断的承诺和代码对齐。

此前文案一处写「10 年有效」、一处写「含一年更新」，发卡逻辑实际是 3650 天。现在统一为：

- **买断 = 终身授权 + 含 12 个月更新**。买断卡不写到期日，只记录 12 个月更新截止；更新期满后仍可继续使用已购版本，不锁功能。
- **已发出的 3650 天买断卡自动按终身授权对待（grandfather）**，无需换卡；即使卡面到期日已过，1.3.5 也不会判过期。
- 授权面板对买断显示「Pro · 终身 / 更新至 …」，不再误报「已到期」或快到期横幅。
- 月付、年付、团队版与 14 天试用的逻辑不变；非买断档位没有到期日仍会被拒绝。

### 升级方式

装 `XIOM Setup 1.3.5.exe` 覆盖安装即可，配置和授权都保留。便携版换 `XIOM-Portable-1.3.5.exe`，把原来的 `XIOM-data\` 目录一起带着走。

校验：`SHA256SUMS.txt` 里有安装包与便携版的 sha256；`ASAR-MANIFEST.txt` 里有 app.asar 内每个文件的哈希与整树摘要。第一次运行 Windows 会弹「未知发布者」，点「更多信息 → 仍要运行」（个人项目没有买代码签名证书）。

### 测试

授权相关 35 条测试全过，新增 6 条覆盖终身档位定义、签发 payload、新卡 20 年后仍有效、旧卡 grandfather、非买断无到期日仍拒绝与授权描述输出。

---

## English

**XIOM 1.3.5 — the Pro buyout is now a lifetime license with 12 months of updates included.**

Previously the copy said "10 years" in one place and "1 year of updates" in another, while issued cards actually expired after 3650 days. Now they agree: buyout cards carry no expiry date, only an updates-until date 12 months after issue; the purchased version keeps working after that. Cards already issued with a 3650-day expiry are grandfathered as lifetime — no reissue needed, and 1.3.5 will not treat them as expired. Monthly, yearly, team and trial plans are unchanged.
