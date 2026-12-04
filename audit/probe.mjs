
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect(9339);
const out = {};
await c.evaluate(CLICK_BY_TEXT('账号池')); await sleep(1000);
await c.evaluate(`(() => { const h=[...document.querySelectorAll('.ch')].find(e=>(e.textContent||'').trim().startsWith('TRAE')); if(h) h.click(); return !!h; })()`);
await sleep(1500);
out.panels = await c.evaluate(`(() => {
  const disc = [...document.querySelectorAll('.main, main, section, div')].filter((d) => (d.offsetParent !== null) && /TRAE/.test(d.textContent||''));
  const leaf = disc.filter((d) => !disc.some((o) => o !== d && d.contains(o)));
  return leaf.slice(0,3).map((d) => ({ cls: d.className, txt: (d.innerText||'').slice(0,300) }));
})()`);
out.buttonsInTrae = await c.evaluate(`(() => {
  const all = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null);
  return all.map((b) => ({ cls: b.className, t: (b.textContent||'').trim().slice(0,24), aria: b.getAttribute('aria-label') || '' })).slice(0, 60);
})()`);
console.log(JSON.stringify(out, null, 1).slice(0, 4000));
c.close();
