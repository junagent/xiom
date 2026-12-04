
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect();
await sleep(12000);
await c.evaluate(CLICK_BY_TEXT('账号池'));
await sleep(3000);
const pane = await c.evaluate("(() => { const m=document.querySelector('main')||document.body; return (m.innerText||'').replace(/\\s+/g,' ').trim().slice(0,500); })()");
await c.evaluate(CLICK_BY_TEXT('登录通道'));
await sleep(2500);
const login = await c.evaluate("(() => { const m=document.querySelector('main')||document.body; return (m.innerText||'').replace(/\\s+/g,' ').trim().slice(0,180); })()");
console.log(JSON.stringify({pane, login, logs: c.logs.slice(0,6)}, null, 1));
c.close();
