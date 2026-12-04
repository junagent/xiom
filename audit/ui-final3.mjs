
import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
import fs from 'node:fs';
const c = await connect(9339);
const out = {};
await c.evaluate(CLICK_BY_TEXT('完成'));
await sleep(1500);
out.backupTab = await c.evaluate(`(() => (document.querySelector('.main')||document.body).innerText.split('\\n').filter((l)=>l.trim()).slice(0,16))()`);

// 检查更新
out.updateBtn = await c.evaluate(`(() => {
  const b = [...document.querySelectorAll('button')].find((x) => x.className.indexOf('rail-ver') >= 0);
  if (!b) return 'NO_BTN';
  b.click(); return 'CLICKED';
})()`);
await sleep(6000);
out.updatePanel = await c.evaluate(`(() => {
  const t = document.body.innerText;
  const i = t.indexOf('检查更新');
  return i >= 0 ? t.slice(i, i + 220).split('\\n').filter((l)=>l.trim()) : 'NO_PANEL';
})()`);
await c.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find((x)=>/^(关闭|×|完成)$/.test((x.textContent||'').trim()) && x.offsetParent!==null); if(b) b.click(); return !!b; })()`);
await sleep(800);

// 数据看板 CSV
await c.evaluate(CLICK_BY_TEXT('数据看板')); await sleep(1500);
out.dash = await c.evaluate(`(() => (document.querySelector('.main')||document.body).innerText.split('\\n').filter((l)=>l.trim()).slice(0,10))()`);
await c.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: 'C:\\Users\\16400\\xiom\\audit\\downloads2' }).catch(()=>{});
out.csvClick = await c.evaluate(CLICK_BY_TEXT('导出 CSV'));
await sleep(4000);
try { out.csvFiles = fs.readdirSync('C:\\Users\\16400\\xiom\\audit\\downloads2'); } catch (e) { out.csvFiles = 'ERR ' + e.code; }
out.dashAfter = await c.evaluate(`(() => (document.querySelector('.main')||document.body).innerText.split('\\n').filter((l)=>l.trim()).slice(-6))()`);
await c.shot('C:\\Users\\16400\\xiom\\ui-final-dashboard.png');
console.log(JSON.stringify(out, null, 1));
c.close();
