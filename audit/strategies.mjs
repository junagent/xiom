
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect();
const out = {};
const texts = {};
for (const tab of ['网关','备份','数据看板','路由']) {
  await c.evaluate(CLICK_BY_TEXT(tab));
  await sleep(2500);
  texts[tab] = await c.evaluate("(() => { const m=document.querySelector('main'); return (m.innerText||'').replace(/\\s+/g,' ').trim().slice(0,1100); })()");
}
out.texts = texts;
// strategy matrix on TRAE
await c.evaluate(CLICK_BY_TEXT('账号池'));
await sleep(2000);
await c.evaluate("(() => { const el=[...document.querySelectorAll('.ch')].find(e=>(e.innerText||'').startsWith('TRAE')); if(el) el.click(); return !!el; })()");
await sleep(2500);
const readState = "(() => { const seg=document.querySelector('div.seg'); const btns=[...document.querySelectorAll('div.seg button')].map(b=>({t:(b.textContent||'').trim(), pressed:b.getAttribute('aria-pressed')})); const hint=document.querySelector('.policy-hint')?.textContent||''; return {btns, hint:(hint||'').replace(/\\s+/g,' ').trim()}; })()";
out.initial = await c.evaluate(readState);
const matrix = {};
for (const label of ['轮换','均衡','粘住','按到期','优先']) {
  await c.evaluate("(() => { const b=[...document.querySelectorAll('div.seg button')].find(x=>(x.textContent||'').trim()===" + JSON.stringify(label) + "); if(!b) return 'NOT_FOUND'; b.click(); return 'ok'; })()");
  await sleep(1500);
  matrix[label] = await c.evaluate(readState);
}
out.matrix = matrix;
c.close();
console.log(JSON.stringify(out, null, 1));
