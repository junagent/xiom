import { connect, sleep } from './lib.mjs';
const { evaluate, close } = await connect(9339);
const Q=JSON.stringify;
async function clickChip(n){ return evaluate('(()=>{const el=[...document.querySelectorAll(".ch")].find(e=>e.textContent.trim().startsWith('+Q(n)+'));if(!el)return "nochip";el.click();return "ok";})()'); }
const panel='(()=>{const all=[...document.querySelectorAll("div")].filter(e=>e.offsetParent!==null);const c=all.filter(e=>{const t=e.textContent||"";return t.includes("剩余积分")&&t.includes("模型");});if(!c.length)return "none";c.sort((a,b)=>b.textContent.length-a.textContent.length);const e=c[0];return e.textContent.replace(/\\s+/g," ").slice(0,1400);})()';
for(const n of ['CodeArts','Qoder 国内版','Loomy','Raccoon','MiniMax Code']){
  console.log('\n== '+n+' '+await clickChip(n));
  await sleep(2500);
  console.log(await evaluate(panel));
}
await close();