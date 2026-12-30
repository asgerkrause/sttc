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

const draft = '---\ntitle: Secret\ndraft: true\n---\nPrivate draft.'
const post = '---\ntitle: Story\ndescription: A story.\ndate: 2026-01-01\ntags: [Fun, Deep Work]\n---\nStory.'
const topics = { name: 'topics', path: 'content/topics', template: 'post.html', route: 'tags/{slug}' }
const indexes = { name: 'indexes', path: 'content/indexes', template: 'post.html', route: '{slug}' }
async function launchImage() {
  return new Bun.Image(join(repo, 'templates/default/src/images/og.png'))
    .resize(1200, 630, { fit: 'fill' })
    .png()
    .bytes()
}

const articles = {
  'src/site.json': JSON.stringify({ ...site, image: '/assets/og.webp', redirects: 'vercel.json' }),
  'src/pages/index.html': '<head><SEO title="Home" /></head><h1>Home</h1>',
  'src/pages/404.html': '<head><SEO title="Not found" /></head><h1>Not found</h1>',
  'src/components/Section.html': '<section>{{slot}}</section>',
  'src/templates/post.html': '<head><SEO title="{{title}}" /></head><h1>{{title}}</h1>{{body}}',
  'content/collections.json': JSON.stringify([topics, indexes]),
  'content/posts/story.md': post,
  'content/topics/fun.md': draft,
  'content/topics/deep-work.md': draft,
  'content/indexes/tags.md': draft,
}

for (const prefix of ['insights', 'journal']) {
  test(`generated ${prefix} and tag owners supersede discarded drafts in fresh and standalone checks`, async () => {
    const collections = [
      topics,
      indexes,
      { name: 'posts', path: 'content/posts', route: 'journal/{slug}/entry', template: 'post.html' },
    ]
    await withSite(
      {
        ...articles,
        'src/images/og.png': await launchImage(),
        'content/collections.json':
          prefix === 'journal' ? JSON.stringify(collections) : articles['content/collections.json'],
        [`content/indexes/${prefix}.md`]: draft,
        'vercel.json': config(
          ...[prefix, 'tags', 'tags/fun', 'tags/deep-work'].map((slug, i) => ({
            ...english,
            source: `/old-${i}/`,
            destination: `/${slug}/`,
          })),
        ),
      },
      async ({ dir, build, dist, write }) => {
        const context = createBuildContext({ rootDir: dir })
        await build()
        expect((await runChecks({ context })).errors).toEqual([])
        await build(['--launch'])
        expect((await runChecks({ context, launch: true })).errors).toEqual([])
        expect(await dist('tags/fun/index.html')).not.toContain('Private draft')
        await write({ 'src/site.json': JSON.stringify({ ...site, image: '/assets/og.webp' }) })
        await build(['--launch'])
        expect((await runChecks({ context, launch: true })).errors).toEqual([])
        await write({ 'src/site.json': articles['src/site.json'] })
        await build()
        await write({ 'content/posts/story.md': post.replace('Fun, ', '') })
        const stale = await runChecks({ context, launch: true })
        expect(stale.errors.join()).toContain('nonpublic destination')
        expect(stale.errors.join()).toContain('draft content emitted to dist/tags/fun/')
        await expect(build()).rejects.toThrow(/nonpublic destination/)
      },
    )
  })
}

test('new production tags cannot legitimize a stale dev draft', async () => {
  await withSite(
    {
      ...articles,
      'content/posts/story.md': post.replace('Fun, ', ''),
      'content/collections.json': JSON.stringify([topics]),
      'content/topics/deep-work.md': draft.replace('title:', 'slug: unused\ntitle:'),
      'vercel.json': config(),
    },
    async ({ dir, write, dist }) => {
      const child = Bun.spawn([process.execPath, join(repo, 'framework/cli/sttc.ts'), 'build'], {
        cwd: dir,
        env: { ...Bun.env, SNZ_DEV: '1' },
        stdout: 'ignore',
      })
      expect(await child.exited).toBe(0)
      expect(await dist('tags/fun/index.html')).toContain('Private draft')
      const context = createBuildContext({ rootDir: dir })
      expect((await runChecks({ context, launch: true })).errors.join()).toContain(
        'draft content emitted to dist/tags/fun/',
      )
      await write({
        'content/posts/story.md': post,
        'vercel.json': config({ ...english, destination: '/tags/fun/' }),
        'dist/redirects.json': JSON.stringify([{ source: english.source, destination: '/tags/fun/', status: 308 }]),
      })
      const report = await runChecks({ context, launch: true })
      expect(report.errors.join()).toContain('nonpublic destination')
      expect(report.errors.join()).toContain('draft content emitted to dist/tags/fun/')
    },
  )
})

