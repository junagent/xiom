import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev=c.evaluate;
console.log('rail-foot:', await ev(`(() => { const f=document.querySelector('.rail-foot')||document.body; return f.outerHTML.slice(0,1500); })()`));
console.log('rail items:', await ev(`JSON.stringify([...document.querySelectorAll('.rail-item')].map((b)=>(b.textContent||'').trim()))`));
c.close();