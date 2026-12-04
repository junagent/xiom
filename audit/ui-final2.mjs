
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
import fs from 'node:fs';
const c = await connect(9339);
const out = {};
const tab = async (t) => { await c.evaluate(CLICK_BY_TEXT(t)); await sleep(1200); };

// 1) 账号池 TRAE 测试
await tab('账号池');
await c.evaluate(`(() => { const h=[...document.querySelectorAll('.ch')].find(e=>(e.textContent||'').trim().startsWith('TRAE')); if(h) h.click(); return !!h; })()`);
await sleep(2000);
out.testClick = await c.evaluate(`(() => {
  const btns = [...document.querySelectorAll('button.tiny')].filter((b) => b.offsetParent !== null && (b.textContent||'').trim() === '测试');
  if (!btns.length) return 'NO_TEST_BTN';
  btns[0].click(); return 'CLICKED_TEST total=' + btns.length;
})()`);
await sleep(6000);
out.testMid = await c.evaluate(`(() => (document.querySelector('.main') || document.body).innerText.slice(0, 400))()`);
await sleep(12000);
out.testDone = await c.evaluate(`(() => {
  const t = (document.querySelector('.main') || document.body).innerText;
  const keys = ['可用', '正常', '通过', '成功', '不可用', '失败', '限流', '额度'];
  const lines = t.split('\\n').filter((l) => keys.some((k) => l.indexOf(k) >= 0));
  return lines.slice(0, 8);
})()`);
await c.shot('C:\\Users\\16400\\xiom\\ui-final-account-test.png');

// 2) 备份 → 立即备份 → 生成
await tab('备份');
await c.evaluate(CLICK_BY_TEXT('立即备份'));
await sleep(1500);
out.dlg = await c.evaluate(`(() => {
  const inputs = [...document.querySelectorAll('input:not([type=file])')].filter((i) => i.offsetParent !== null);
  if (!inputs.length) return 'NO_INPUT';
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  inputs.forEach((i) => { setter.call(i, 'audit-pass-123'); i.dispatchEvent(new Event('input', { bubbles: true })); });
  return 'FILLED ' + inputs.length;
})()`);
await sleep(800);
out.gen = await c.evaluate(CLICK_BY_TEXT('生成备份文件'));
await sleep(10000);
out.afterGen = await c.evaluate(`(() => (document.querySelector('.main') || document.body).innerText.split('\\n').filter((l)=>l.trim()).slice(0,14))()`);
await c.shot('C:\\Users\\16400\\xiom\\ui-final-backup.png');
try { out.files = fs.readdirSync('C:\\Users\\16400\\xiom\\audit\\downloads2').map((f) => f + ':' + fs.statSync('C:\\Users\\16400\\xiom\\audit\\downloads2\\' + f).size); } catch (e) { out.files = 'ERR ' + e.message; }
console.log(JSON.stringify(out, null, 1));
c.close();
