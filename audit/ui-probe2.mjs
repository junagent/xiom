
import { connect, sleep } from './lib.mjs';
import fs from 'node:fs';
const out = [];
const W = (s) => { out.push(s); fs.writeFileSync('C:\\Users\\16400\\xiom\\audit\\probe2.json', JSON.stringify(out, null, 1)); };
const withTimeout = (p, ms, tag) => Promise.race([p, new Promise((r) => setTimeout(() => r('TIMEOUT:' + tag), ms))]);
const c = await withTimeout(connect(9339), 15000, 'connect');
if (typeof c === 'string') { W(c); process.exit(0); }
W('connected');
await c.send('Page.enable');
W('page enabled');
await withTimeout(c.send('Page.handleJavaScriptDialog', { accept: true }), 5000, 'handleDialog');
W('dialog handled (blind)');
const r = await withTimeout(c.evaluate('1+1'), 8000, 'eval');
W('eval: ' + JSON.stringify(r));
const u = await withTimeout(c.evaluate('location.href'), 8000, 'url');
W('url: ' + JSON.stringify(u));
const t = await withTimeout(c.evaluate('document.body.innerText.slice(0,120)'), 8000, 'text');
W('text: ' + JSON.stringify(t));
process.exit(0);