test('ownership adds no loader passes and excludes unlisted posts', async () => {
  await withSite(
    {
      ...articles,
      'src/images/og.png': await launchImage(),
      'content/collections.json': JSON.stringify([topics, indexes, { name: 'posts', loader: true }]),
      'content/posts/story.md': post.replace('Fun, Deep Work', 'Other'),
      'src/collections/posts.ts': `import {appendFileSync} from 'fs'
      export default () => {
        appendFileSync(import.meta.dir + '/../../calls', 'x')
        return {tags:['Fun']}
      }`,
      'vercel.json': config({ ...english, destination: '/tags/fun/' }),
    },
    async ({ dir, build, write }) => {
      const context = createBuildContext({ rootDir: dir })
      const calls = Bun.file(join(dir, 'calls'))
      await build()
      expect(await calls.text()).toBe('x')
      expect((await runChecks({ context })).errors).toEqual([])
      expect(await calls.text()).toBe('xx')
      // Launch has two existing passes, including validation of the finished stage.
      await build(['--launch'])
      expect(await calls.text()).toBe('xxxx')
      expect((await runChecks({ context, launch: true })).errors).toEqual([])
      expect(await calls.text()).toBe('xxxxxx')
      await write({ 'src/templates/post.html': articles['src/templates/post.html'].replace('<SEO ', '<SEO unlisted ') })
      const hidden = await runChecks({ context, launch: true })
      expect(hidden.errors.join()).toContain('nonpublic destination')
      expect(hidden.errors.join()).toContain('draft content emitted to dist/tags/fun/')
      expect(hidden.errors.join()).toContain('draft content emitted to dist/tags/index.html')
      expect(await calls.text()).toBe('xxxxxxxx')
    },
  )
})

