import { connect, sleep } from './lib.mjs';
const list = await (await fetch('http://127.0.0.1:9339/json/list')).json();
console.log('targets:', JSON.stringify(list.map((t)=>({type:t.type,url:t.url,title:t.title}))));
const c = await connect(9339);
const ev = c.evaluate;
console.log('url:', await ev('location.href'));
const trs = await ev(`(() => { const out=[...document.querySelectorAll('tr')].map((tr)=>JSON.stringify([...tr.children].map((td)=>(td.textContent||'').trim().slice(0,30)))); return JSON.stringify(out); })()`);
console.log('trs:', trs);
c.close();