import { homedir } from 'node:os'
import { join } from 'node:path'
import { startBackend, enableRelay } from './backend.mjs'
import { createGateway } from './gateway.mjs'
// 本机数据目录由环境变量覆盖；默认取 Electron userData 的等价位置（Windows）。
const dataDir = process.env.XIOM_DATA_DIR ?? join(homedir(), 'AppData', 'Roaming', 'XIOM', 'xiom')
const be = await startBackend({ dataDir })
const relay = await enableRelay(be.root, { port: 8331, host: '127.0.0.1' })
const gw = createGateway({ upstreamBase: 'http://127.0.0.1:' + relay.port + '/v1', upstreamKey: () => relay.key, log: () => {} })
gw.setKey('k')
await gw.start({ host: '127.0.0.1', port: 8399 })
const H = { 'content-type': 'application/json', authorization: 'Bearer k' }
const BR = 'http://127.0.0.1:8399'
async function sse(url, body) { const r = await fetch(url, { method:'POST', headers:H, body: JSON.stringify(body) }); const reader = r.body.getReader(); const dec = new TextDecoder(); let buf=''; const evs=[]; let text=''; let args=''; let done=null; while (true) { const { done: d, value } = await reader.read(); if (d) break; buf += dec.decode(value, { stream:true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const frame = buf.slice(0,i); buf = buf.slice(i+2); const dm=/^data: (.+)$/m.exec(frame); if (!dm) continue; try { const o = JSON.parse(dm[1]); evs.push(o.type); if (o.type==='response.output_text.delta') text += o.delta; if (o.type==='response.function_call_arguments.delta') args += o.delta; if (o.type==='response.completed') done = o.response; } catch {} } } return { status: r.status, evs, text, args, done } }
const tools = [{ type:'function', name:'get_weather', description:'查询指定城市的天气', parameters:{ type:'object', properties:{ city:{ type:'string' } }, required:['city'] } }]
const plain = await (await fetch(BR + '/v1/responses', { method:'POST', headers:H, body: JSON.stringify({ model:'buddy:hy4flash-free', input:'只回复两个字：成功', max_output_tokens: 200 }) })).json()
console.log('plain:', plain.status, JSON.stringify(plain.output_text))
const t = await (await fetch(BR + '/v1/responses', { method:'POST', headers:H, body: JSON.stringify({ model:'buddy:hy4flash-free', input:'杭州现在天气怎么样？请调用工具。', tools, tool_choice:'auto', max_output_tokens: 300 }) })).json()
console.log('tool non-stream:', t.status, '| items:', t.output?.map(o=>o.type).join(','), '| call:', JSON.stringify(t.output?.find(o=>o.type==='function_call') ?? null)?.slice(0,200))
const s = await sse(BR + '/v1/responses', { model:'buddy:hy4flash-free', input:'杭州现在天气怎么样？请调用工具。', tools, max_output_tokens: 300, stream: true })
console.log('tool stream:', s.status, '| unique events:', [...new Set(s.evs)].join(','), '| args:', JSON.stringify(s.args).slice(0,120))
process.exit(0)