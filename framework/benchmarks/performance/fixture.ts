import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { validate } from './checks'

// Fixed synthetic inventory. A different slot is exercised in each pair.
const references = Array.from({ length: 4096 }, (_, index) => Bun.hash.wyhash('room-' + index).toString(16))

export async function fixture(root: string, interactive: boolean, pair: number) {
  const src = join(root, 'src')
  for (const dir of ['pages', 'components', 'lib', 'images', 'videos', 'files', 'styles'])
    await mkdir(join(src, dir), { recursive: true })
  const write = (file: string, text: string) => writeFile(join(src, file), text)
  await write(
    'site.json',
    JSON.stringify({
      name: 'Guest house',
      description: 'Synthetic guest house.',
      url: 'https://example.com',
      locale: 'en',
      scroll: 'native',
    }),
  )
  await write(
    'shell.html',
    `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,">
<script src="/router.js" type="module"></script><script src="/assets/js/app.js" type="module"></script>
</head><body><main></main></body></html>`,
  )
  await write('styles.css', 'body { font: 18px system-ui }')
  await write('pages/index.html', '<section id="home"><h1>Guest house</h1><a href="/rooms/">Rooms</a></section>')
  await write('pages/404.html', '<section id="missing"><h1>Missing room</h1></section>')
  if (interactive) {
    await write('lib/rooms.ts', `export const rooms = ${JSON.stringify(references)}`)
    await write(
      'app.ts',
      `const book = document.querySelector('button')
if (book) {
  book.addEventListener('click', async () => {
    const { rooms } = await import('./lib/rooms')
    const result = document.querySelector('output')
    result.textContent = 'Booked ' + rooms[Number(book.dataset.room)]
    result.focus()
  })
  book.disabled = false
}`,
    )
  } else await write('app.ts', 'export {}')

  const slot = pair * 131
  const control = interactive
    ? `<button disabled data-room="${slot}">Book</button><output tabindex="-1"></output>`
    : '<details><summary>Arrival</summary><p>Check in at noon</p></details>'
  const save = (title: string) =>
    write(
      'pages/rooms.html',
      `<head><SEO title="${title}" /></head><section id="rooms"><h1>${title}</h1>${control}</section>`,
    )
  return {
    save,
    reference: references[slot],
    check: (title: string) => check(root, title, interactive ? slot : undefined),
  }
}

async function check(root: string, title: string, slot: number | undefined) {
  const read = (file: string) => readFile(join(root, 'dist', file), 'utf8')
  validate(
    title,
    await read('rooms/index.html'),
    await read('routes/rooms.md'),
    await read('rooms/index.md'),
    JSON.parse(await read('routes/rooms.json')),
    slot,
  )
}
