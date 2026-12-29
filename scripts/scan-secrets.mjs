// Refuses to ship a repository that carries a real secret.
// Usage: node scripts/scan-secrets.mjs          (exit 1 on any secret-class hit)
//        node scripts/scan-secrets.mjs --all    (also print the personal-path warnings)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/* Anything that looks like a credential we own. Each pattern deliberately requires real entropy:
   a documentation placeholder such as <你的网关密钥> must not trip the scan. */
export const SECRETS = [
  ["Windows DPAPI blob", /dpapi:v1:[A-Za-z0-9+/=]{20,}/],
  ["XIOM gateway key", /\bMfOs[A-Za-z0-9_-]{20,}/],
  ["OpenAI-style key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}/],
  ["Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{30,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ["Stripe secret key", /\bsk_(?:live|test)_[A-Za-z0-9]{20,}/],
  ["SendGrid API key", /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/],
  ["Twilio API key", /\bSK[0-9a-f]{32}\b/i],
  ["npm access token", /\bnpm_[A-Za-z0-9]{30,}/],
  ["PyPI API token", /\bpypi-[A-Za-z0-9_-]{20,}/],
  ["Hugging Face token", /\bhf_[A-Za-z0-9]{20,}/],
  ["Replicate API token", /\br8_[A-Za-z0-9]{20,}/],
  ["Vercel token", /\bvercel_[A-Za-z0-9]{20,}/],
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer token literal", /["']Bearer\s+(?!<|\$|\{|xxx|test)[A-Za-z0-9_\-.]{24,}["']/],
  ["x-api-key literal", /x-api-key["'\s:]+(?!<|\$|\{|xxx|test)[A-Za-z0-9_-]{20,}/i],
];

/* Not secrets, but a repository that hard-codes one machine's profile is a smell. Reported only. */
export const SMELLS = [
  ["absolute path into a personal profile", /C:[\\/]+Users[\\/]+[A-Za-z0-9._-]+[\\/]+(?!xiom)/i],
  ["personal e-mail address", /[A-Za-z0-9._%+-]+@(?:gmail|qq|outlook|hotmail|163|126)\.com/i],
];

export function scanText(text) {
  const secrets = [];
  const smells = [];
  for (const [name, re] of SECRETS) if (re.test(text)) secrets.push({ name });
  for (const [name, re] of SMELLS) if (re.test(text)) smells.push({ name });
  return { secrets, smells };
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const showWarnings = process.argv.includes("--all");
const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" })
  .split("\n").map((l) => l.trim()).filter((l) => l !== "");

/* This file necessarily contains the patterns themselves. */
const SELF = "scripts/scan-secrets.mjs";
const SMELL_EXEMPT = /^(THIRD-PARTY-NOTICES\.txt|build\/licenses\/.*|LICENSE)$/;
const BINARY = /\.(png|ico|jpg|jpeg|gif|webm|woff2?|wasm|asar|exe|zip)$/i;

const secrets = [];
const smells = [];
for (const rel of listed) {
  if (rel === SELF || BINARY.test(rel)) continue;
  const smellable = !SMELL_EXEMPT.test(rel);
  let text;
  try { text = readFileSync(join(root, rel), "utf8"); } catch { continue; }
  if (text.includes("\u0000")) continue;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const found = scanText(lines[i]);
    for (const { name } of found.secrets) secrets.push({ rel, line: i + 1, name, text: lines[i].trim().slice(0, 120) });
    if (smellable) for (const { name } of found.smells) smells.push({ rel, line: i + 1, name, text: lines[i].trim().slice(0, 120) });
  }
}

console.log("扫描 " + listed.length + " 个受版本控制的文件");
if (secrets.length === 0) console.log("没有发现凭据类内容 ✓");
else {
  console.log("\n发现 " + secrets.length + " 处疑似凭据：");
  for (const h of secrets) console.log("  " + h.rel + ":" + h.line + "  [" + h.name + "]  " + h.text);
}
if (showWarnings) {
  if (smells.length === 0) console.log("没有本机绝对路径 / 个人邮箱");
  else {
    console.log("\n提示 " + smells.length + " 处本机痕迹（非凭据）：");
    for (const h of smells.slice(0, 40)) console.log("  " + h.rel + ":" + h.line + "  [" + h.name + "]  " + h.text);
    if (smells.length > 40) console.log("  …另有 " + (smells.length - 40) + " 处");
  }
}
process.exit(secrets.length === 0 ? 0 : 1);
}
