
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
import fs from 'node:fs';
const P = 'C:\\Users\\16400\\xiom\\audit\\del2.log';
fs.writeFileSync(P, '');
const log = (s) => fs.appendFileSync(P, s + '\n');
const c = await connect(9339);
log('connected');
await c.send('Page.enable');
c.ws.on('message', (m) => {
  const d = JSON.parse(m.toString());
  if (d.method === 'Page.javascriptDialogOpening') { log('DIALOG: ' + d.params.message); c.send('Page.handleJavaScriptDialog', { accept: true }); }
});
await c.evaluate(CLICK_BY_TEXT('备份'));
await sleep(1500);
log('tab ' + await c.evaluate('1'));
const hist = async () => c.evaluate(`(() => { const t=(document.querySelector('.main')||document.body).innerText; const i=t.indexOf('历史备份'); return t.slice(i, i+160).replace(/\\n/g,' | '); })()`);
log('before: ' + JSON.stringify(await hist()));
log('click: ' + await c.evaluate(`(() => {
  const btns = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null && (b.textContent||'').trim() === '删除');
  if (!btns.length) return 'NO_DEL';
  btns[btns.length-1].click(); return 'CLICKED ' + btns.length;
})()`));
await sleep(2500);
log('after click text: ' + JSON.stringify(await c.evaluate(`(() => document.body.innerText.slice(-260).replace(/\\n/g,' | '))()`)));
log('confirm: ' + await c.evaluate(`(() => {
  const btns = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null);
  const ok = btns.find((b) => /^(确定|删除|确认)$/.test((b.textContent||'').trim()));
  if (!ok) return 'NO_CONFIRM';
  ok.click(); return 'CONFIRMED';
})()`));
await sleep(3000);
log('after: ' + JSON.stringify(await hist()));
c.close();
process.exit(0);
