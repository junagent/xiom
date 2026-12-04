import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev=c.evaluate;
const read=async()=>{
  const sw=await ev(`(() => { const s=[...document.querySelectorAll('[role=switch]')].find((x)=>(x.getAttribute('aria-label')||'').indexOf('聚合开关')>=0); return s?s.getAttribute('aria-checked'):'NO_SWITCH'; })()`);
  const st=await ev(`fetch('/plugins/dsh-xdpool/combos').then((r)=>r.json()).then((j)=>JSON.stringify({candidates:j.candidates.length}))`);
  console.log('switch=',sw,'candidates',st);
};
await read();
await ev(`(() => { const s=[...document.querySelectorAll('[role=switch]')].find((x)=>(x.getAttribute('aria-label')||'').indexOf('聚合开关')>=0); s.click(); return 'clicked'; })()`);
await sleep(2500);
await read();
await c.shot('C:/Users/16400/xiom/ui-audit-aggregate-on.png');
await ev(`(() => { const s=[...document.querySelectorAll('[role=switch]')].find((x)=>(x.getAttribute('aria-label')||'').indexOf('聚合开关')>=0); s.click(); return 'clicked'; })()`);
await sleep(2500);
await read();
console.log('page note:', await ev(`document.querySelector('main').innerText.split(String.fromCharCode(10)).filter((l)=>l.indexOf('聚合开关')>=0||l.indexOf('已关闭')>=0||l.indexOf('已开启')>=0).join(' | ')`));
c.close();