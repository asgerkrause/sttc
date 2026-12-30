import defaults from '../../templates/default/vercel.json'
import { expect, test } from 'bun:test'
import { cp, rm } from 'fs/promises'
import { join } from 'path'
import { createBuildContext } from '../build/build-context'
import { checkBuiltOutput, runChecks } from '../build/check'
import { startServer } from './browser/fixture'
import { withSite } from './site'

const repo = join(import.meta.dir, '../..')
const site = { name: 'Guides', description: 'Public guides', url: 'https://guides.example.org' }
const enabled = JSON.stringify({ ...site, redirects: 'vercel.json' })
const english = { source: '/old/', destination: '/docs/', permanent: true }
const danish = { source: '/da/gammel/', destination: '/da/docs/start/', statusCode: 301 }
function config(...redirects: unknown[]) {
  return JSON.stringify({ ...defaults, redirects, unrelated: 'private' })
}
const files = {
  'src/site.json': enabled,
  'vercel.json': config(english, danish),
  'src/pages/docs.html': '<h1>Docs</h1>',
  'src/pages/da/docs/start.html': '<h1 lang="da">Kom i gang</h1>',
  'src/files/test.txt': 'asset',
}

test('checked publication accepts ordinary links, isolates host rules and rejects stale tables', async () => {
  await withSite(
    {
      ...files,
      'src/pages/index.html': '<h1>Home</h1><a href="/old?a=1&amp;a=2#top">Old</a><area href="/da/gammel/">',
    },
    async ({ dir, build, write, dist }) => {
      await build()
      const context = createBuildContext({ rootDir: dir })
      const raw = await dist('redirects.json')
      expect(JSON.parse(raw)).toEqual([
        { source: '/old/', destination: '/docs/', status: 308 },
        { source: '/da/gammel/', destination: '/da/docs/start/', status: 301 },
      ])
      expect(await dist('sitemap.xml')).not.toContain('/old/')
      const errors: string[] = []
      await checkBuiltOutput(context.distDir, (message) => errors.push(message), false)
      expect(errors).toEqual([])
      await write({
        'src/site.json': JSON.stringify({
          ...site,
          redirects: 'vercel.json',
          author: { name: 'Writer', url: '/old/' },
          product: { name: 'Docs', description: 'Guide', path: '/old/' },
        }),
      })
      const { warnings } = await runChecks({ context, launch: true })
      expect(warnings.join()).toContain('product.path')
      expect(warnings.join()).toContain('author.url')
      await write({ 'src/site.json': enabled })
      await write({ 'vercel.json': config({ ...english, destination: '/missing/' }) })
      await expect(build(['--allow-broken-links'])).rejects.toThrow(/nonpublic/)
      expect(await dist('redirects.json')).toBe(raw)
      expect((await runChecks({ context, allowBrokenLinks: true })).errors.join()).toContain('vercel.json')
      await write({ 'vercel.json': files['vercel.json'] })
      for (const table of [
        '{',
        '[]',
        raw.replace('/docs/', '/'),
        raw.replace('/docs/', '//external/'),
        raw.replace('308', '308,"extra":1'),
      ]) {
        await write({ 'dist/redirects.json': table })
        const report = await runChecks({ context, launch: true, allowBrokenLinks: true })
        expect(report.errors.join()).toContain('dist/redirects.json')
      }
      await rm(join(dir, 'dist/redirects.json'))
      expect((await runChecks({ context })).errors).toContainEqual(
        expect.stringContaining('missing dist/redirects.json'),
      )
      await write({ 'src/pages/docs.html': '<link rel="stylesheet" href="/old/">' })
      await expect(build()).rejects.toThrow(/broken route \/old/)
      await write({ 'src/pages/docs.html': '<a href="/lost/">Lost</a>' })
      await expect(build()).rejects.toThrow(/broken route \/lost/)
      await write({ 'src/pages/docs.html': '<img src="/assets/files/lost.png">' })
      await expect(build()).rejects.toThrow(/missing public asset/)
    },
  )
})

