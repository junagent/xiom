
const PORT = process.argv[2] || '58898';
const base = 'http://127.0.0.1:' + PORT;
let n = 0;
async function rpc(method, payload = {}, timeoutMs = 25000) {
  const body = { type: 'client-request', rpcId: 'audit-' + (++n), method: 'channel-pack', payload: { method, payload } };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(base + '/api/channel-pack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
    const txt = await r.text();
    let json = null;
    try { json = JSON.parse(txt); } catch {}
    return { status: r.status, json, text: json ? null : txt.slice(0, 300) };
  } catch (e) {
    return { error: String(e).slice(0, 120) };
  } finally { clearTimeout(t); }
}
const out = {};
const provs = ['codearts','trae','qodercn','loomy','buddy','minimax','raccoon','workbuddy'];
for (const p of provs) {
  const r = await rpc('account.list', { provider: p });
  const res = r.json?.result ?? r.json?.payload ?? r.json;
  let accounts = null;
  if (res && typeof res === 'object') accounts = (res.accounts || res.list || res).length;
  out['account.list:' + p] = { status: r.status, err: r.json?.error ?? r.error ?? null, raw: JSON.stringify(r.json).slice(0, 220) };
}
console.log(JSON.stringify(out, null, 1));
