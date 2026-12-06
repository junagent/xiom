/* 给 README 加一段英文摘要。
 *
 * 为什么：这个仓库 216 行全是中文，而「local AI gateway / OpenAI-compatible proxy」
 * 这个品类的搜索、awesome list、HN / Reddit 讨论全部是英文 —— 中文 README 在那边的
 * 效果等于把门关上。不是翻译全站（维护两套会很快腐烂），是在最前面放一段能读懂的
 * 英文：它是什么、跑在哪、怎么在两分钟内验证。其余章节仍然只有中文，这在个人项目
 * 里是可接受的取舍 —— 英文读者要的是「值不值得 clone」，不是完整手册。
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const FILE = path.join(ROOT, 'README.md')
let t = fs.readFileSync(FILE, 'utf8')
const eol = t.includes('\r\n') ? '\r\n' : '\n'
const N = (s) => s.split('\n').join(eol)

if (t.includes('<!-- EN-SUMMARY -->')) {
  console.log('SKIP: 英文摘要已存在')
  process.exit(0)
}

/* 插在徽章行（第 3 行）之后的第一个空行处，也就是中文导航行之前。 */
const anchor = '**[下载最新版本]'
const at = t.indexOf(anchor)
if (at < 0) {
  console.error('MISS: 找不到导航行锚点')
  process.exit(1)
}

const block = N(`<!-- EN-SUMMARY -->
<details open>
<summary><b>English summary</b> (the rest of this README is in Chinese)</summary>

**XIOM** is a Windows desktop app that turns the model access you already have — accounts you are signed into, plus API keys you paste in — into one local **OpenAI / Anthropic-compatible endpoint** at \`http://127.0.0.1:8326/v1\`.

Point any client that accepts a custom base URL at it (Cherry Studio, Cline, Cursor, Claude Code, Open WebUI, your own scripts). It handles per-channel rate limiting by rotating accounts, circuit-breaks dead channels, and keeps a per-call usage ledger.

- **Local only.** The gateway binds to loopback. Nothing is proxied through us, and there is no account to create.
- **Free tier is not crippled.** Unlimited use, no time limit. Pro (\$7 / \$56 / \$98 / \$210 equivalent, billed in CNY) only lifts scale limits: routes per chain, upstream count, concurrent keys, LAN sharing, ledger retention.
- **Offline license.** Pro is an Ed25519-signed string you paste in. Verification happens on your machine with a bundled public key — no activation server that can be shut down.

\`\`\`bash
# 30-second check once it is running
curl http://127.0.0.1:8326/v1/models -H "Authorization: Bearer <your-master-key>"
\`\`\`

**Download:** [latest release](https://github.com/junagent/xiom/releases/latest) (Windows installer or portable exe) · **Site:** [junagent.github.io/xiom](https://junagent.github.io/xiom/) · **Guides:** [configuration](https://junagent.github.io/xiom/guide/)

> The installer is unsigned, so Windows SmartScreen will warn about an unknown publisher. Compare \`SHA256SUMS.txt\` from the release, or build it yourself with \`npm run dist\`.

</details>

`)

t = t.slice(0, at) + block + t.slice(at)
fs.writeFileSync(FILE, t)
console.log('OK: README ' + t.length + ' 字符')