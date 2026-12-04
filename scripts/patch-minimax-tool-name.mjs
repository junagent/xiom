#!/usr/bin/env node
/**
 * minimax drops the function name from every tool call.
 *
 * The minimax adapter's SSE reader emits
 *   { type: "tool-call-delta", index, id, argumentsDelta }
 * with no `name`, and the generic chat converter only fills `function.name` when the
 * delta carries one (`if (chunk.name !== void 0) tool.name = chunk.name`). The block
 * reader HAS the name (it stores it as `toolName` from `content_block_start`), it just
 * never forwards it — so clients receive `tool_calls: [{ id, function: { arguments } }]`
 * and cannot tell which function to run. Tool-using clients therefore report "cannot call"
 * on every MiniMax model while plain chat keeps working.
 *
 * Fix: forward the name on each delta, only when it is a non-empty string (the chat
 * converter overwrites unconditionally, so an empty string would erase it).
 *
 * Idempotent; keeps a `pack.js.orig-minimax-tool-name` backup next to the target.
 * Usage: node scripts/patch-minimax-tool-name.mjs [--dry]
 */
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'vendor', 'channel-pack', 'pack.js')
const marker = 'xdpoolMinimaxToolName'
const dry = process.argv.includes('--dry')

const ANCHOR = [
  '        yield {',
  '          type: "tool-call-delta",',
  '          index,',
  '          id: ToolCallId8(state?.toolId ?? ""),',
  '          argumentsDelta: d.partial_json',
  '        };',
].join('\n')

const PATCHED = [
  '        yield {',
  '          type: "tool-call-delta",',
  '          index,',
  '          id: ToolCallId8(state?.toolId ?? ""),',
  '          argumentsDelta: d.partial_json,',
  '          /* ' + marker + ': the chat converter needs the function name or the client gets a nameless tool call. */',
  '          ...(typeof state?.toolName === "string" && state.toolName !== "" ? { name: state.toolName } : {})',
  '        };',
].join('\n')

const source = readFileSync(target, 'utf8')
if (source.includes(marker)) {
  console.log('patch-minimax-tool-name: already applied, nothing to do')
  process.exit(0)
}
if (!source.includes(ANCHOR)) {
  console.error('patch-minimax-tool-name: anchor not found — the pack changed, re-derive the patch')
  process.exit(1)
}
if (dry) {
  console.log('patch-minimax-tool-name: would patch 1 site in ' + target)
  process.exit(0)
}
copyFileSync(target, target + '.orig-minimax-tool-name')
writeFileSync(target, source.replace(ANCHOR, PATCHED), 'utf8')
console.log('patch-minimax-tool-name: patched ' + target)
