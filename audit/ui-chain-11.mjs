import { connect } from './lib.mjs';
const c = await connect(9339);
const ev = c.evaluate;
console.log('tr count:', await ev('document.querySelectorAll("tr").length'));
console.log('table count:', await ev('document.querySelectorAll("table").length'));
console.log('has name:', await ev('document.body.innerHTML.indexOf("审测试链")'));
console.log('td count:', await ev('document.querySelectorAll("td").length'));
console.log('first tr html:', await ev('(document.querySelector("tr")||{}).outerHTML ? String(document.querySelector("tr").outerHTML).slice(0,200) : "none"'));
c.close();