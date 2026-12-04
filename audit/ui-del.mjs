
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
const c = await connect(9339);
await c.send('Page.enable');
let dialog = null;
c.ws.on('message', (m) => {
  const d = JSON.parse(m.toString());
  if (d.method === 'Page.javascriptDialogOpening') { dialog = d.params.message; c.send('Page.handleJavaScriptDialog', { accept: true }); }
});
const log = (...a) => console.log('[step]', ...a);
log('connected');
await c.evaluate(CLICK_BY_TEXT('备份'));
await sleep(1500);
log('tab ok');
const info = await c.evaluate(`(() => { const t=(document.querySelector('.main')||document.body).innerText; const i=t.indexOf('历史备份'); return t.slice(i, i+150).replace(/\\n/g,' | '); })()`);
log('history:', info);
const clicked = await c.evaluate(`(() => {
  const btns = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null && (b.textContent||'').trim() === '删除');
  if (!btns.length) return 'NO_DEL';
  btns[btns.length - 1].click(); return 'CLICKED ' + btns.length;
})()`);
log('del click:', clicked);
await sleep(2000);
log('dialog:', dialog);
const conf = await c.evaluate(`(() => {
  const btns = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null);
  const ok = btns.find((b) => /^(确定|删除|确认)$/.test((b.textContent||'').trim()));
  if (!ok) return 'NO_CONFIRM';
  ok.click(); return 'CONFIRMED';
})()`);
log('confirm:', conf, 'dialog:', dialog);
await sleep(3000);
log('history after:', await c.evaluate(`(() => { const t=(document.querySelector('.main')||document.body).innerText; const i=t.indexOf('历史备份'); return t.slice(i, i+150).replace(/\\n/g,' | '); })()`));
c.close();
