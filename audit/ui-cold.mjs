import { connect, sleep, CLICK_BY_TEXT } from './lib.mjs';
import fs from 'node:fs';
const t0 = Number(process.argv[2]);
let c = null;
for (let k = 0; k < 60; k++) { try { c = await connect(9339); break; } catch (e) { await sleep(1000); } }
if (!c) { fs.writeFileSync('C:/Users/16400/xiom/audit/cold.json', JSON.stringify([{ t: -1, tag: 'NO_CDP' }])); process.exit(0); }
const now = () => Math.round((Date.now() - t0) / 1000);
const seen = [];
await c.evaluate(CLICK_BY_TEXT('账号池'));
const expr = '(function(){var t=(document.querySelector(".main")||document.body).innerText;var m=t.match(/([0-9]+\\/[0-9]+)/);var conn=t.indexOf("已连接")>=0;return {conn:conn, models:m?m[1]:"", head:t.slice(0,90).split("\n").join(" / ")};})()';
for (let k = 0; k < 45; k++) {
  const v = await c.evaluate(expr);
  if (v && !v.__error) {
    const tag = v.conn + ' models=' + v.models;
    if (seen.length === 0 || seen[seen.length-1].tag !== tag) seen.push({ t: now(), tag: tag, head: v.head });
    if (v.conn && v.models && v.models !== '0/0') break;
  }
  await sleep(2000);
}
fs.writeFileSync('C:/Users/16400/xiom/audit/cold.json', JSON.stringify(seen, null, 1));
c.close(); process.exit(0);