test('legacy rules stay opaque and only enabled projects reserve the output', async () => {
  await withSite(files, async ({ dir, build, write, dist }) => {
    await build()
    const context = createBuildContext({ rootDir: dir })
    await write({ 'src/site.json': JSON.stringify(site), 'vercel.json': config({ ...english, source: '/:wild*' }) })
    expect((await runChecks({ context })).errors.join()).toContain('unexpected dist/redirects.json')
    await build()
    await expect(dist('redirects.json')).rejects.toThrow()
    const home = await dist('index.html')
    await write({ 'vercel.json': config() })
    await build()
    expect(await dist('index.html')).toBe(home)
    await write({ 'src/pages/redirects.json/child.html': '<h1>Child</h1>' })
    await build()
    await write({ 'src/site.json': enabled })
    await expect(build()).rejects.toThrow(/Reserved route/)
    expect(await dist('redirects.json/child/index.html')).toContain('Child')
  })
})

test('published content and generated indexes qualify, hidden pages and drafts do not', async () => {
  const post = '---\ntitle: Guide\ndate: 2026-01-01\ndescription: A guide.\n---\nGuide'
  await withSite(
    {
      ...files,
      'src/components/Section.html': '<section>{{slot}}</section>',
      'src/templates/post.html': '<h1>{{title}}</h1>{{body}}',
      'content/posts/guide.md': post,
      'content/posts/draft.md': post.replace('title:', 'draft: true\ntitle:'),
      'src/pages/private.html': '<head><SEO unlisted /></head><h1>Private</h1>',
      'vercel.json': config({ ...english, destination: '/insights/guide/' }, { ...danish, destination: '/insights/' }),
    },
    async ({ build, write, dir }) => {
      await build()
      for (const destination of ['/private/', '/insights/draft/']) {
        await write({ 'vercel.json': config({ ...english, destination }) })
        const child = Bun.spawn(
          [process.execPath, join(repo, 'framework/cli/sttc.ts'), 'check', '--json', '--allow-broken-links'],
          { cwd: dir, env: { ...Bun.env, SNZ_DEV: '1' }, stdout: 'pipe' },
        )
        const output = await new Response(child.stdout).text()
        expect(await child.exited).toBe(1)
        expect(output).toContain('nonpublic destination')
      }
    },
  )
})

async function request(base: string, path: string, method = 'GET') {
  return fetch(base + path, { method, redirect: 'manual' })
}

