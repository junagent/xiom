
// Patch the dsh-xdpool client bundle so the 账号池 page actually shows check-in
// state and labels the credential (not the credit) expiry.
//
// Why: the page keeps a per-channel `statuses` array that nothing ever fills.
// `credits.status` (which the pack does support) is never called, so
//   今日已领 0/N            — always zero, every channel
//   今日签到 未领取          — shown while the account really is checked in
// and the chip next to the credit amount prints the CREDENTIAL expiry, which
// reads like the credit itself expiring.
//
// Idempotent: safe to run on every build; re-runs report "already applied".
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'client.js');
const backup = target + '.orig-pool-display';
const MARK = '/* xdpoolPoolDisplay */';
const dry = process.argv.includes('--dry');

const T = '\t';
const tab = (n) => T.repeat(n);

let code = readFileSync(target, 'utf8');
if (!existsSync(backup)) copyFileSync(target, backup);
if (code.includes(MARK)) {
  console.log('[patch-pool-display] already applied');
  process.exit(0);
}

const edits = [];

// 1) helper: credits.status answer -> statuses rows
edits.push([
  tab(2) + 'function expiryText(expiresAt, t) {',
  tab(2) + 'function statusesFromCredits(answer) { ' + MARK + '\n' +
  tab(3) + 'const rows = [];\n' +
  tab(3) + 'if (answer === void 0 || answer.ok !== true) return rows;\n' +
  tab(3) + 'const list = answer.value?.accounts;\n' +
  tab(3) + 'if (!Array.isArray(list)) return rows;\n' +
  tab(3) + 'for (const row of list) {\n' +
  tab(4) + 'if (row === null || typeof row !== "object") continue;\n' +
  tab(4) + 'if (typeof row.accountId !== "string" || row.accountId === "") continue;\n' +
  tab(4) + 'const status = row.status;\n' +
  tab(4) + 'if (status === null || typeof status !== "object") continue;\n' +
  tab(4) + 'rows.push({ accountId: row.accountId, ...status });\n' +
  tab(3) + '}\n' +
  tab(3) + 'return rows;\n' +
  tab(2) + '}\n' +
  tab(2) + 'function expiryText(expiresAt, t) {',
]);

// 2) the chip next to the credit amount is the CREDENTIAL expiry - say so
edits.push([
  tab(3) + 'if (minutes < 60) return minutes <= 1 ? "不到 1 分钟后过期" : `${String(minutes)} 分钟后过期`;\n' +
  tab(3) + 'const hours = Math.floor(remainingMs / 36e5);\n' +
  tab(3) + 'if (hours < 24) return `${String(hours)} 小时后过期`;\n' +
  tab(3) + 'const days = Math.floor(remainingMs / 864e5);\n' +
  tab(3) + 'return `${String(days)} 天后过期`;',
  tab(3) + 'if (minutes < 60) return minutes <= 1 ? "凭据不到 1 分钟后过期" : `凭据 ${String(minutes)} 分钟后过期`;\n' +
  tab(3) + 'const hours = Math.floor(remainingMs / 36e5);\n' +
  tab(3) + 'if (hours < 24) return `凭据 ${String(hours)} 小时后过期`;\n' +
  tab(3) + 'const days = Math.floor(remainingMs / 864e5);\n' +
  tab(3) + 'return `凭据 ${String(days)} 天后过期`;',
]);
edits.push([
  tab(3) + 'if (remainingMs <= 0) return t?.("channelpool.expiryExpired") ?? "expired";',
  tab(3) + 'if (remainingMs <= 0) return "凭据已过期";',
]);

// 3) fetch credits.status next to account.list/model.list
edits.push([
  tab(6) + 'const [accounts, models] = await Promise.all([accountsPromise.catch(() => refused("account.list failed")), modelsPromise.catch(() => refused("model.list failed"))]);',
  tab(6) + 'const [accounts, models] = await Promise.all([accountsPromise.catch(() => refused("account.list failed")), modelsPromise.catch(() => refused("model.list failed"))]);\n' +
  tab(6) + 'const statusAnswer = wantBalances ? await callPack("credits.status", { provider }).catch(() => refused("credits.status failed")) : void 0; ' + MARK,
]);

// 4) and use it
edits.push([
  tab(7) + 'balances: [],\n' + tab(7) + 'statuses: [],\n' + tab(7) + 'balancePending: wantBalances,',
  tab(7) + 'balances: [],\n' + tab(7) + 'statuses: statusesFromCredits(statusAnswer),\n' + tab(7) + 'balancePending: wantBalances,',
]);

