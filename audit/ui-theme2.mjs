import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev=c.evaluate;
console.log('themed nodes:', await ev(`JSON.stringify([...document.querySelectorAll('[data-theme],[data-xd-theme],.light,.theme-light')].map((e)=>e.tagName+'.'+e.className+' theme='+e.getAttribute('data-theme')).slice(0,10))`));
console.log('shell bg:', await ev(`(() => { const s=document.querySelector('.shell')||document.querySelector('#root')||document.body.firstElementChild; return JSON.stringify({cls:s.className, bg:getComputedStyle(s).backgroundColor, filter:getComputedStyle(s).filter, vars:['--bg','--surface','--text','--accent'].map((k)=>k+'='+getComputedStyle(s).getPropertyValue(k).trim())}); })()`));
const setting=await ev(`fetch('/xiom/settings').then((r)=>r.json()).then((j)=>JSON.stringify(Object.keys(j.settings||j)))`);
console.log('settings keys:', setting);
c.close();