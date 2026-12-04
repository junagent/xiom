import { connect } from './lib.mjs';
import fs from 'node:fs';
const c = await connect(9339);
const expr = '(function(){var d=document.querySelector(".main")||document.body;var t=d.innerText;var i=t.indexOf("历史备份");return t.slice(i,i+160);})()';
const v = await c.evaluate(expr);
fs.writeFileSync('C:/Users/16400/xiom/audit/hist.txt', JSON.stringify(v));
const expr2 = '(function(){var t=(document.querySelector(".main")||document.body).innerText;return t.slice(0,400);})()';
fs.writeFileSync('C:/Users/16400/xiom/audit/hist2.txt', JSON.stringify(await c.evaluate(expr2)));
c.close(); process.exit(0);