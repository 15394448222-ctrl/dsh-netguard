#!/usr/bin/env node
// Grep inside app.asar using the Electron-node asar-aware fs. Usage: node asar-grep.mjs <regex> [subpath-filter]
import { readdirSync, readFileSync, statSync } from 'node:fs'
const ASAR = '/Applications/DSH Desktop.app/Contents/Resources/app.asar'
const re = new RegExp(process.argv[2], 'i')
const filter = process.argv[3] ? new RegExp(process.argv[3]) : /node_modules\/@deepseek-ai\/[^/]+\/lib\//
const skip = /\.(png|jpg|jpeg|gif|webp|woff2?|ttf|ico|map|node|wasm|mp4|zip|gz)$/i

function walk(dir, out = []) {
  let ents = []
  try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    const p = `${dir}/${e.name}`
    if (e.isDirectory()) walk(p, out)
    else if (!skip.test(e.name)) out.push(p)
  }
  return out
}

const files = walk(`${ASAR}/node_modules/@deepseek-ai`)
console.log(`scanning ${files.length} files...`)
let hits = 0
for (const f of files) {
  const rel = f.slice(ASAR.length + 1)
  if (!filter.test(rel)) continue
  let text
  try { text = readFileSync(f, 'utf8') } catch { continue }
  if (text.length > 2_000_000) continue
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      console.log(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 300)}`)
      if (++hits >= 120) { console.log('... hit cap 120'); process.exit(0) }
    }
  }
}
console.log(`done, ${hits} hits`)
