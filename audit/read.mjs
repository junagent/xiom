
const list = await (await fetch('http://127.0.0.1:9339/json/list')).json();
const port = new URL(list.find((t) => t.type === 'page').url).port;
const base = 'http://127.0.0.1:' + port;
async function get(p) {
  const r = await fetch(base + p);
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch {}
  return { status: r.status, json: j, head: txt.slice(0, 160) };
}
const out = { port };
const relay = await get('/plugins/dsh-xdpool/relay');
out.relay = relay.json ? { enabled: relay.json.enabled, listening: relay.json.listening, host: relay.json.host, port: relay.json.port, endpoint: relay.json.endpoint, keyPrefix: String(relay.json.key||'').slice(0,6), modelsMode: relay.json.modelsMode, shared: (relay.json.shared||[]).length, models: (relay.json.models||[]).length, candidates: (relay.json.candidates||[]).length, stats: relay.json.stats, keys: Object.keys(relay.json) } : relay;
const combos = await get('/plugins/dsh-xdpool/combos');
const c = combos.json ?? {};
const chains = c.chains ?? c.combos ?? [];
out.combos = { status: combos.status, keys: Object.keys(c), chainCount: chains.length, chains: chains.map((x) => ({ name: x.name, members: (x.members||[]).length, strategy: x.strategy ?? x.distribution, enabled: x.enabled })), rosterCount: (c.models ?? c.roster ?? []).length };
const ch = await get('/plugins/dsh-xdpool/channels');
out.channels = { status: ch.status, keys: ch.json ? Object.keys(ch.json) : null, count: (ch.json?.channels ?? []).length };
const xg = await get('/xiom/gateway');
out.xiomGateway = xg.json;
const xs = await get('/xiom/settings');
out.settingsKeys = Object.keys(xs.json ?? {});
out.settingsSubset = { modelsMode: xs.json?.modelsMode, sharedLen: (xs.json?.shared||[]).length, distribution: xs.json?.distribution, gateway: xs.json?.gateway, automation: xs.json?.automation };
out.info = (await get('/xiom/info')).json;
console.log(JSON.stringify(out, null, 1).slice(0, 7000));
