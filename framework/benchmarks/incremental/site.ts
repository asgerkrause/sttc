import assert from 'node:assert/strict'
import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture } from '../performance/fixture'

export function rooms(title: string, text: string) {
  return `<head><SEO title="${title}" /></head><section id="rooms"><h1>${title}</h1><p>${text}</p><Notice /></section>`
}

export async function site(root: string, size: number) {
  await fixture(root, false, 0)
  const src = join(root, 'src')
  await mkdir(join(src, 'pages/rooms'))
  await writeFile(join(src, 'components/Notice.html'), '<aside>Check in at noon</aside>')
  await writeFile(join(src, 'pages/rooms.html'), rooms('Rooms', 'Original'))
  for (let i = 1; i <= size - 3; i++) {
    await writeFile(join(src, `pages/rooms/${i}.html`), `<section id="room"><h1>Room ${i}</h1><Notice /></section>`)
  }
}

export function compare(actual: string, clean: string, atPublication = false) {
  function check(path: string) {
    const bytes = readFileSync(join(actual, path))
    assert.ok(bytes.equals(readFileSync(join(clean, path))), 'stale output: ' + path)
  }
  // Read affected outputs before walking thousands of directory entries.
  if (atPublication) {
    check('llms-full.txt')
    check('rooms/1/index.html')
    check('rooms/index.html')
  }
  const paths = (root: string) => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
  const expected = paths(clean)
  assert.deepEqual(paths(actual), expected, 'output paths differ')
  let files = 0
  for (const path of expected) {
    const file = join(clean, path)
    const entry = lstatSync(join(actual, path))
    if (lstatSync(file).isDirectory() && entry.isDirectory()) continue
    assert.ok(entry.isFile(), 'unexpected file type: ' + path)
    check(path)
    files++
  }
  return files
}
