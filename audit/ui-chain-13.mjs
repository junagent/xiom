import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
await sleep(3000);
const ev=c.evaluate;
console.log('rows:', await ev(`JSON.stringify([...document.querySelectorAll('.tr')].map((r)=>(r.textContent||'').trim().slice(0,14)))`));
console.log('api:', await ev(`fetch('/plugins/dsh-xdpool/combos').then((r)=>r.json()).then((j)=>JSON.stringify(j.combos.map((x)=>x.name+'/'+x.models.length)))`));
c.close();