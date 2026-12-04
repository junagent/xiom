
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect(9339);
const out = {};
await c.evaluate(CLICK_BY_TEXT('备份')); await sleep(1500);
const rowCount = async () => c.evaluate(`(() => { const t=(document.querySelector('.main')||document.body).innerText; const i=t.indexOf('历史备份'); return t.slice(i, i+120).replace(/\\n/g,' | '); })()`);
out.before = await rowCount();
for (let k = 0; k < 2; k++) {
  out['del' + k] = await c.evaluate(`(() => {
    const btns = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null && (b.textContent||'').trim() === '删除');
    if (!btns.length) return 'NO_DEL';
    btns[btns.length - 1].click(); return 'CLICKED ' + btns.length;
  })()`);
  await sleep(1200);
  out['confirm' + k] = await c.evaluate(`(() => {
    const t = document.body.innerText;
    const i = t.indexOf('确定');
    const btns = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null);
    const ok = btns.find((b) => /^(确定|删除|确认)$/.test((b.textContent||'').trim()));
    if (!ok) return 'NO_CONFIRM:' + t.slice(-160).replace(/\\n/g,' | ');
    ok.click(); return 'CONFIRMED:' + (ok.textContent||'').trim();
  })()`);
  await sleep(2500);
  out['after' + k] = await rowCount();
}
console.log(JSON.stringify(out, null, 1));
c.close();
