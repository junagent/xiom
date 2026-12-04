
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';

const c = await connect(9339);
console.log('route click:', await c.evaluate(CLICK_BY_TEXT('路由')));
await sleep(1200);
const routing = await c.evaluate("(() => { const t = document.body.innerText; const i = t.indexOf('已建规则'); return t.slice(Math.max(0,i-200), i+600); })()");
console.log('--- 路由 tab ---');
console.log(routing);
await c.shot('C:/Users/16400/xiom/ui-audit-routing-chains.png');

console.log('gw click:', await c.evaluate(CLICK_BY_TEXT('网关')));
await sleep(1500);
const gw = await c.evaluate("(() => { const t = document.body.innerText; const i = t.indexOf('已共享'); return t.slice(Math.max(0,i-700), i+400); })()");
console.log('--- 网关 tab ---');
console.log(gw);

// The card's own write path, through the patched fetch: shrink to 2 models, then restore.
const probe = await c.evaluate(`(async () => {
  const doc = await (await fetch('/plugins/dsh-xdpool/relay')).json();
  const all = doc.shared ?? [];
  const small = all.slice(0, 2);
  const w = await fetch('/plugins/dsh-xdpool/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelsMode: 'custom', models: small }) });
  const after = await w.json();
  const realAfter = await (await fetch('/plugins/dsh-xdpool/relay')).json();
  const back = await (await fetch('/plugins/dsh-xdpool/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelsMode: 'custom', models: all }) })).json();
  return { viewShared: (doc.shared ?? []).length, viewCandidates: (doc.candidates ?? []).length, enabled: doc.enabled, listening: doc.listening, port: doc.port, endpoint: doc.endpoint,
    savedShared: (after.shared ?? []).length, savedMode: after.modelsMode, realSharedAfterSave: (realAfter.shared ?? []).length,
    restored: (back.shared ?? []).length };
})()`);
console.log('--- share round-trip through the card view ---');
console.log(JSON.stringify(probe, null, 1));
await c.shot('C:/Users/16400/xiom/ui-audit-gateway-share.png');
console.log('errors:', JSON.stringify(c.logs.slice(0,5)));
c.close();
