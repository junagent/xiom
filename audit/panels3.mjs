import { connect, sleep } from './lib.mjs';
const { evaluate, close } = await connect(9339);
const Q=JSON.stringify;
async function clickChip(n){ return evaluate('(()=>{const el=[...document.querySelectorAll(".ch")].find(e=>e.textContent.trim().startsWith('+Q(n)+'));if(!el)return "nochip";el.click();return "ok";})()'); }
const panel='(()=>{const all=[...document.querySelectorAll("div")].filter(e=>e.offsetParent!==null);const c=all.filter(e=>{const t=e.textContent||"";return t.includes("剩余积分")&&t.includes("模型");});if(!c.length)return "none";c.sort((a,b)=>b.textContent.length-a.textContent.length);const e=c[0];const t=e.textContent.replace(/\\s+/g," ");const i=t.indexOf("账号使用方式");return t.slice(i,i+1200);})()';
for(const n of ['TRAE','WorkBuddy 国内版']){
  console.log('\n== '+n+' '+await clickChip(n));
  await sleep(3000);
  console.log(await evaluate(panel));
}
await close();