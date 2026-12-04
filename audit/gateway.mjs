
const GW = 'http://127.0.0.1:8326';
const KEY = 'ENV-XIOM-KEY';
const out = {};
async function call(path, opts = {}) {
  const t = Date.now();
  try {
    const r = await fetch(GW + path, opts);
    const txt = await r.text();
    return { status: r.status, ms: Date.now() - t, body: txt.slice(0, 240) };
  } catch (e) { return { error: String(e).slice(0, 120), ms: Date.now() - t }; }
}
const json = (o) => ({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY }, body: JSON.stringify(o) });

out.health = await call('/health');
out.models = await (async () => { const r = await call('/v1/models', { headers: { authorization: 'Bearer ' + KEY } }); let n = 0; try { n = JSON.parse((await (await fetch(GW + '/v1/models', { headers: { authorization: 'Bearer ' + KEY } })).text())).data.length; } catch {} return { ...r, modelCount: n, body: r.body.slice(0, 120) }; })();
out.noAuth = await call('/v1/models');
out.badKey = await call('/v1/models', { headers: { authorization: 'Bearer wrong' } });
out.chatNonStream = await call('/v1/chat/completions', json({ model: 'buddy:hy4flash-free', messages: [{ role: 'user', content: '说“好”' }], max_tokens: 8, stream: false }));
out.chatStream = await (async () => { const r = await fetch(GW + '/v1/chat/completions', json({ model: 'buddy:hy4flash-free', messages: [{ role: 'user', content: '数到三' }], max_tokens: 12, stream: true })); const txt = await r.text(); return { status: r.status, chunks: (txt.match(/^data: /gm) || []).length, hasDone: txt.includes('[DONE]'), head: txt.slice(0, 160) }; })();
out.responsesNonStream = await call('/v1/responses', json({ model: 'buddy:hy4flash-free', input: '说“好”', max_output_tokens: 16 }));
out.responsesStream = await (async () => { const r = await fetch(GW + '/v1/responses', json({ model: 'buddy:hy4flash-free', input: '说“好”', stream: true })); const txt = await r.text(); const evs = [...txt.matchAll(/^event: (.+)$/gm)].map((m) => m[1]); return { status: r.status, events: evs, head: txt.slice(0, 160) }; })();
out.badModel = await call('/v1/chat/completions', json({ model: 'nope:no-such-model', messages: [{ role: 'user', content: 'hi' }], max_tokens: 4 }));
out.unknownPath = await call('/v1/embeddings', json({ model: 'buddy:hy4flash-free', input: 'hi' }));
out.responsesTools = await call('/v1/responses', json({ model: 'buddy:hy4flash-free', input: '现在几点', tools: [{ type: 'function', name: 'get_time', description: 'get current time', parameters: { type: 'object', properties: {} } }], max_output_tokens: 40 }));
console.log(JSON.stringify(out, null, 1));
