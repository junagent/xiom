
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect();
await c.send('Network.enable');
const reqs = [];
c.ws.on('message', (m) => {
  const d = JSON.parse(m.toString());
  if (d.method === 'Network.requestWillBeSent') reqs.push({ id: d.params.requestId, url: d.params.request.url, method: d.params.request.method });
  if (d.method === 'Network.responseReceived') {
    const r = reqs.find((x) => x.id === d.params.requestId);
    if (r) { r.status = d.params.response.status; r.ct = d.params.response.headers['content-type']; }
  }
  if (d.method === 'Network.loadingFailed') {
    const r = reqs.find((x) => x.id === d.params.requestId);
    if (r) r.failed = d.params.errorText;
  }
});
await c.send('Page.enable');
await c.send('Page.reload', { ignoreCache: true });
await sleep(9000);
const dump = JSON.stringify(await c.evaluate("(() => { const norm=(s)=>(s||'').replace(/\\s+/g,' ').trim(); const main=document.querySelector('main')||document.body; return norm(main.innerText).slice(0,700); })()"));
const net = reqs.map((r) => r.method + ' ' + r.url.replace('http://127.0.0.1:58898','') + ' -> ' + (r.status ?? r.failed ?? '?')).filter((s) => !s.includes('/renderer/') && !s.includes('/assets/') && !s.includes('.js '));
console.log('NET:', JSON.stringify(net.slice(0, 60), null, 1));
console.log('PANE:', dump);
console.log('LOGS:', JSON.stringify(c.logs.slice(0,10)));
c.close();
