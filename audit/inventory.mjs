
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect();
const TABS = ['账号池','登录通道','聚合渠道','数据看板','路由','网关','备份'];
const out = {};
out.rail = await c.evaluate("(() => [...document.querySelectorAll('button,a,[role=button]')].map(e=>(e.textContent||'').replace(/\\s+/g,' ').trim()).filter(Boolean).slice(0,40))()");
const DUMP = `(() => {
  const main = document.querySelector('main') || document.body;
  const norm = (s) => (s||'').replace(/\s+/g,' ').trim();
  const btn = [...main.querySelectorAll('button')].map(b=>norm(b.textContent)).filter(Boolean);
  const inputs = [...main.querySelectorAll('input,select,textarea')].map(i=>({t:i.tagName.toLowerCase(),type:i.type||'',ph:i.placeholder||'',val:(i.value||'').slice(0,40)}));
  return { text: norm(main.innerText).slice(0, 900), btnCount: btn.length, btn: btn.slice(0,30), inputs, size: [main.scrollWidth, main.scrollHeight] };
})()`;
for (const t of TABS) {
  const r = await c.evaluate(CLICK_BY_TEXT(t));
  await sleep(2200);
  const info = await c.evaluate(DUMP);
  await c.shot('C:/Users/16400/xiom/audit/tab-' + t + '.png');
  out[t] = { click: r, ...info };
}
out.logs = c.logs.slice(0, 20);
console.log(JSON.stringify(out, null, 1));
c.close();
