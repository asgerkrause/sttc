import { expect, test } from 'bun:test'
import { rm } from 'fs/promises'
import { join } from 'path'
import { compare } from '../benchmarks/incremental/site'
import { createBuildContext } from '../build/build-context'
import { runChecks } from '../build/check'
import { auditPublication } from '../build/discovery-audit'
import { serializeJsonFeed } from '../build/feeds'
import { buildForDiscovery } from '../build/index'
import { isJsonObject, type Json } from '../build/json'
import { withSite } from './site'

const site = { name: 'Cafe', url: 'https://cafe.test', description: 'Our menu.', locale: 'en-US' }
const home = { path: '/', locale: 'zh-hant-tw' }
const tea = { path: '/journal/tea/entry/', locale: 'da-dk' }
const coffee = { path: '/journal/coffee/entry/', locale: 'da-DK' }
const journal = { path: '/journal/', locale: 'fr' }
function settings(...localization: (typeof home)[]) {
  return { 'src/site.json': JSON.stringify({ ...site, localization }) }
}

const files = {
  ...settings(home, journal, tea),
  'src/shell.html': '<html lang="{{locale}}"><head></head><body><main></main></body></html>',
  'src/components/Section.html': '<section>{{slot}}</section>',
  'src/components/Note.html': '<p hidden>{{slot}}</p>',
  'src/components/Book.html':
    '<!--\n @attr lang! Original language.\n @schema Book inLanguage=lang\n-->\n<p>{{lang}}</p>',
  'src/pages/index.html':
    '<head><SEO title="茶" /><meta name="author" content="Cafe"></head><h1>茶</h1><Book lang="ja" />',
  'src/pages/café&茶.html': '<head><SEO title="Tea room" /></head><h1>Find us</h1>',
  'content/collections.json': JSON.stringify([
    { name: 'posts', path: 'content/posts', route: 'journal/{slug}/entry', template: 'post.html' },
  ]),
  'src/templates/post.html':
    '<head>{#if unlisted}<SEO unlisted />{:else}<SEO title="{{title}}" description="{{description}}" />{/if}</head><h1>{{title}}</h1>{{body}}',
  'content/posts/private.md':
    '---\ntitle: Private\ndescription: Preview\ndate: 2026-03-04\nunlisted: true\n---\nPrivate.',
  'content/posts/draft.md': '---\ntitle: Draft\ndescription: Preview\ndate: 2026-03-03\ndraft: true\n---\nDraft.',
}
const posts = {
  'content/posts/coffee.md': '---\ntitle: Coffee\ndescription: Beans\ndate: 2026-03-01\n---\n**Roast**.\n',
  'content/posts/tea.md':
    '---\ntitle: Te & is\ndescription: A & B\ndate: 2026-03-02\ndateModified: 2026-03-05\n---\nSmag.\n\n<Note>Hidden</Note>\n',
}

async function checked(rootDir: string) {
  expect(await buildForDiscovery({ rootDir, logger: { log() {}, warn() {} } }, auditPublication)).toEqual([])
}

