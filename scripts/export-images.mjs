// Freeze signed Notion images in HTML, hydration props and client navigation data.
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

const saved = new Map()
const max = 25 * 1024 * 1024
fs.mkdirSync('out/post-images', { recursive: true })
async function download(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(25000) })
      if (!r.ok || +r.headers.get('content-length') > max) throw Error()
      const chunks = []
      let size = 0
      for await (const chunk of r.body) {
        size += chunk.length
        if (size > max) throw Error()
        chunks.push(chunk)
      }
      const data = Buffer.concat(chunks)
      const hex = data.subarray(0, 12).toString('hex')
      const ext = hex.startsWith('ffd8ff') ? 'jpg'
        : hex.startsWith('89504e470d0a1a0a') ? 'png'
        : hex.startsWith('47494638') ? 'gif'
        : hex.endsWith('57454250') && hex.startsWith('52494646') ? 'webp'
        : /66747970617669(66|73)$/.test(hex) ? 'avif' : null
      if (!ext || size < 16) throw Error()
      const path = '/post-images/' + createHash('sha256').update(data).digest('hex') + '.' + ext
      fs.writeFileSync('out' + path, data)
      return path
    } catch {
      if (attempt === 2) throw Error('Cannot safely export Notion image; retaining prior deployment')
      await wait(1000 * (attempt + 1))
    }
  }
}
async function visit(node, links) {
  if (!node || typeof node !== 'object') return
  if (node.block && node.signed_urls) {
    for (const [id, src] of Object.entries(node.signed_urls)) {
      const block = node.block[id]?.value
      if ((block?.value || block)?.type !== 'image' || !/^https:\/\/file\.notion\.com\/f\//.test(src)) continue
      const key = new URL(src).pathname
      if (!saved.has(key)) saved.set(key, await download(src))
      // The renderer appends &t=<block id> to signed URLs. Keep it in the query.
      // Root-relative paths are remapped to NOTION_HOST during client navigation.
      links.set(src, 'https://www.thefox.work' + saved.get(key) + '?v=1')
    }
  }
  for (const v of Object.values(node)) if (v && typeof v === 'object') await visit(v, links)
}
for (const name of fs.readdirSync('out', { recursive: true })) {
  if (!name.endsWith('.html') && !(name.startsWith('_next/data/') && name.endsWith('.json'))) continue
  const file = 'out/' + name
  let text = fs.readFileSync(file, 'utf8')
  if (!text.includes('file.notion.com')) continue
  const raw = name.endsWith('.json') ? text : text.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s)?.[1]
  if (!raw) continue
  const links = new Map()
  await visit(JSON.parse(raw), links)
  for (const [src, path] of links) {
    for (const pattern of [src, src.replaceAll('&', '&amp;'), src.replaceAll('&', '\\u0026')]) {
      text = text.replaceAll(pattern, path)
    }
  }
  if (links.size) fs.writeFileSync(file, text)
}
console.log('[export] localized images:', saved.size)
