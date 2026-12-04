
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect(9339);
const out = {};
const tab = async (label) => { const r = await c.evaluate(CLICK_BY_TEXT(label)); await sleep(1200); return r; };
out.url = await c.evaluate('location.href');

// ---- 账号池 → trae → 测试
await tab('账号池');
await sleep(800);
out.pickTrae = await c.evaluate(`(() => {
  const chips = [...document.querySelectorAll('.ch')];
  const hit = chips.find((el) => (el.textContent||'').trim().startsWith('TRAE'));
  if (!hit) return 'NO_CHIP:' + chips.slice(0,6).map(e=>(e.textContent||'').trim().slice(0,12)).join('|');
  hit.click(); return 'OK ' + (hit.textContent||'').trim().slice(0,20);
})()`);
await sleep(1500);
out.testClick = await c.evaluate(`(() => {
  const panels = [...document.querySelectorAll('div')].filter((d) => /TRAE/.test(d.textContent||'') && /测试/.test(d.textContent||''));
  const btns = [...document.querySelectorAll('button.tiny')].filter((b) => (b.textContent||'').trim() === '测试');
  if (btns.length === 0) return 'NO_TEST_BTN';
  btns[0].click();
  return 'CLICKED_TEST (' + btns.length + ' buttons)';
})()`);
await sleep(12000);
out.testResult = await c.evaluate(`(() => {
  const t = document.body.innerText;
  const m = t.match(/[^\n]{0,40}(无法确认|仍受限|可用|正常|通过|已刷新)[^\n]{0,80}/g);
  return m ? m.slice(0,4) : t.slice(0, 200);
})()`);
await c.shot('C:\\Users\\16400\\xiom\\ui-final-account-test.png');

// ---- 备份 tab
await tab('备份');
await sleep(800);
out.backupOpen = await c.evaluate(CLICK_BY_TEXT('立即备份'));
await sleep(1200);
out.backupDialog = await c.evaluate(`(() => {
  const d = document.querySelector('[role=dialog]') || [...document.querySelectorAll('div')].find((x) => /再输入一次/.test(x.textContent||'') && x.querySelector('input'));
  if (!d) return 'NO_DIALOG';
  const inputs = [...d.querySelectorAll('input')];
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  inputs.forEach((i) => { setter.call(i, 'audit-pass-123'); i.dispatchEvent(new Event('input', { bubbles: true })); });
  return 'FILLED ' + inputs.length;
})()`);
await c.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: 'C:\\Users\\16400\\xiom\\audit\\downloads2' }).catch(()=>{});
out.backupGen = await c.evaluate(CLICK_BY_TEXT('生成备份文件'));
await sleep(9000);
out.backupAfter = await c.evaluate(`(() => {
  const t = document.body.innerText;
  const m = t.match(/[^\n]{0,30}(已生成|导出|失败|备份文件)[^\n]{0,60}/g);
  return m ? m.slice(0,4) : t.slice(0,150);
})()`);
await c.shot('C:\\Users\\16400\\xiom\\ui-final-backup.png');
await c.evaluate(CLICK_BY_TEXT('取消'));
console.log(JSON.stringify(out, null, 1));
c.close();
