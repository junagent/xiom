import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev = c.evaluate;
console.log('page:', await ev(`document.querySelector('main').innerText.split(String.fromCharCode(10)).join(' | ').slice(0,900)`));
const api = await ev(`fetch('/plugins/dsh-xdpool/combos').then((r)=>r.json()).then((j)=>JSON.stringify(j.combos.map((x)=>x.name+'/'+x.models.length)))`);
console.log('api combos:', api);
c.close();