import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from '../performance/fixture'

export type Stack = 'astro' | 'sttc'
export const original = 'Breakfast starts at eight'
export const notice = 'Check in at noon'

function routes(size: number) {
  return ['index', '404', 'rooms', ...Array.from({ length: size - 3 }, (_, i) => 'rooms/' + (i + 1))]
}

function section(route: string, paragraph = original, shared = notice) {
  const title =
    route === 'index'
      ? 'Guest house'
      : route === '404'
        ? 'Missing room'
        : route === 'rooms'
          ? 'Rooms'
          : 'Room ' + route.slice(6)
  return `<section id="rooms"><h1 id="heading">${title}</h1><p>${paragraph}</p><aside>${shared}</aside></section>`
}

export async function site(root: string, size: number, stack: Stack) {
  const astro = stack === 'astro'
  const src = join(root, 'src')
  if (!astro) await fixture(root, false, 0)
  const extension = astro ? '.astro' : '.html'
  const component = join(src, 'components/Notice' + extension)
  const page = join(src, 'pages/rooms' + extension)
  await Bun.write(component, `<aside>${notice}</aside>`)
  if (astro) {
    await Bun.write(join(src, 'styles.css'), 'body { font: 18px system-ui }')
    await Bun.write(join(root, 'astro.config.mjs'), 'export default { devToolbar: { enabled: false } }')
  }
  for (const route of routes(size)) {
    const body = section(route).replace(`<aside>${notice}</aside>`, '<Notice />')
    const prefix = route.includes('/') ? '../..' : '..'
    const source = astro
      ? `---
import Notice from '${prefix}/components/Notice.astro'
import '${prefix}/styles.css'
---
<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"></head><body><main>${body}</main></body></html>`
      : body
    await Bun.write(join(src, 'pages', route + extension), source)
  }
  return { page, component }
}

export function check(html: string, route: string, paragraph = original, shared = notice) {
  const body = html.match(/<main[^>]*>([\s\S]*?)<\/main>/)?.[1]
  assert.equal(body?.trim().replace(/>\s+</g, '><'), section(route, paragraph, shared), route)
}

export function checkBuild(root: string, size: number) {
  for (const route of routes(size)) {
    const output = route === 'index' || route === '404' ? route + '.html' : route + '/index.html'
    check(readFileSync(join(root, 'dist', output), 'utf8'), route)
  }
}

export function edits(files: Awaited<ReturnType<typeof site>>) {
  return [
    ['first', files.page, 'Breakfast starts at nine', original],
    ['warm', files.page, 'Breakfast starts at ten', 'Breakfast starts at nine'],
    ['shared', files.component, 'Check in at two', notice],
  ]
}