for (const [template, slug] of [
  ['tags', 'tags/fun'],
  ['posts-index', 'insights'],
]) {
  test(`unlisted ${template} resolves Image even when its template omits imgMain`, async () => {
    const image = await launchImage()
    await withSite(
      {
        ...articles,
        'src/images/og.png': image,
        'src/images/guide.jpg': await new Bun.Image(image).jpeg().bytes(),
        'src/components/Image.html': '<figure>{#if alt}{{imgMain}}{:else}Preview{/if}</figure>',
        'src/components/Cover.html': '<div><Image src="{{asset}}" alt="" /></div>',
        'content/posts/story.md': post.replace('Fun, Deep Work', 'Fun'),
        'content/indexes/insights.md': draft,
        [`src/templates/${template}.html`]:
          '<head><SEO title="Index" unlisted /></head><h1>Index</h1>' +
          (template === 'tags' ? '<Image src="guide" alt="" />' : '<Cover asset="guide" />') +
          '{{items}}',
        'vercel.json': config({ ...english, destination: '/' }),
      },
      async ({ dir, build, dist, write }) => {
        const context = createBuildContext({ rootDir: dir })
        await build(['--launch'])
        const path = slug + '/index.html'
        const html = await dist(path)
        expect(html).toContain('<figure>Preview</figure>')
        expect(html).not.toContain('<img ')
        await rm(join(dir, 'node_modules/.cache'), { recursive: true, force: true })
        for (const launch of [false, true]) expect((await runChecks({ context, launch })).errors).toEqual([])
        expect(await dist(path)).toBe(html)
        expect(await Bun.file(join(dir, 'node_modules/.cache/sttc/images/guide.json')).exists()).toBe(false)
        await write({ ['dist/' + path]: html.replace('Preview', 'Private draft') })
        expect((await runChecks({ context, launch: true })).errors.join()).toContain(
          'draft content emitted to dist/' + slug + '/',
        )
      },
    )
  })

  test(`unlisted ${template} owns its output but never a stale unlisted draft`, async () => {
    const source = '<head><SEO title="Index" unlisted /></head><Section><h1>Index</h1>{{items}}</Section>'
    const collection = template === 'tags' ? topics : indexes
    const name = template === 'tags' ? 'fun' : 'insights'
    await withSite(
      {
        ...articles,
        'src/images/og.png': await launchImage(),
        'content/collections.json': JSON.stringify([{ ...collection, template: 'draft.html' }]),
        [`src/templates/${template}.html`]: source,
        'src/templates/draft.html':
          '<head><SEO title="{{title}}" unlisted /></head><Section><h1>Index</h1>{{body}}</Section>',
        [`${collection.path}/${name}.md`]: draft.replace('Secret', 'Index'),
        'content/posts/story.md': post
          .replace('Fun, Deep Work', 'Other')
          .replace('title: Story', 'title: Story\ndraft: true'),
        'src/pages/docs.html': '<head><SEO title="Docs" /></head><h1>Docs</h1>',
        'vercel.json': config(english),
      },
      async ({ dir, write, build, dist }) => {
        const context = createBuildContext({ rootDir: dir })
        const child = Bun.spawn([process.execPath, join(repo, 'framework/cli/sttc.ts'), 'build'], {
          cwd: dir,
          env: { ...Bun.env, SNZ_DEV: '1' },
          stdout: 'ignore',
        })
        expect(await child.exited).toBe(0)
        const stale = await dist(slug + '/index.html')
        expect(stale).toContain('Private draft')
        expect(stale).toContain('noindex')
        await write({ 'content/posts/story.md': post.replace('Fun, Deep Work', 'Fun') })
        expect((await runChecks({ context, launch: true })).errors.join()).toContain(
          'draft content emitted to dist/' + slug + '/',
        )
        expect((await runChecks({ context })).errors.join()).toContain('cannot verify unlisted generated page')
        for (const launch of [false, true]) {
          await build(launch ? ['--launch'] : [])
          expect(await dist(slug + '/index.html')).not.toContain('Private draft')
          await expect(dist('routes/' + slug + '.json')).rejects.toThrow()
          expect((await runChecks({ context, launch })).errors).toEqual([])
        }
        await write({ ['dist/routes/' + slug + '.json']: JSON.stringify({ schemas: ['CollectionPage'] }) })
        expect((await runChecks({ context, launch: true })).errors.join()).toContain('draft content emitted')
        await rm(join(dir, 'dist/routes/' + slug + '.json'))
        await write({ 'vercel.json': config({ ...english, destination: '/' + slug + '/' }) })
        await expect(build()).rejects.toThrow(/nonpublic destination/)
        expect((await runChecks({ context })).errors.join()).toContain('nonpublic destination')
      },
    )
  })
}

test('unlisted generated owners retain responsive image markup without a build cache', async () => {
  const image = await launchImage()
  await withSite(
    {
      ...articles,
      'src/images/og.png': image,
      'src/images/guide.png': image,
      'src/components/Image.html': await Bun.file(join(repo, 'templates/default/src/components/Image.html')).text(),
      'src/templates/posts-index.html':
        '<head><SEO title="Index" unlisted /></head><h1>Stories</h1><Image src="guide" alt="Guide" preview="true" />{{items}}',
      'content/indexes/insights.md': draft,
      'vercel.json': config({ ...english, destination: '/' }),
    },
    async ({ dir, build, dist, write }) => {
      const context = createBuildContext({ rootDir: dir })
      await build(['--launch'])
      const html = await dist('insights/index.html')
      expect(html).toContain('srcset=')
      await rm(join(dir, 'node_modules/.cache'), { recursive: true, force: true })
      expect((await runChecks({ context, launch: true })).errors).toEqual([])
      expect(await Bun.file(join(dir, 'node_modules/.cache/sttc/images/guide.json')).exists()).toBe(false)
      await write({ 'dist/insights/index.html': html.replace('alt="Guide"', 'alt="Private draft"') })
      expect((await runChecks({ context, launch: true })).errors.join()).toContain(
        'draft content emitted to dist/insights/',
      )
    },
  )
})

