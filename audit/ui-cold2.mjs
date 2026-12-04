import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
import fs from 'node:fs';
const expr = "(function(){var t=(document.querySelector('.main')||document.body).innerText;var nl=String.fromCharCode(10);return t.split(nl).slice(0,14).join(' / ');})()";
let c = null;
for (let k = 0; k < 60; k++) { try { c = await connect(9339); break; } catch (e) { await sleep(1000); } }
const out = [];
if (c) {
  await c.evaluate(CLICK_BY_TEXT('账号池'));
  for (const ms of [3000, 6000, 12000, 20000, 30000]) {
    await sleep(ms === 3000 ? 3000 : ms - out[out.length-1].ms);
    out.push({ ms: ms, text: await c.evaluate(expr) });
  }
  c.close();
}
fs.writeFileSync('C:/Users/16400/xiom/audit/cold2.json', JSON.stringify(out, null, 1));
process.exit(0);