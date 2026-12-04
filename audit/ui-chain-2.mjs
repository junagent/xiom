import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev = c.evaluate;
const info = await ev(`(() => { const found=[...document.querySelectorAll('*')].filter((el)=>el.children.length===0 && (el.textContent||'').indexOf('链的名字')>=0); return JSON.stringify(found.map((el)=>{ let p=el; const path=[]; for(let i=0;i<6 && p;i+=1){ path.push(p.tagName+'.'+(p.className||'').toString().slice(0,30)); p=p.parentElement; } return path.join(' < '); })); })()`);
console.log('name input ancestors:', info);
const btns = await ev(`(() => [...document.querySelectorAll('button')].map((b)=>({ t:(b.textContent||'').trim().slice(0,14), d:!!b.disabled, cls:(b.className||'').toString().slice(0,24) })).filter(x=>x.t).slice(0,40))()`);
console.log(JSON.stringify(btns));
c.close();