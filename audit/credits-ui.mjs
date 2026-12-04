import { connect, sleep } from './lib.mjs';
const { ws, evaluate, shot, close, logs } = await connect(9339);
const Q = JSON.stringify;
async function clickText(t){ return evaluate('(()=>{const all=[...document.querySelectorAll("button,a,div[role=tab],span")];const el=all.find(e=>e.offsetParent!==null&&e.textContent.trim()===' + Q(t) + ');if(!el)return "miss:"+ ' + Q(t) + ';el.click();return "ok";})()'); }
async function clickChip(name){ return evaluate('(()=>{const el=[...document.querySelectorAll(".ch")].find(e=>e.textContent.trim().startsWith(' + Q(name) + '));if(!el)return "nochip";el.click();return "ok";})()'); }
const readPanel = '(()=>{const c=[...document.querySelectorAll("div,section")].filter(e=>e.offsetParent!==null&&e.textContent.includes("剩余积分"));if(!c.length)return "none";const e=c.sort((a,b)=>b.textContent.length-a.textContent.length).pop();return e.textContent.replace(/\s+/g," ").slice(0,900);})()';
console.log('tab', await clickText('账号池'));
await sleep(2500);
const chips = await evaluate('[...document.querySelectorAll(".ch")].map(e=>e.textContent.replace(/\\s+/g," ").trim())');
console.log('chips:', JSON.stringify(chips));
for (const name of ['CodeArts','WorkBuddy 国内版','TRAE','Qoder 国内版','Loomy','Raccoon','MiniMax']) {
  const r = await clickChip(name);
  await sleep(2200);
  const t = await evaluate(readPanel);
  console.log('\n== ' + name + ' [' + r + ']');
  console.log(t);
  await shot('C:/Users/16400/xiom/ui-credits-' + name.replace(/[^A-Za-z]/g,'') + '.png');
}
await close();