async function until(base: string, status: number, location: string | null = null, path = '/old/') {
  for (let i = 0; i < 200; i++) {
    const response = await request(base, path)
    await response.text()
    if (response.status === status && response.headers.get('location') === location) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for ${status} ${location}`)
}

test('dev and copied-dist preview serve literal moves and dev recovers without stale rules', async () => {
  await withSite(files, async ({ dir, write, dist }) => {
    const dev = await startServer(dir, repo, 'dev')
    try {
      const copy = join(dir, 'copy')
      await cp(join(dir, 'dist'), join(copy, 'dist'), { recursive: true })
      const preview = await startServer(copy, repo, 'preview')
      try {
        for (const { url } of [dev, preview]) {
          for (const method of ['GET', 'HEAD']) {
            for (const [path, status, target] of [
              ['/old/', 308, '/docs/'],
              ['/old', 308, '/docs/'],
              ['/da/gammel/', 301, '/da/docs/start/'],
            ] as const) {
              const query = '?x=a%2Fb&x=two+words&empty=&raw=%ff'
              const response = await request(url, path + query, method)
              expect(response.status).toBe(status)
              expect(response.headers.get('location')).toBe(target + query)
              expect(await response.text()).toBe('')
              expect((await request(url, target + query, method)).status).toBe(200)
            }
          }
          for (const path of ['/', '/docs', '/docs/', '/assets/files/test.txt'])
            expect((await request(url, path)).status).toBe(200)
          for (const path of [
            '/Old/',
            '/old//',
            '/old%2F',
            '/%6Fld/',
            '/%',
            '/..%2Fpackage.json',
            '/assets/missing',
            '/unknown',
          ])
            expect((await request(url, path)).status).toBe(404)
        }
        await write({ 'vercel.json': config({ ...english, destination: '/' }) })
        await until(dev.url, 308, '/')
        await until(preview.url, 308, '/docs/')
        const raw = await dist('redirects.json')
        for (const [source, text] of [
          ['src/styles.css', 'body{margin:1px}'],
          ['src/pages/docs.html', '<h1>Changed</h1>'],
        ] as const) {
          await write({ 'dist/redirects.json': raw.replace('"destination":"/"', '"destination":"/docs/"') })
          await until(dev.url, 308, '/docs/')
          await write({ [source]: text })
          await until(dev.url, 308, '/')
        }
        await write({ 'vercel.json': config({ ...english, destination: '/missing/' }) })
        await until(dev.url, 500)
        await write({ 'vercel.json': config(english) })
        await until(dev.url, 308, '/docs/')
        await write({ 'vercel.json': config() })
        await until(dev.url, 404)
        await write({ 'copy/dist/redirects.json': raw.replace('"destination":"/"', '"destination":"//external/"') })
        await until(preview.url, 404)
        expect(await Bun.file(join(dir, 'vercel.json')).text()).toBe(config())
        expect(await Bun.file(join(dir, 'src/site.json')).text()).toBe(enabled)
        await rm(join(dir, 'vercel.json'))
        await until(dev.url, 500)
      } finally {
        await preview.stop()
      }
    } finally {
      await dev.stop()
    }
  })
}, 30000)

for (const attrs of ['rel="apple-touch-icon"', 'rel="mask-icon"', 'rel="prefetch" as="font"', '']) {
  test(`<link ${attrs}> requires a direct file even beside a valid navigation link`, async () => {
    await withSite(
      { ...files, 'src/pages/index.html': `<a href="/old/">Old</a><link ${attrs} href="/old/">` },
      async ({ build }) => {
        await expect(build()).rejects.toThrow(/broken route \/old/)
      },
    )
  })
}

test('root moves resolve to index.html and similarly named files do not shadow moves', async () => {
  await withSite(
    { ...files, 'vercel.json': config({ ...english, destination: '/' }) },
    async ({ dir, build, write }) => {
      await build()
      const context = createBuildContext({ rootDir: dir })
      await write({ 'dist/old.txt': 'text', 'dist/old/other.html': 'other', 'dist/index.html.html': 'other' })
      expect((await runChecks({ context })).errors).toEqual([])
      await rm(join(dir, 'dist/index.html'))
      expect((await runChecks({ context })).errors.join()).toContain('nonpublic destination')
    },
  )
})

for (const shadow of ['old', 'old.html', 'docs.html', 'da/docs/start.html']) {
  test(`redirect checks reject a shadowing dist/${shadow}`, async () => {
    await withSite(files, async ({ dir, build, write }) => {
      await build()
      const context = createBuildContext({ rootDir: dir })
      await write({ [`dist/${shadow}`]: 'stale' })
      const errors: string[] = []
      await checkBuiltOutput(context.distDir, (message) => errors.push(message), true)
      expect(errors.join()).toContain('redirects.json')
      expect((await runChecks({ context, launch: true, allowBrokenLinks: true })).errors.join()).toContain(
        'redirects.json',
      )
    })
  })
}

test('dev serves checked moves without a homepage and still prioritizes build errors', async () => {
  await withSite(files, async ({ dir, write }) => {
    const dev = await startServer(dir, repo, 'dev')
    try {
      await rm(join(dir, 'src/pages/index.html'))
      await until(dev.url, 503, null, '/')
      for (const method of ['GET', 'HEAD']) {
        const response = await request(dev.url, '/old/', method)
        expect(response.status).toBe(308)
        expect(response.headers.get('location')).toBe('/docs/')
        expect((await request(dev.url, '/docs/', method)).status).toBe(200)
      }
      await write({ 'vercel.json': config({ ...english, destination: '/' }) })
      await until(dev.url, 500)
    } finally {
      await dev.stop()
    }
  })
}, 15000)
