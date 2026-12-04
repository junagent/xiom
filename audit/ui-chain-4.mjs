import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev = c.evaluate;
const setVal = (sel, val) => `(() => { const el=document.querySelector(${JSON.stringify('')}+'${'${sel}'}'); return 'NOEL'; })()`;
// type the chain name
const setName = await ev(`(() => { const card=[...document.querySelectorAll('div.card.stack')].find((d)=>(d.textContent||'').indexOf('链的名字')>=0); if(!card) return 'NO_CARD'; const input=card.querySelector('input[type=text]'); const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(input,'审测试链'); input.dispatchEvent(new Event('input',{bubbles:true})); return input.value; })()`);
console.log('name:', setName);
const pickPlatform = await ev(`(() => { const card=[...document.querySelectorAll('div.card.stack')].find((d)=>(d.textContent||'').indexOf('链的名字')>=0); const sel=card.querySelector('select[aria-label="选择平台…"]') || [...card.querySelectorAll('select')].find((s)=>s.value===''); if(!sel) return 'NO_SELECT'; const opts=[...sel.options].map(o=>o.value).filter(Boolean); const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set; setter.call(sel, opts[0]); sel.dispatchEvent(new Event('change',{bubbles:true})); return opts[0]; })()`);
console.log('picked platform:', pickPlatform);
await sleep(600);
const addPlat = await ev(`(() => { const b=[...document.querySelectorAll('button')].find((x)=>(x.textContent||'').trim()==='加平台'); if(!b) return 'NO_BTN'; const dis=b.disabled; b.click(); return 'clicked disabled='+dis; })()`);
console.log('加平台:', addPlat);
await sleep(900);
const dump = await ev(`(() => { const NL=String.fromCharCode(10); const card=[...document.querySelectorAll('div.card.stack')].find((d)=>(d.textContent||'').indexOf('链的名字')>=0); const checks=[...card.querySelectorAll('input[type=checkbox]')].length; const buttons=[...card.querySelectorAll('button')].map((b)=>((b.textContent||'').trim().slice(0,10))+(b.disabled?'(d)':'')); return JSON.stringify({text:card.innerText.split(NL).join(' | ').slice(0,1200), checks, buttons}); })()`);
console.log(dump);
await c.shot('C:/Users/16400/xiom/ui-audit-chain-editor.png');
c.close();