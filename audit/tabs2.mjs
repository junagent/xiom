
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect();
const res = {};
await c.evaluate(CLICK_BY_TEXT('账号池'));
await sleep(4000);
res.accountsPane = await c.evaluate("(() => { const m=document.querySelector('main')||document.body; return (m.innerText||'').replace(/\\s+/g,' ').trim().slice(0,1500); })()");
res.channelChips = await c.evaluate("(() => [...document.querySelectorAll('.ch')].map(e=>(e.innerText||'').replace(/\\s+/g,' ').trim()).slice(0,20))()");
res.summary = await c.evaluate("(() => { const t=(document.body.innerText||''); const m=t.match(/\d+\s*账号总数[^ ]*/g); return m ? m.slice(0,5) : null; })()");
await c.evaluate(CLICK_BY_TEXT('登录通道'));
await sleep(3500);
res.loginHeader = await c.evaluate("(() => { const m=document.querySelector('main')||document.body; return (m.innerText||'').replace(/\\s+/g,' ').trim().slice(0,400); })()");
c.close();
console.log(JSON.stringify(res, null, 1).slice(0, 6000));
