import { expect, test } from 'bun:test'
import { join } from 'path'
import { compare } from '../benchmarks/incremental/site'
import { auditDiscovery } from '../build/discovery-audit'
import { loadSiteConfig } from '../build/site-config'
import { withSite } from './site'

const main = '<main></main>'
const marker = 'ROUTEONLY201'
const page = 'src/pages/story.html'
const shell = 'src/shell.html'
const copies = ['routes/story.md', 'story/index.md']

const app = '<script src="/assets/js/app.js" type="module"></script>'
const styles = '<link rel="stylesheet" href="/assets/css/styles.css">'
const font = '<link rel="preload" href="/fonts/test.woff2" as="font">'
const cases: [string, boolean][] = [
  ['<main hidden></main>', false],
  ['<main hidden><!-- preload --!></main>' + main, true],
  ['<main hidden><!-- preload --!>Preload<!-- x --></main>' + main, false],
  ['<main>' + styles + '</main><main hidden></main>', true],
  ['<main hidden>' + styles + '</main>', false],
  ['<main>' + font + '</main><main hidden></main>', true],
  ['<main hidden>' + font + '</main>', false],
  ['<main>' + app + '</main><main hidden></main>', true],
  ['<main hidden>' + app + '</main>', false],
  ['<main data-snz-no-markdown></main>', false],
  ['<div hidden><div>' + main + '</div></div>', false],
  ['<dialog>' + main + '</dialog>', false],
  ['<div data-snz-no-markdown>' + main + '</div>', false],
  ['<main hidden>Preload</main>' + main, true],
  ['<div hidden="until-found">' + main + '</div>', true],
  ['<dialog open>' + main + '</dialog>', true],
  ['<details>' + main + '</details>', true],
  ['<main inert aria-hidden="true"></main>', true],
  ['<div hidden><div></div></div><!-- <main hidden></main> -->' + main, true],
  ['<textarea><div hidden><main></main></textarea><template><main hidden></main></template>' + main, true],
  ['<script type="application/json">"<main></main>"</script><main hidden></main>', false],
  ['<template>' + main + '</template><div hidden><main><!-- slot --></main></div>', false],
]

test.each(cases)('route Markdown follows the shell slot in %s', async (markup, visible) => {
  await withSite({ [page]: '<head><meta name="example" content="1"></head><p>' + marker + '</p>' }, async (site) => {
    const source = await Bun.file(join(site.dir, shell)).text()
    await site.write({ [shell]: source.replace(main, markup) })
    await site.build()
    expect(await site.dist('story/index.html')).toContain('<p>' + marker + '</p>')
    for (const file of copies) expect(await site.dist(file)).toBe(visible ? marker + '\n' : '\n')
    expect((await site.dist('llms-full.txt')).includes(marker)).toBe(visible)
    const config = await loadSiteConfig(join(site.dir, 'src/site.json'))
    const audit = () => auditDiscovery(join(site.dir, 'dist'), ['404', 'index', 'story'], config)
    expect(audit()).toEqual([])
    if (!visible) {
      await site.write({ 'dist/routes/story.md': marker + '\n' })
      expect(audit()).toContainEqual(expect.objectContaining({ file: 'dist/routes/story.md' }))
    }
  })
})

test.each([
  ['<main hidden>' + app + '</main>' + main, ''],
  ['<main hidden><!-- @snz-components-css --></main>' + main, marker],
])('component feed and Markdown follow the final slot in %s', async (markup, expected) => {
  await withSite(
    {
      'src/templates/post.html': '<article>{{body}}</article>',
      'src/components/Section.html': '<section>{{slot}}</section>',
      'src/components/Story.html': '<p>' + marker + '</p><div hidden>OMIT</div><style>p{color:red}</style>',
      'content/posts/story.md': '---\ntitle: Story\ndescription: News\ndate: 2026-03-02\n---\n<Story />\n',
    },
    async (site) => {
      const source = await Bun.file(join(site.dir, shell)).text()
      await site.write({ [shell]: source.replace(main, markup) })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('<p>' + marker + '</p>')
      expect(await site.dist('insights/story/index.md')).toBe(expected + '\n')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
    },
  )
})

test('editing a hidden route matches every file of a fresh dev build', async () => {
  const framework = join(import.meta.dir, '..')
  const env = { ...process.env, SNZ_DEV: '1' }
  const build = [process.execPath, join(framework, 'build/index.ts')]
  await withSite({ [page]: '<p>Before</p>' }, async (site) => {
    const source = await Bun.file(join(site.dir, shell)).text()
    const hidden = { [shell]: source.replace(main, '<main hidden>' + app + '</main>' + main) }
    await site.write(hidden)
    let snapshot = ''
    const initial = Bun.spawn([...build, '--dev-snapshot'], {
      cwd: site.dir,
      env,
      ipc(message: unknown) {
        if (typeof message === 'string') snapshot = message
      },
    })
    expect(await initial.exited).toBe(0)
    expect(snapshot).toBeTruthy()
    const after = { [page]: '<p>' + marker + '</p>' }
    await site.write(after)
    const edit = Bun.spawn([process.execPath, join(framework, 'dev.ts'), '--stage-page'], {
      cwd: site.dir,
      env,
      stdin: 'pipe',
      ipc(message: unknown) {
        if (message === 'ready') {
          edit.stdin.write('p')
          edit.stdin.end()
        }
      },
    })
    edit.stdin.write(`{"source":"${page}","snapshot":${snapshot}}\n`)
    await edit.stdin.flush()
    expect(await edit.exited).toBe(0)
    expect(await site.dist('story/index.html')).toContain(marker)
    expect(await site.dist('story/index.md')).toBe('\n')
    await withSite({ ...hidden, ...after }, async (clean) => {
      expect(await Bun.spawn(build, { cwd: clean.dir, env }).exited).toBe(0)
      compare(join(site.dir, 'dist'), join(clean.dir, 'dist'))
    })
  })
})