for (const optIn of [false, true]) {
  const settings = optIn ? articles['src/site.json'] : JSON.stringify({ ...site, image: '/assets/og.webp' })
  test(`unlisted index normalizes same-site covers with redirects ${optIn}`, async () => {
    const image = await launchImage()
    await withSite(
      {
        ...articles,
        'src/site.json': settings,
        'src/shell.html':
          '<!doctype html><html><head><title>Shell</title><script type="application/ld+json">{}</script><meta name="theme-color" content="red"></head><body><main></main></body></html>',
        'src/images/og.png': image,
        'src/images/guide.png': image,
        'content/posts/story.md': post
          .replace('Fun, Deep Work', 'Fun')
          .replace('tags:', 'cover: ' + site.url + '/src/images/guide.png\ntags:'),
        'src/templates/tags.html':
          '<head><SEO title="Fun" unlisted /><meta name="keywords" content="Public"></head><h1>Fun</h1>{#each posts as post}<img src="{{post.cover}}" alt="Photo">{/each}',
        'vercel.json': config({ ...english, destination: '/' }),
      },
      async ({ dir, build, dist, write }) => {
        const context = createBuildContext({ rootDir: dir })
        await build(['--launch'])
        const html = await dist('tags/fun/index.html')
        expect(html).toContain('/assets/images/guide.webp')
        for (const launch of [false, true]) expect((await runChecks({ context, launch })).errors).toEqual([])
        for (const changed of [
          html.replace('content="Public"', 'content="Private"'),
          html.replace('<meta name="theme-color"', '<!-- Private --><meta name="theme-color"'),
        ]) {
          await write({ 'dist/tags/fun/index.html': changed })
          expect((await runChecks({ context, launch: true })).errors.join()).toContain(
            'draft content emitted to dist/tags/fun/',
          )
        }
      },
    )
  })

  test(`stale draft head alone fails launch with redirects ${optIn}`, async () => {
    await withSite(
      {
        ...articles,
        'src/site.json': settings,
        'src/images/og.png': await launchImage(),
        'content/collections.json': JSON.stringify([{ ...topics, path: 'content/disputed', template: 'topic.html' }]),
        'content/disputed/fun.md': '---\ntitle: Fun\ndraft: true\n---\n',
        'content/posts/story.md': post.replace('Fun, Deep Work', ''),
        'src/templates/topic.html':
          '<head><SEO title="{{title}}" unlisted /><meta name="keywords" content="Private"></head><h1>{{title}}</h1>{{body}}',
        'src/templates/tags.html': '<head><SEO title="Fun" unlisted /></head><h1>Fun</h1>',
        'vercel.json': config({ ...english, destination: '/' }),
      },
      async ({ dir, build, dist, write }) => {
        const context = createBuildContext({ rootDir: dir })
        const child = Bun.spawn([process.execPath, join(repo, 'framework/cli/sttc.ts'), 'build'], {
          cwd: dir,
          env: { ...Bun.env, SNZ_DEV: '1' },
          stdout: 'ignore',
        })
        expect(await child.exited).toBe(0)
        const stale = await dist('tags/fun/index.html')
        expect(stale).toContain('content="Private"')
        await write({ 'content/posts/story.md': post.replace('Fun, Deep Work', 'Fun') })
        const errors = (await runChecks({ context, launch: true })).errors
        await build(['--launch'])
        const clean = await dist('tags/fun/index.html')
        expect(clean).not.toContain('content="Private"')
        expect(clean.split('<main>')[1]).toEqual(stale.split('<main>')[1])
        expect(errors.join()).toContain('draft content emitted to dist/tags/fun/')
        expect((await runChecks({ context, launch: true })).errors).toEqual([])
      },
    )
  })
}
