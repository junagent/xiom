import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev = c.evaluate;
const dump = await ev(`(() => { const NL=String.fromCharCode(10); const main=document.querySelector('main')||document.body; return main.innerText.split(NL).join(' | ').slice(0,1500); })()`);
console.log('page:', dump);
const struct = await ev(`(() => { const sec=[...document.querySelectorAll('section')].map((s)=>((s.querySelector('h2,h3')||{}).textContent||'?')+' tags:'+[...s.querySelectorAll('*')].slice(0,0).length); const cls={}; [...document.querySelectorAll('main *')].forEach((el)=>{ if(el.className && typeof el.className==='string') cls[el.className.split(' ')[0]]=(cls[el.className.split(' ')[0]]||0)+1; }); const top=Object.entries(cls).sort((a,b)=>b[1]-a[1]).slice(0,25); return JSON.stringify({secs:sec, top}); })()`);
console.log('struct:', struct);
c.close();