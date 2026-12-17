#!/usr/bin/env node
// Minimal asar reader: list entries / extract files. Node >=20, no deps.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const ASAR = '/Applications/DSH Desktop.app/Contents/Resources/app.asar'

export function loadArchive() {
  const fd = readFileSync(ASAR, { flag: 'r' })
  const buf = readFileSync(ASAR)
  // Try known layouts: [u32 headerPickleSize][u32 headerJsonSize][json]
  for (const [off, lenAt] of [[8, 4], [4, 0]]) {
    try {
      const jsonSize = buf.readUInt32LE(lenAt)
      if (jsonSize <= 0 || jsonSize > 300 * 1024 * 1024) continue
      const json = buf.subarray(off, off + jsonSize).toString('utf8')
      const header = JSON.parse(json)
      if (header && header.files) {
        return { header, dataStart: off + jsonSize, buf }
      }
    } catch { /* try next */ }
  }
  throw new Error('cannot parse asar header')
}

export function walk(node, prefix = '', out = []) {
  if (!node) return out
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) walk(child, prefix ? `${prefix}/${name}` : name, out)
  } else {
    out.push({ path: prefix, size: node.size ?? 0, offset: node.offset ? Number(node.offset) : 0, node })
  }
  return out
}

export function readEntry(arch, entry) {
  const start = arch.dataStart + entry.offset
  const data = arch.buf.subarray(start, start + entry.size)
  if (entry.node.unpacked) return null
  return data
}

const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const arch = loadArchive()
  const files = walk(arch.header)
  const cmd = process.argv[2]
  if (!cmd || cmd === 'list') {
    const pat = process.argv[3] ? new RegExp(process.argv[3]) : null
    const hits = files.filter(f => !pat || pat.test(f.path))
    console.log(`entries: ${files.length}, dataStart: ${arch.dataStart}`)
    for (const f of hits.slice(0, 200)) console.log(f.path, f.size)
    if (hits.length > 200) console.log(`...and ${hits.length - 200} more`)
  } else if (cmd === 'json') {
    const entry = files.find(f => f.path === process.argv[3])
    if (!entry) { console.error('not found'); process.exit(1) }
    console.log(readEntry(arch, entry).toString('utf8'))
  } else if (cmd === 'extract') {
    const prefix = process.argv[3]
    const dest = resolve(process.argv[4])
    let n = 0
    for (const f of files) {
      if (!f.path.startsWith(prefix)) continue
      const data = readEntry(arch, f)
      if (!data) continue
      const out = join(dest, f.path.slice(prefix.length).replace(/^\//, ''))
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, data)
      n++
    }
    console.log(`extracted ${n} files -> ${dest}`)
  }
}
