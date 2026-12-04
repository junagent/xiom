import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev=c.evaluate;
await ev(`(() => { const b=[...document.querySelectorAll('.rail-item')].find((x)=>(x.textContent||'').startsWith('聚合渠道')); b.click(); return 'ok'; })()`);
await sleep(1500);
console.log('page:', await ev(`document.querySelector('main').innerText.split(String.fromCharCode(10)).join(' | ').slice(0,700)`));
console.log('switch:', await ev(`(() => { const s=[...document.querySelectorAll('[role=switch]')].map((x)=>x.getAttribute('aria-label')+'='+x.getAttribute('aria-checked')); return JSON.stringify(s); })()`));
console.log('buttons:', await ev(`JSON.stringify([...document.querySelectorAll('main button')].map((b)=>(b.textContent||'').trim()).slice(0,40))`));
c.close();