// 5) after a claim, refresh the statuses too - every claim path funnels through refreshBalances
edits.push([
  tab(3) + 'const refreshBalances = async (provider, force, quiet = false, seq) => {\n' +
  tab(4) + 'if (!quiet) markBusy(provider, true);',
  tab(3) + 'const refreshStatuses = async (provider) => { ' + MARK + '\n' +
  tab(4) + 'const answer = await callPack("credits.status", { provider }).catch(() => refused("credits.status failed"));\n' +
  tab(4) + 'if (!mountedRef.current) return;\n' +
  tab(4) + 'const rows = statusesFromCredits(answer);\n' +
  tab(4) + 'setEntries((previous) => previous.map((entry) => entry.channel.id === provider ? {\n' +
  tab(5) + '...entry,\n' +
  tab(5) + 'statuses: rows\n' +
  tab(4) + '} : entry));\n' +
  tab(3) + '};\n' +
  tab(3) + 'const refreshBalances = async (provider, force, quiet = false, seq) => {\n' +
  tab(4) + 'if (!quiet) markBusy(provider, true);\n' +
  tab(4) + 'await refreshStatuses(provider).catch(() => void 0);',
]);

// 6) tell "no check-in API" apart from "0 of N claimed"
edits.push([
  tab(3) + 'const claimedToday = enabledAccounts.filter((account) => statusOf(account.id)?.todayCheckedIn === true).length;',
  tab(3) + 'const claimedToday = enabledAccounts.filter((account) => statusOf(account.id)?.todayCheckedIn === true).length;\n' +
  tab(3) + 'const hasClaimStatus = enabledAccounts.some((account) => statusOf(account.id) !== void 0);',
]);

// 7) the counter itself
edits.push([
  '(0, react_jsx_runtime.jsx)("span", { children: `${t?.("channelpool.claimedToday") ?? "今日已领"} ${String(claimedToday)}/${String(enabledAccounts.length)}` }),',
  '(0, react_jsx_runtime.jsx)("span", { children: hasClaimStatus ? `${t?.("channelpool.claimedToday") ?? "今日已领"} ${String(claimedToday)}/${String(enabledAccounts.length)}` : `${t?.("channelpool.claimedToday") ?? "今日已领"} —/${String(enabledAccounts.length)}（这个渠道没有签到接口）` }), ' + MARK,
]);


// 8) cold catalog: right after start the pack has not verified the model catalog
// yet, so it hands back a partial list with everything marked disabled (TRAE 0/50,
// CodeArts 2/10 instead of 7/15). This page loads the roster exactly once and then
// never again, so those numbers stay wrong for the whole session. Label the first
// minute as 预热中 and quietly re-pull the roster twice, which is what fixes it.
edits.push([
  'children: `${String(modelsEnabled)}/${String(models.length)}`',
  'children: modelsCold ? `预热中/${String(models.length)}` : `${String(modelsEnabled)}/${String(models.length)}`',
]);

edits.push([
  'children: [String(modelsEnabled),',
  'children: [modelsCold ? "…" : String(modelsEnabled),',
]);

edits.push([
  'const modelsEnabled = models.filter((model) => enabledIds.has(model.id)).length;',
  'const modelsEnabled = models.filter((model) => enabledIds.has(model.id)).length;\n' +
  tab(3) + 'const modelsCold = models.length > 0 && modelsEnabled === 0 && Date.now() - mountedAt.current < 6e4 && enabled.get(channel.id) === void 0; ' + MARK,
]);

edits.push([
  'const loginAbort = (0, react.useRef)(void 0);',
  'const loginAbort = (0, react.useRef)(void 0);\n' +
  tab(3) + 'const mountedAt = (0, react.useRef)(Date.now());',
]);

edits.push([
  tab(4) + 'loadWithRetry();\n' + tab(3) + '}, []);',
  tab(4) + 'loadWithRetry();\n' + tab(3) + '}, []);\n' +
  tab(3) + '(0, react.useEffect)(() => { ' + MARK + '\n' +
  tab(4) + 'const timers = [8e3, 3e4].map((ms) => window.setTimeout(() => {\n' +
  tab(5) + 'if (mountedRef.current) void loadWithRetry();\n' +
  tab(4) + '}, ms));\n' +
  tab(4) + 'return () => {\n' +
  tab(5) + 'for (const timer of timers) window.clearTimeout(timer);\n' +
  tab(4) + '};\n' +
  tab(3) + '}, []);',
]);

let problems = 0;
const next = edits.reduce((acc, [from, to], index) => {
  const at = acc.split(from).length - 1;
  if (at !== 1) {
    console.error('[patch-pool-display] anchor ' + String(index + 1) + ' occurs ' + String(at) + ' times, expected 1');
    problems += 1;
    return acc;
  }
  return acc.replace(from, () => to);
}, code);

if (problems > 0) {
  console.error('[patch-pool-display] aborted, target left untouched');
  process.exit(1);
}

if (dry) {
  console.log('[patch-pool-display] dry run: ' + String(edits.length) + ' edits would apply, ' + String(code.length) + ' -> ' + String(next.length) + ' chars');
  process.exit(0);
}

writeFileSync(target, next);
console.log('[patch-pool-display] applied ' + String(edits.length) + ' edits, ' + String(code.length) + ' -> ' + String(next.length) + ' chars');
