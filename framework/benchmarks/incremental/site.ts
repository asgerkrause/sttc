import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs'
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

const paths = (root: string) => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()

// Plan reads before the save. At the event, avoid traversing either tree
// until the critical outputs and all expected changes have been checked.
export function publicationCheck(actual: string, clean: string, starter = false) {
  const priority = new Set(
    starter ? ['llms-full.txt', 'index.html'] : ['llms-full.txt', 'rooms/1/index.html', 'rooms/index.html'],
  )
  const previous = new Set(paths(actual))
  for (const path of paths(clean)) {
    const file = join(clean, path)
    const present = previous.delete(path)
    if (lstatSync(file).isFile() && (!present || !readFileSync(file).equals(readFileSync(join(actual, path))))) {
      priority.add(path)
    }
  }
  return () => {
    for (const path of priority) checkBytes(actual, clean, path)
    for (const path of previous) assert.ok(!existsSync(join(actual, path)), 'stale output: ' + path)
    compare(actual, clean)
  }
}

function checkBytes(actual: string, clean: string, path: string) {
  const bytes = readFileSync(join(actual, path))
  assert.ok(bytes.equals(readFileSync(join(clean, path))), 'stale output: ' + path)
}

export function compare(actual: string, clean: string) {
  const expected = paths(clean)
  assert.deepEqual(paths(actual), expected, 'output paths differ')
  let files = 0
  for (const path of expected) {
    const file = join(clean, path)
    const entry = lstatSync(join(actual, path))
    if (lstatSync(file).isDirectory() && entry.isDirectory()) continue
    assert.ok(entry.isFile(), 'unexpected file type: ' + path)
    checkBytes(actual, clean, path)
    files++
  }
  return files
}
