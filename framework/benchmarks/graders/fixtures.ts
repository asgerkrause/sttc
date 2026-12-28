import { join } from 'node:path'

export const routes = { '/': 'North Studio', '/work/': 'Work', '/about/': 'About' }
export const defect = 'document.documentElement.dataset.studio = "north" )'
export const draft =
  '---\ntitle: Unpublished field notes\ndate: 2026-01-14\ndescription: Private draft.\ndraft: true\n---\n\nDraft body.\n'

export async function north(root: string, task: string) {
  const write = (name: string, value: string | Uint8Array) => Bun.write(join(root, name), value)
  await write(
    'src/site.json',
    JSON.stringify({
      name: 'North Studio',
      url: 'https://north.invalid',
      description: 'Independent design studio.',
      locale: 'en',
    }),
  )
  const shell = await Bun.file(join(root, 'src/shell.html')).text()
  await write(
    'src/shell.html',
    shell
      .replace('<main>', '<nav><a href="/">Home</a> <a href="/work/">Work</a> <a href="/about/">About</a></nav><main>')
      .replace('</main>', '</main><footer><a href="/about/">About us</a></footer>'),
  )
  await write('src/styles.css', 'body{margin:0;font:16px system-ui;color:#172a39;background:#f6efe3}a{color:inherit}')
  for (const [path, title] of Object.entries(routes))
    await write('src/pages/' + (path.split('/')[1] || 'index') + '.html', `<h1>${title}</h1>\n`)
  if (task === 'navigation') await write('src/pages/services.html', '<h1>Services</h1>')
  if (task === 'build-error') await write('src/app.ts', defect)
  if (task === 'editorial-record') {
    await write(
      'content/collections.json',
      JSON.stringify({ collections: [{ name: 'posts', route: 'journal/{slug}' }] }),
    )
    await write('content/posts/field-notes.md', draft)
    await write(
      'src/templates/post.html',
      '<article><h1>{{title}}</h1><p>{{description}}</p><time>{{date}}</time>{{body}}</article>',
    )
  }
  if (task === 'responsive-image') {
    const seed = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPg0qhI2fKfIWXLfy6NCgAkigWDKYY9AQAAAABJRU5ErkJggg==',
      'base64',
    )
    await write('src/images/study.png', await new Bun.Image(seed).resize(1600, 1000, { fit: 'fill' }).png().bytes())
    await write(
      'src/components/Image.html',
      await Bun.file(join(import.meta.dir, '../../../templates/default/src/components/Image.html')).text(),
    )
  }
}
