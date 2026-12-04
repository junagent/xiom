
import { createRequire } from 'node:module';
const require2 = createRequire('C:/Users/16400/xiom/package.json');
const WebSocket = require2('ws');

export async function connect(port = 9339, wsUrl = null) {
  let url = wsUrl;
  if (!url) {
    const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    const page = list.find((t) => t.type === 'page');
    if (!page) throw new Error('no page target');
    url = page.webSocketDebuggerUrl;
  }
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  let id = 0;
  const pend = new Map();
  const logs = [];
  ws.on('message', (m) => {
    const d = JSON.parse(m.toString());
    if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); return; }
    if (d.method === 'Runtime.exceptionThrown') logs.push({ kind: 'exception', text: d.params?.exceptionDetails?.exception?.description ?? d.params?.exceptionDetails?.text });
    if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') logs.push({ kind: 'console.error', text: (d.params.args||[]).map(a=>a.value ?? a.description ?? '').join(' ').slice(0,300) });
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  await send('Log.enable').catch(()=>{});
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text };
    return r.result?.result?.value;
  };
  const shot = async (path) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result?.data) { const fs = await import('node:fs'); fs.writeFileSync(path, Buffer.from(r.result.data, 'base64')); return true; }
    return false;
  };
  return { ws, send, evaluate, shot, logs, close: () => ws.close() };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const CLICK_BY_TEXT = (label) => `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const cands = [...document.querySelectorAll('button,a,[role=button],.tab,.rail-btn,li,div')];
  const hit = cands.find((el) => norm(el.textContent) === ${JSON.stringify(label)});
  if (!hit) return 'NOT_FOUND';
  hit.click();
  return 'CLICKED:' + hit.tagName + '.' + (hit.className || '');
})()`;