test('both graphs and route inventories distinguish site, page, generated article and authored languages', async () => {
  await withSite({ ...files, ...posts }, async ({ dir, dist }) => {
    await checked(dir)
    const manifest: Json = JSON.parse(await dist('site.manifest.json'))
    const graph: Json = JSON.parse(await dist('site.jsonld'))
    if (!isJsonObject(manifest) || !Array.isArray(manifest.routes)) throw new Error('Missing route inventory')
    expect(manifest).toMatchObject({ site: { locale: 'en-US' } })
    for (const output of [manifest, graph]) expect(JSON.stringify(output)).not.toMatch(/\/(private|draft|404)\//)
    const routes = [
      ['index', '/', 'zh-Hant-TW'],
      ['café&茶', '/caf%C3%A9&%E8%8C%B6/', 'en-US'],
      ['journal', '/journal/', 'fr'],
      ['journal/tea/entry', '/journal/tea/entry/', 'da-DK'],
      ['journal/coffee/entry', '/journal/coffee/entry/', 'en-US'],
    ]
    for (const [slug, path, locale] of routes) {
      const canonical = site.url + path
      const record = { slug, canonical, locale }
      expect(manifest.routes).toContainEqual(expect.objectContaining(record))
      const route: unknown = JSON.parse(await dist('routes/' + slug + '.json'))
      expect(route).toMatchObject(record)
      const html = await dist(slug === 'index' ? 'index.html' : slug + '/index.html')
      const json = html.match(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/)?.[1]
      if (!json) throw new Error('Missing graph for ' + slug)
      const page: Json = JSON.parse(json)
      for (const output of [graph, page]) {
        if (!isJsonObject(output) || !Array.isArray(output['@graph'])) throw new Error('Missing graph nodes')
        const nodes = output['@graph']
        expect(nodes).toContainEqual(expect.objectContaining({ '@id': canonical + '#webpage', inLanguage: locale }))
        if (slug.endsWith('/entry'))
          expect(nodes).toContainEqual(expect.objectContaining({ '@id': canonical + '#article', inLanguage: locale }))
        if (slug === 'index')
          expect(nodes).toContainEqual(expect.objectContaining({ '@type': 'Book', inLanguage: 'ja' }))
      }
    }
    const markdown = await dist('journal/tea/entry/index.md')
    expect(await dist('routes/journal/tea/entry.md')).toBe(markdown)
    expect(markdown).toContain('Smag.')
    const full = await dist('llms-full.txt')
    for (const text of [await dist('llms.txt'), full]) {
      expect(text).toContain('[Te & is](https://cafe.test/journal/tea/entry/index.md): A & B')
      expect(text).toContain('[Tea room](https://cafe.test/caf%C3%A9&%E8%8C%B6/index.md)')
      expect(text).not.toMatch(/Hidden|Private|Draft|Not found/)
    }
    expect(full).toContain('# Te & is\n\nURL: https://cafe.test/journal/tea/entry/\n\n' + markdown)
  })
})

test('mixed feeds label each public post in publication order and omit a shared language', async () => {
  await withSite({ ...files, ...posts }, async ({ dir, dist }) => {
    await checked(dir)
    const feed: unknown = JSON.parse(await dist('feed.json'))
    expect(feed).not.toHaveProperty('language')
    expect(feed).toMatchObject({
      items: [
        {
          url: 'https://cafe.test/journal/tea/entry/',
          language: 'da-DK',
          content_text: 'Smag.',
          date_published: '2026-03-02T00:00:00.000Z',
        },
        { url: 'https://cafe.test/journal/coffee/entry/', language: 'en-US', content_text: '**Roast**.\n' },
      ],
    })
    const rss = await dist('feed.xml')
    expect(rss).not.toMatch(/<language>|private|draft/)
    expect(rss.match(/<item[^>]*>/g)).toEqual(['<item xml:lang="da-DK">', '<item xml:lang="en-US">'])
    expect(rss).toContain(`<item xml:lang="da-DK">
      <title>Te &amp; is</title>
      <link>https://cafe.test/journal/tea/entry/</link>
      <guid>https://cafe.test/journal/tea/entry/</guid>
      <pubDate>Mon, 02 Mar 2026 00:00:00 GMT</pubDate>
      <description>A &amp; B</description>`)
  })
})

test('reassigning only the locale gives both feeds the common post language and matches a clean build', async () => {
  const next = settings(home, journal, tea, coffee)
  await withSite({ ...files, ...posts }, async ({ dir, dist, write, build }) => {
    await build()
    await write(next)
    await checked(dir)
    const rss = await dist('feed.xml')
    expect(rss).toContain('<language>da-DK</language>')
    expect(rss.match(/<item xml:lang="da-DK">/g)).toHaveLength(2)
    const feed: unknown = JSON.parse(await dist('feed.json'))
    expect(feed).toMatchObject({ language: 'da-DK', items: [{ language: 'da-DK' }, { language: 'da-DK' }] })
    await withSite({ ...files, ...posts, ...next }, async (clean) => {
      await clean.build()
      compare(join(dir, 'dist'), join(clean.dir, 'dist'))
    })
  })
})

test('drafts and unlisted posts alone publish no feeds, and empty JSON serialization retains the default', async () => {
  await withSite({ ...files, ...settings(home) }, async ({ dir, dist }) => {
    await checked(dir)
    for (const file of ['feed.json', 'feed.xml']) await expect(dist(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  expect(serializeJsonFeed(site, [])).toContain('"language": "en-US"')
})

const legacy = { 'src/site.json': JSON.stringify(site) }

test('removing localization restores legacy graphs, inventories and feeds byte for byte', async () => {
  await withSite({ ...files, ...posts, ...legacy }, async ({ dir, dist, write, build }) => {
    await checked(dir)
    const outputs = [
      'journal/tea/entry/index.html',
      'site.jsonld',
      'routes/journal/tea/entry.json',
      'site.manifest.json',
      'feed.xml',
      'feed.json',
    ]
    const before = await Promise.all(outputs.map(dist))
    for (const text of before) expect(text).not.toContain('da-DK')
    expect(before[0]).not.toContain('inLanguage')
    expect(before[2]).not.toContain('"locale"')
    expect(before[4]).toContain('<item>')
    expect(before[5].match(/"language"/g)).toHaveLength(1)
    await write(settings(tea))
    await build()
    for (const file of outputs) expect(await dist(file)).toContain('da-DK')
    await write(legacy)
    await checked(dir)
    expect(await Promise.all(outputs.map(dist))).toEqual(before)
  })
})

const tagged = {
  ...files,
  ...settings(home),
  'content/collections.json': JSON.stringify([{ name: 'posts', route: '{slug}' }]),
  'src/templates/post.html': files['src/templates/post.html'].replace('{{body}}', '<p>{{tagsHtml}}</p>{{body}}'),
  'content/posts/404.md': '---\ntitle: Missing\ndescription: Preview\ndate: 2026-03-04\ntags: [Drinks]\n---\nMissing.',
}
const drink = '<a href="/tags/drinks/">Drinks</a>'

const privatePost = {
  ...legacy,
  'src/shell.html': files['src/shell.html'],
  'src/components/Section.html': files['src/components/Section.html'],
  'src/templates/post.html':
    '<head>{#if unlisted}<SEO unlisted="&#116;rue" />{/if}</head><h1>{{title}}</h1><p>{{tagsHtml}}</p>{{body}}',
  'content/posts/private.md': files['content/posts/private.md'].replace('unlisted:', 'tags: [Drinks]\nunlisted:'),
}

test('a tag can link to the posts index only when a public post generates it', async () => {
  await withSite(
    {
      ...privatePost,
      'content/posts/coffee.md': posts['content/posts/coffee.md'],
      'content/collections.json': JSON.stringify([{ name: 'posts', route: 'tags/drinks/{slug}' }]),
    },
    async ({ dir, dist, write }) => {
      for (const config of [legacy, settings()]) {
        await write(config)
        await checked(dir)
        expect(await dist('tags/drinks/private/index.html')).toContain(drink)
        const index = await dist('tags/drinks/index.html')
        expect(index).toContain('/tags/drinks/coffee/')
        expect(index).not.toContain('/tags/drinks/private/')
      }
      await rm(join(dir, 'content/posts/coffee.md'))
      await checked(dir)
      expect(await dist('tags/drinks/private/index.html')).toContain('<p>Drinks</p>')
      await expect(dist('tags/drinks/index.html')).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
})

test('a tag can link through a configured redirect only to a public destination', async () => {
  const config = { ...site, redirects: 'vercel.json' }
  const redirects = (destination: string) => ({
    'vercel.json': JSON.stringify({
      trailingSlash: true,
      redirects: [{ source: '/tags/drinks/', destination, permanent: true }],
    }),
  })
  await withSite({ ...privatePost, ...redirects('/') }, async ({ dir, dist, write, build }) => {
    const context = createBuildContext({ rootDir: dir })
    for (const options of [config, { ...config, localization: [] }]) {
      await write({ 'src/site.json': JSON.stringify(options) })
      await checked(dir)
      expect(await dist('insights/private/index.html')).toContain(drink)
      expect(await dist('redirects.json')).toBe('[{"source":"/tags/drinks/","destination":"/","status":308}]')
      expect((await runChecks({ context })).errors).toEqual([])
    }
    for (const target of ['/missing/', '/insights/private/']) {
      await write(redirects(target))
      expect((await runChecks({ context })).errors.join()).toContain('Missing or nonpublic destination')
      await expect(build()).rejects.toThrow('Missing or nonpublic destination')
    }
    await write({ ...settings(), ...redirects('/') })
    await checked(dir)
    expect(await dist('insights/private/index.html')).toContain('<p>Drinks</p>')
  })
})

for (const value of ['false', '&#102;alse']) {
  test('legacy tag text survives an overridden unlisted flag ending in ' + value, async () => {
    await withSite(
      {
        ...privatePost,
        'src/templates/post.html': privatePost['src/templates/post.html'].replace(
          'unlisted="&#116;rue"',
          'unlisted unlisted="' + value + '"',
        ),
      },
      async ({ dir, dist, write }) => {
        for (const localized of [false, true]) {
          if (localized) await write(settings())
          await checked(dir)
          expect(await dist('insights/private/index.html')).toContain(localized ? drink : '<p>Drinks</p>')
          expect(await dist('tags/drinks/index.html')).toContain('/insights/private/')
          expect(await dist('feed.json')).toContain('/insights/private/')
        }
      },
    )
  })
}

function sharedTag(directive: string) {
  return {
    ...tagged,
    'src/templates/post.html': tagged['src/templates/post.html'].replace('<SEO unlisted />', directive),
    'content/posts/private.md': privatePost['content/posts/private.md'],
  }
}

for (const directive of [
  '<seo unlisted />',
  '<SEO unlisted="&#116;rue" />',
  '<SeO unlisted="false" unlisted="&#x31;" />',
]) {
  test('tag ownership and author warnings honor ' + directive, async () => {
    await withSite({ ...sharedTag(directive), ...legacy }, async ({ dir, dist, write }) => {
      await rm(join(dir, 'src/pages/404.html'))
      const context = createBuildContext({ rootDir: dir })
      for (const localized of [false, true]) {
        if (localized) await write(settings())
        await checked(dir)
        const page = await dist('private/index.html')
        expect(page).toContain('noindex,nofollow')
        for (const html of [page, await dist('404.html')]) expect(html).toContain(localized ? '<p>Drinks</p>' : drink)
        if (localized) {
          for (const file of ['tags/drinks/index.html', 'feed.xml', 'feed.json'])
            await expect(dist(file)).rejects.toMatchObject({ code: 'ENOENT' })
        } else {
          expect(await dist('tags/drinks/index.html')).toContain('/404/')
          expect(await dist('feed.json')).not.toContain('/private/')
        }
        const report = await runChecks({ context, launch: true })
        expect(report.warnings.filter((message) => message.includes('public post has no author'))).toEqual(
          localized ? [] : [expect.stringContaining('content/posts/404.md')],
        )
      }
    })
  })
}

test('a commented directive and an overridden flag leave a decoded false post public', async () => {
  const directive = '<!-- <SEO unlisted /> --><SEO unlisted unlisted="&#102;alse" />'
  await withSite(sharedTag(directive), async ({ dir, dist }) => {
    await rm(join(dir, 'src/pages/404.html'))
    await checked(dir)
    expect(await dist('404.html')).toContain(drink)
    expect(await dist('tags/drinks/index.html')).toContain('/private/')
    expect(await dist('feed.json')).toContain('/private/')
    const report = await runChecks({ context: createBuildContext({ rootDir: dir }), launch: true })
    expect(report.warnings.join()).toContain('content/posts/private.md: public post has no author')
  })
})

test('a localized 404 post alone owns neither a tag page nor a feed', async () => {
  await withSite(tagged, async ({ dir, dist }) => {
    await rm(join(dir, 'src/pages/404.html'))
    await checked(dir)
    expect(await dist('404.html')).toContain('<p>Drinks</p>')
    for (const file of ['feed.json', 'feed.xml', 'tags/drinks/index.html', 'tags/index.html'])
      await expect(dist(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

test('the 404 post can still link to an independently authored tag page', async () => {
  await withSite({ ...tagged, 'src/pages/tags/drinks.html': '<h1>Menu</h1>' }, async ({ dir, dist }) => {
    await rm(join(dir, 'src/pages/404.html'))
    await checked(dir)
    expect(await dist('404.html')).toContain(drink)
    expect(await dist('tags/drinks/index.html')).toContain('Menu')
  })
})

for (const tag of ['Food', 'Drinks']) {
  test('a localized 404 links only to tags generated by the public post tagged ' + tag, async () => {
    await withSite(
      {
        ...tagged,
        'content/posts/tea.md': '---\ntitle: Tea\ndescription: Menu\ndate: 2026-03-01\ntags: [' + tag + ']\n---\nTea.',
      },
      async ({ dir, dist }) => {
        await rm(join(dir, 'src/pages/404.html'))
        await checked(dir)
        expect(await dist('404.html')).toContain(tag === 'Drinks' ? drink : '<p>Drinks</p>')
        const index = await dist('tags/' + tag.toLowerCase() + '/index.html')
        for (const output of [index, await dist('feed.xml'), await dist('feed.json')]) {
          expect(output).toContain('/tea/')
          expect(output).not.toContain('/404/')
        }
        const report = await runChecks({ context: createBuildContext({ rootDir: dir }), launch: true })
        expect(report.warnings.filter((message) => message.includes('public post has no author'))).toEqual([
          expect.stringContaining('content/posts/tea.md'),
        ])
      },
    )
  })
}

test('legacy 404 tag and feed stay published, but cannot mask a draft after localization', async () => {
  await withSite({ ...tagged, ...legacy }, async ({ dir, dist, write }) => {
    await rm(join(dir, 'src/pages/404.html'))
    await checked(dir)
    expect(await dist('404.html')).toContain(drink)
    for (const file of ['tags/drinks/index.html', 'feed.xml', 'feed.json']) expect(await dist(file)).toContain('/404/')
    await write({
      ...settings(home),
      'content/collections.json': JSON.stringify([
        { name: 'posts', route: '{slug}' },
        { name: 'topics', path: 'content/topics', template: 'post.html', route: 'tags/{slug}' },
      ]),
      'content/topics/drinks.md': '---\ntitle: Unpublished\ndraft: true\n---\nDraft.',
    })
    const report = await runChecks({ context: createBuildContext({ rootDir: dir }), launch: true })
    expect(report.errors.join()).toContain('draft content emitted to dist/tags/drinks/')
  })
})
