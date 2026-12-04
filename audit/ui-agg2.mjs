import { connect, sleep } from './lib.mjs';
const c = await connect(9339);
const ev=c.evaluate;
const card = (name)=>`[...document.querySelectorAll('div.card, section')].find((d)=>(d.textContent||'').indexOf(${JSON.stringify('')}+'${'${'}name${'}'}')>=0)`;
const clickIn = async (label, btnText)=>{
  const expr = `(() => { const host=[...document.querySelectorAll('main *')].filter((el)=>el.children.length>0 && (el.textContent||'').indexOf(${JSON.stringify('PLACEHOLDER')})>=0).pop(); return 'noop'; })()`;
  return 'skip';
};
// simpler: scope by nearest card containing the provider name
const run=(name, btn)=>`(() => { const cands=[...document.querySelectorAll('main div')].filter((d)=>(d.textContent||'').indexOf(${JSON.stringify('XNAME')})>=0); const card=cands.filter((d)=>[...d.querySelectorAll('button')].some((b)=>(b.textContent||'').trim()===${JSON.stringify('XBTN')})).pop(); if(!card) return 'NO_CARD'; const b=[...card.querySelectorAll('button')].find((x)=>(x.textContent||'').trim()===${JSON.stringify('XBTN')}); b.click(); return 'clicked'; })()`;
const mk=(name,btn)=>run(name,btn).split('XNAME').join(name).split('XBTN').join(btn);
console.log('test zen:', await ev(mk('OpenCode Zen','测试连接')));
await sleep(4000);
console.log('banner after test:', await ev(`(() => { const b=[...document.querySelectorAll('.banner,.toast,[role=alert]')].map((x)=>(x.textContent||'').trim().slice(0,200)); return JSON.stringify(b); })()`));
console.log('discover go:', await ev(mk('OpenCode Go','发现模型')));
await sleep(5000);
console.log('banner after discover:', await ev(`(() => { const b=[...document.querySelectorAll('.banner,.toast,[role=alert]')].map((x)=>(x.textContent||'').trim().slice(0,200)); return JSON.stringify(b); })()`));
await c.shot('C:/Users/16400/xiom/ui-audit-aggregate.png');
c.close();