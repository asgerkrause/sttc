import { expect, test } from 'bun:test'
import { rm } from 'fs/promises'
import { join } from 'path'
import { createBuildContext } from '../build/build-context'
import { runChecks } from '../build/check'
import { withSite } from './site'

const site = { name: 'Cafe', url: 'https://cafe.test', description: 'Our menu.', locale: 'en' }
const tea = { path: '/journal/tea/entry/', locale: 'da-dk' }
const files = {
  'src/site.json': JSON.stringify({ ...site, localization: [tea, { path: '/journal/', locale: 'fr' }] }),
  'src/shell.html':
    '<html lang="{{locale}}"><head><template><meta property="og:locale" content="ja"></template></head><body><main></main></body></html>',
  'src/components/Section.html': '<section>{{slot}}</section>',
  'src/components/Story.html':
    '<!--\n @attr lang! Original language.\n @schema BlogPosting inLanguage=lang\n-->\n<p>{{lang}}</p>',
  'src/pages/index.html': '<h1>Cafe</h1><Story lang="ja" />',
  'content/collections.json': JSON.stringify([
    { name: 'posts', route: 'journal/{slug}/entry', loader: true },
    { name: 'notes', path: 'content/notes', route: 'journal/{slug}/note', template: 'post.html' },
  ]),
  'src/collections/posts.ts': `import {appendFileSync} from 'fs'
    export default () => { appendFileSync(import.meta.dir + '/../../calls', 'x'); return {} }`,
  'src/templates/post.html':
    '<head>{#if unlisted}<SEO unlisted />{:else}<SEO title="{{title}}" />{/if}</head><h1>{{title}}</h1>{{body}}',
  'content/notes/tea.md': '---\ntitle: Note\ndescription: Menu\n---\nNote.',
  'content/posts/private.md': '---\ntitle: Private\ndescription: Menu\ndate: 2026-03-04\nunlisted: true\n---\nPrivate.',
  'content/posts/draft.md': '---\ntitle: Draft\ndescription: Menu\ndate: 2026-03-03\ndraft: true\n---\nDraft.',
}
const posts = {
  'content/posts/tea.md': '---\ntitle: Tea\ndescription: Menu\ndate: 2026-03-02\n---\nTea.',
  'content/posts/coffee.md': '---\ntitle: Coffee\ndescription: Menu\ndate: 2026-03-01\n---\nCoffee.',
}

async function check(dir: string, file?: string) {
  for (const allowBrokenLinks of [false, true]) {
    const report = await runChecks({ context: createBuildContext({ rootDir: dir }), allowBrokenLinks })
    if (file) expect(report.errors.join()).toContain(file)
    else expect(report.errors).toEqual([])
    const command = [process.execPath, join(import.meta.dir, '../cli/sttc.ts'), 'check', '--skip-build', '--json']
    if (allowBrokenLinks) command.push('--allow-broken-links')
    const child = Bun.spawn(command, { cwd: dir, stdout: 'pipe', env: process.env })
    const output = await new Response(child.stdout).text()
    const result: unknown = JSON.parse(output)
    expect(await child.exited).toBe(file ? 1 : 0)
    expect(result).toMatchObject({ version: 1, command: 'check', outcome: file ? 'failure' : 'success' })
    if (file) expect(output).toContain(file)
  }
}

const page = 'journal/tea/entry/index.html'
const metadata = 'routes/journal/tea/entry.json'
const conflict = '{"@type":"WebPage","@id":"https://cafe.test/journal/tea/entry/#webpage","inLanguage":"fr"},'
for (const [file, pattern, replacement] of [
  ['index.html', 'lang="en"', 'lang="fr"'],
  ['404.html', 'lang="en"', 'lang="fr"'],
  ['404.html', /[^]+/, ''],
  [metadata, '"inLanguage": "da-DK"', '"inLanguage": "fr"'],
  [metadata, '#article', '#other'],
  [metadata, '"mainEntityOfPage": {', '"mainEntityOfPage": {"inLanguage":"fr",'],
  [metadata, '"extraJsonLd": [', '"extraJsonLd": [' + conflict],
  [metadata, '"@type": "BlogPosting"', '"@context":{"inLanguage":null},"@type": "BlogPosting"'],
  ['routes/index.json', '"extraJsonLd": [', '"extraJsonLd": [{"@id":"/#webpage","inLanguage":"fr"},'],
  ['site.jsonld', '"@context": "https://schema.org",', ''],
  ['site.jsonld', '"@context": "https://schema.org"', '"@context":"https://other.test"'],
  ['site.jsonld', '"description": "Our menu."', '"description": "Stale"'],
  ['journal/private/entry/index.html', '#webpage","name":"Entry — Cafe"', '#webpage","name":"Stale"'],
  ['site.jsonld', '"@type": "WebSite"', '"@type": "Book"'],
  ['site.jsonld', '"isPartOf":', '"missing":'],
  ['site.jsonld', '"@type": "Organization"', '"@type": "Book"'],
  ['site.jsonld', '"publisher":', '"missing":'],
  [metadata, '"publisher":', '"missing":'],
  [page, '"name":"Cafe","url":"https://cafe.test","publisher"', '"name":"Other","url":"https://cafe.test","publisher"'],
  [page, '"@id":"https://cafe.test/#organization"', '"@id":"https://other.test/#organization"'],
  [page, '"@id":"https://cafe.test/#website"', '"@id":"https://other.test/#website"'],
  [page, '"url":"https://cafe.test","publisher"', '"url":"https://other.test","publisher"'],
  ['site.jsonld', '"@type": "WebPage"', '"@context":{"inLanguage":null},"@type": "WebPage"'],
  ['site.jsonld', '"mainEntityOfPage": {', '"mainEntityOfPage": {"inLanguage":"fr",'],
  [page, '"@context":"https://schema.org"', '"@context":null'],
  [page, '"@type":"WebPage"', '"@context":{"inLanguage":null},"@type":"WebPage"'],
  [page, '"@type":"BlogPosting"', '"@context":{"inLanguage":null},"@type":"BlogPosting"'],
  [metadata, '"@type": "BlogPosting"', '"@type": "Book"'],
  [metadata, '"url": "https://cafe.test/journal/tea/entry/"', '"url": "https://cafe.test/"'],
  [metadata, /"extraJsonLd": \[[^]*?\]\s*}/, '"extraJsonLd": []}'],
  [page, /<script type="application\/ld\+json"[^>]*>[^]*?<\/script>/, '$&$&'],
  [
    page,
    '</body>',
    '<script type="application/ld+json">{"@context":"https://schema.org","@graph":[' +
      conflict.slice(0, -1) +
      ']}</script></body>',
  ],
  [page, 'property="og:locale" content="da_DK"', 'property="og:locale&#160;other" content="da_DK"'],
  ['feed.xml', '<item ', '<item xmlns:lang="http://www.w3.org/XML/1998/namespace" lang:lang="de" '],
  ['feed.xml', '<channel>', '<channel xmlns:lang="http://www.w3.org/XML/1998/namespace">'],
  [page, '"@graph":[', '$&' + conflict],
  ['site.jsonld', '"@graph": [', '$&' + conflict],
  [page, /<script type="application\/ld\+json"[^>]*>[^]*?<\/script>/, '<template>$&</template>'],
  ['journal/index.html', 'lang="fr"', 'lang="en"'],
  [page, 'content="da_DK"', 'content="da"'],
  [page, 'content="da_DK"', 'content="da_DK"><meta property="og:locale" content="fr"'],
  [page, /"inLanguage":"da-DK"/, '"inLanguage":"en"'],
  [page, /"inLanguage":"da-DK"(?=[^]*?<\/script>)(?![^]*?"inLanguage")/, '"inLanguage":"en"'],
  ['site.jsonld', /"inLanguage": "da-DK"/, '"inLanguage": "en"'],
  ['site.jsonld', '#article', '#other'],
  ['site.manifest.json', '"locale": "da-DK"', '"locale": "en"'],
  ['routes/journal/tea/entry.json', '"locale": "da-DK"', '"locale": "en"'],
  ['feed.xml', '<guid>https://cafe.test/journal/tea/', '<guid>https://cafe.test/journal/coffee/'],
  ['feed.json', '"id": "https://cafe.test/journal/tea/', '"id": "https://cafe.test/journal/coffee/'],
  ['feed.xml', 'xml:lang="da-DK"', 'xml:lang="en"'],
  ['feed.xml', '<channel>', '<channel><language>en</language>'],
  ['feed.xml', /<item [^]*?<\/item>/, ''],
  ['feed.xml', /<item [^]*?<\/item>/, '$&$&'],
  ['feed.xml', /\/tea\//g, '/private/'],
  ['feed.json', '"language": "da-DK"', '"language": "en"'],
  ['feed.json', '"items":', '"language":"en","items":'],
  ['feed.json', /\{\s*"id"[^]*?\},/, ''],
  ['feed.json', /\{\s*"id"[^]*?\},/, '$&$&'],
  ['feed.json', /\/tea\//g, '/draft/'],
  ['feed.json'],
  ['feed.xml'],
] as const) {
  test(
    'localized publication rejects ' + file + (pattern ? ' ' + pattern + ' -> ' + replacement : ' missing'),
    async () => {
      await withSite({ ...files, ...posts }, async ({ dir, dist, write, build }) => {
        await build()
        const original = await dist(file)
        if (pattern && replacement !== undefined) {
          const changed = original.replace(pattern, replacement)
          expect(changed).not.toBe(original)
          await write({ ['dist/' + file]: changed })
        } else await rm(join(dir, 'dist', file))
        await check(dir, file)
        await write({ ['dist/' + file]: original })
        expect((await runChecks({ context: createBuildContext({ rootDir: dir }) })).errors).toEqual([])
      })
    },
  )
}

test('published identities reuse loader calls and detect stale visibility and source assignments', async () => {
  await withSite({ ...files, ...posts }, async ({ dir, build, write }) => {
    await build()
    const calls = Bun.file(join(dir, 'calls'))
    expect(await calls.text()).toBe('xxx')
    const context = createBuildContext({ rootDir: dir })
    expect((await runChecks({ context })).errors).toEqual([])
    expect(await calls.text()).toBe('xxxxxx')
    await write({ 'src/site.json': JSON.stringify({ ...site, localization: [] }) })
    await check(dir, page)
    await write({ 'content/posts/coffee.md': files['content/posts/private.md'] })
    expect((await runChecks({ context })).errors.join()).toContain('feed.xml')
    await build()
    await check(dir)
  })
})

test('localized feeds require the shared language and disappear with the last public post', async () => {
  await withSite(
    {
      ...files,
      'content/posts/tea.md': posts['content/posts/tea.md'],
      'src/site.json': JSON.stringify({ ...site, localization: [tea] }),
    },
    async ({ dir, build, dist, write }) => {
      await build()
      for (const file of ['feed.json', 'feed.xml']) {
        const original = await dist(file)
        await write({ ['dist/' + file]: original.replace('da-DK', 'en') })
        await check(dir, file)
        await write({ ['dist/' + file]: original })
      }
      await rm(join(dir, 'content/posts/tea.md'))
      await write({ 'src/site.json': JSON.stringify({ ...site, localization: [] }) })
      await build()
      await check(dir)
      for (const file of ['feed.json', 'feed.xml']) {
        await write({ ['dist/' + file]: file.endsWith('xml') ? '<rss><channel/></rss>' : '{"items":[]}' })
        await check(dir, file)
        await rm(join(dir, 'dist', file))
      }
    },
  )
})

for (const dev of [false, true]) {
  test('rendered post graphs include error pages and exclude drafts from feeds, dev=' + dev, async () => {
    const previous = process.env.SNZ_DEV
    try {
      if (dev) process.env.SNZ_DEV = '1'
      else delete process.env.SNZ_DEV
      await withSite(
        {
          ...files,
          ...posts,
          'src/site.json': JSON.stringify({ ...site, localization: [] }),
          'content/collections.json': JSON.stringify([{ name: 'posts', route: '{slug}' }]),
          'content/posts/404.md': posts['content/posts/tea.md'],
        },
        async ({ dir, dist, write, build }) => {
          await rm(join(dir, 'src/pages/404.html'))
          await build()
          for (const feed of ['feed.json', 'feed.xml']) expect(await dist(feed)).not.toMatch(/\/(404|draft|private)\//)
          for (const file of [
            '404.html',
            '404/index.html',
            'private/index.html',
            ...(dev ? ['draft/index.html', 'site.jsonld'] : []),
          ]) {
            const original = await dist(file)
            const changed = original.replace(/(\/(?:404|private|draft)\/#article"[^]*?"inLanguage":\s*)"en"/, '$1"da"')
            expect(changed).not.toBe(original)
            await write({ ['dist/' + file]: changed })
            await check(dir, file)
            await write({ ['dist/' + file]: original })
          }
          await check(dir)
        },
      )
    } finally {
      if (previous === undefined) delete process.env.SNZ_DEV
      else process.env.SNZ_DEV = previous
    }
  })
}

test('RSS language and identity fields require unqualified elements and the reserved xml binding', async () => {
  await withSite(
    { ...files, 'content/posts/tea.md': posts['content/posts/tea.md'] },
    async ({ dir, dist, write, build }) => {
      await build()
      const original = await dist('feed.xml')
      for (const tag of ['rss', 'channel', 'language', 'item', 'link', 'guid']) {
        const changed = original.replace(new RegExp('<' + tag + '(?=[ >])', 'g'), '$& xmlns="urn:other"')
        expect(changed).not.toBe(original)
        await write({ 'dist/feed.xml': changed })
        await check(dir, 'feed.xml')
      }
      for (const tag of ['channel', 'item']) {
        await write({ 'dist/feed.xml': original.replace('<' + tag, '<' + tag + ' xmlns:xml="urn:other"') })
        await check(dir, 'feed.xml')
      }
      await write({
        'dist/feed.xml': original.replace('<item ', '<item xmlns="" xmlns:xml="http://www.w3.org/XML/1998/namespace" '),
      })
      await check(dir)
    },
  )
})

test('active canonical claims fail fresh builds while unrelated schema, references and inert examples survive', async () => {
  const reference = { '@id': site.url + '/#webpage', name: 'Home' }
  const claim = { ...reference, '@type': 'WebPage', inLanguage: 'da' }
  const schema = (value: Record<string, unknown>) =>
    '<script type="application/ld+json">' + JSON.stringify({ '@context': 'https://schema.org', ...value }) + '</script>'
  const route = (head: string) => ({ 'src/pages/index.html': '<head>' + head + '</head><h1>Cafe</h1>' })
  const control = route(
    schema({ '@type': 'Book', inLanguage: 'ja', about: reference }) +
      schema({ '@context': { '@base': 'https://other.test/' }, '@id': '#webpage', inLanguage: 'da' }) +
      schema({ '@graph': [reference, { ...reference, inLanguage: 'en' }] }),
  )
  await withSite({ ...files, ...posts, ...control }, async ({ dir, write, build, dist }) => {
    await build()
    const before = await dist('index.html')
    const inert =
      '<template><script type="application/ld+json">{}</script>' +
      schema(claim) +
      '</template><!--' +
      schema(claim) +
      '-->'
    await write({ 'dist/index.html': before.replace('</head>', inert + '</head>') })
    await check(dir)
    for (const node of [
      claim,
      { '@graph': [claim] },
      { '@id': '#webpage', inLanguage: 'da' },
      { '@context': { '@base': '/sub/' }, '@id': '../#webpage', inLanguage: 'da' },
      { '@type': 'Book', mainEntityOfPage: { '@id': '/#webpage', inLanguage: 'da' } },
    ]) {
      await write(route(schema(node)))
      await expect(build(['--allow-broken-links'])).rejects.toThrow('#webpage')
    }
    await write(control)
    await build()
    await check(dir)
  })
})

test('the checked build verifies extraJsonLd without the post loader', async () => {
  await withSite({ ...files, ...posts }, async ({ dir, build, dist, write }) => {
    await build()
    await rm(join(dir, 'src/collections/posts.ts'))
    const context = createBuildContext({ rootDir: dir })
    const original = await dist(metadata)
    for (const allowBrokenLinks of [false, true]) {
      const scan = () => runChecks({ context, validatedBuildInputs: true, allowBrokenLinks })
      await write({ ['dist/' + metadata]: original.replace('"inLanguage": "da-DK"', '"inLanguage": "fr"') })
      expect((await scan()).errors.join()).toContain(metadata)
      await write({ ['dist/' + metadata]: original })
      expect((await scan()).errors).toEqual([])
    }
    expect(await Bun.file(join(dir, 'calls')).text()).toBe('xxx')
  })
})

test('relative article and page claims use the first active base and URL normalization', async () => {
  await withSite({ ...files, ...posts }, async ({ dir, dist, write, build }) => {
    await build()
    const html = await dist(page)
    for (const [base, id, conflict] of [
      ['', '#article', true],
      ['', '/journal/tea/entry/#webpage', true],
      ['', 'https://CAFE.test:443/journal/tea/entry/#article', true],
      ['/journal/', 'tea/entry/#article', true],
      ['/journal/', '#article', false],
      ['https://other.test/', '/journal/tea/entry/#webpage', false],
    ] as const) {
      const schema = JSON.stringify({ '@context': 'https://schema.org', '@id': id, inLanguage: 'fr' })
      const markup =
        '<template><base href="/wrong/"></template><base href="' +
        base +
        '"><base href="/wrong/"><script type="application/ld+json; charset=utf-8">' +
        schema +
        '</script>'
      await write({ ['dist/' + page]: html.replace('</head>', markup + '</head>') })
      await check(dir, conflict ? page : undefined)
    }
  })
})

const claim = '{"@context":"https://schema.org","@id":"#webpage","name":"A\u00a0B","inLanguage":"da"}'
const jsonType = 'type="application/ld+json"'
const plainType = 'type="text/plain"'
for (const [label, base, type, conflict] of [
  ['foreign base', '<base href="https://other.test/">', jsonType, false],
  ['nonbreaking space before href', '<base \u00a0href="https://other.test/">', jsonType, true],
  ['nonbreaking space before plain type', '', ' \u00a0' + plainType + ' ' + jsonType, true],
  ['nonbreaking space before JSON type', '', ' \u00a0' + jsonType + ' ' + plainType, false],
] as const) {
  test('active language claim with ' + label, async () => {
    await withSite({ ...files, ...posts }, async ({ dir, dist, write, build }) => {
      await build()
      const original = await dist('index.html')
      const markup = base + '<script ' + type + '>' + claim + '</script>'
      await write({ 'dist/index.html': original.replace('</head>', markup + '</head>') })
      await check(dir, conflict ? 'index.html' : undefined)
      await write({ 'src/pages/index.html': '<head>' + markup + '</head><h1>Home</h1>' })
      if (conflict) await expect(build()).rejects.toThrow('#webpage')
      else {
        await build()
        expect(await dist('index.html')).toContain(claim)
        await check(dir)
      }
    })
  })
}

for (const file of ['index.html', '404/index.html', '404.html']) {
  test('an authored WebPage cannot replace the connected graph in ' + file, async () => {
    const canonical = site.url + (file === 'index.html' ? '/' : '/404/')
    const graph = {
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'Organization', '@id': site.url + '/#organization', url: site.url, name: site.name },
        {
          '@type': 'WebSite',
          '@id': site.url + '/#website',
          url: site.url,
          name: site.name,
          publisher: { '@id': site.url + '/#organization' },
        },
        {
          '@type': 'WebPage',
          '@id': canonical + '#webpage',
          url: canonical,
          name: 'Cafe',
          description: site.description,
          inLanguage: 'en',
          isPartOf: { '@id': site.url + '/#website' },
        },
      ],
    }
    const source =
      '<head><SEO title="New &amp; improved" description="Current   hours" /><script type="application/ld+json">' +
      JSON.stringify(graph) +
      '</script></head><h1>Page</h1>'
    await withSite(
      { ...files, ...posts, [file === 'index.html' ? 'src/pages/index.html' : 'src/pages/404.html']: source },
      async ({ dir, dist, write, build }) => {
        await build()
        const original = await dist(file)
        const renderer = /<script type="application\/ld\+json" data-snz-head>[^]*?<\/script>/
        for (const changed of [
          original.replace(renderer, ''),
          original.replace('"name":"New & improved"', '"name":"Old"'),
          original.replace('"description":"Current   hours"', '"description":"Old"'),
          original.replace('type="application/ld+json"', 'type="text/plain"'),
          original.replace('"@type":"Organization"', '"@type":"Book"'),
          original.replace('"publisher":', '"missing":'),
          original.replace(renderer, '<template>$&</template>'),
          original.replace('"@type":"WebSite"', '"@type":"Book"'),
          original.replace('"isPartOf":', '"missing":'),
        ]) {
          expect(changed).not.toBe(original)
          await write({ ['dist/' + file]: changed })
          await check(dir, file)
        }
        await write({ ['dist/' + file]: original })
        await check(dir)
      },
    )
  })
}

for (const [prefix, suffix, active] of [
  ['<svg>', '</svg>', false],
  ['<math>', '</math>', false],
  ['<svg><p></p>', '</svg>', true],
  ['<math><p></p>', '</math>', true],
  ['<math></br>', '</math>', true],
  ['<svg><font color="red">', '</font></svg>', true],
  ['<svg><font>', '</font></svg>', false],
  ['<svg><foreignObject><math><div></div></math></foreignObject>', '</svg>', false],
  ['<svg><foreignObject>', '</foreignObject></svg>', true],
  ['<svg><title>', '</title></svg>', true],
  ['<svg><desc>', '</desc></svg>', true],
  ['<math><mtext>', '</mtext></math>', true],
  ['<math><annotation-xml encoding="text/html">', '</annotation-xml></math>', true],
  ['<math><annotation-xml encoding="text/plain">', '</annotation-xml></math>', false],
  ['<svg><foreignObject><math>', '</math></foreignObject></svg>', false],
] as const) {
  test('only HTML bases resolve JSON-LD in ' + prefix, async () => {
    await withSite({ ...files, ...posts }, async ({ dir, dist, write, build }) => {
      await build()
      const original = await dist('index.html')
      const fragment =
        prefix + '<base href="https://other.test/"></base>' + suffix + '<script ' + jsonType + '>' + claim + '</script>'
      await write({ 'dist/index.html': original.replace('</body>', fragment + '</body>') })
      await check(dir, active ? undefined : 'index.html')
      await write({ 'src/pages/index.html': '<h1>Home</h1>' + fragment })
      if (active) await build()
      else await expect(build()).rejects.toThrow('#webpage')
    })
  })
}

test('configured organization fields survive authored facts and remain required', async () => {
  const organization = { name: 'Cafe Ltd', legalName: 'Cafe Limited', contact: { email: 'info@cafe.test' } }
  await withSite(
    { ...files, ...posts, 'src/site.json': JSON.stringify({ ...site, organization, localization: [tea] }) },
    async ({ dir, dist, write, build }) => {
      await build()
      const original = await dist('index.html')
      const extended = original.replace('"name":"Cafe Ltd"', '"name":"Cafe Ltd","additionalType":"Cafe"')
      expect(extended).not.toBe(original)
      await write({ 'dist/index.html': extended })
      await check(dir)
      for (const field of ['Cafe Ltd', 'Cafe Limited', 'info@cafe.test']) {
        await write({ 'dist/index.html': extended.replace(field, 'wrong') })
        await check(dir, 'index.html')
      }
    },
  )
})

test('SVG title exposes HTML scripts except inside HTML templates', async () => {
  await withSite({ ...files, ...posts }, async ({ dir, dist, write, build }) => {
    const fragment = '<svg><title><script ' + jsonType + '>' + claim + '</script></title></svg>'
    await write({ 'src/pages/index.html': '<h1>Home</h1><template>' + fragment + '</template>' })
    await build()
    const original = await dist('index.html')
    await write({ 'dist/index.html': original.replace('</body>', fragment + '</body>') })
    await check(dir, 'index.html')
    await write({ 'src/pages/index.html': '<h1>Home</h1>' + fragment })
    await expect(build()).rejects.toThrow('#webpage')
  })
})

test('generated WebPage matches the article modification date in HTML', async () => {
  await withSite(
    {
      ...files,
      ...posts,
      'content/posts/tea.md': posts['content/posts/tea.md'].replace('date:', 'modified: 2026-03-05\ndate:'),
    },
    async ({ dir, dist, write, build }) => {
      await build()
      const original = await dist(page)
      const changed = original.replace('"dateModified":', '"missing":')
      expect(changed).not.toBe(original)
      await write({ ['dist/' + page]: changed })
      await check(dir, page)
    },
  )
})

test('matching component facts extend a generated BlogPosting without replacing it', async () => {
  const url = site.url + tea.path
  const topic = '<Topic uri="' + url + '#article" url="' + url + '" lang="da-DK" topic="Tea" />'
  await withSite(
    {
      ...files,
      ...posts,
      'src/components/Topic.html':
        '<!--\n @attr uri! Article ID.\n @attr url! Canonical URL.\n @attr lang! Language.\n @attr topic! Topic.\n @schema BlogPosting @id=uri,url=url,inLanguage=lang,keywords=topic\n-->\n<p>{{topic}}</p>',
      'content/posts/tea.md': posts['content/posts/tea.md'] + '\n' + topic,
    },
    async ({ dir, dist, write, build }) => {
      await build()
      await check(dir)
      for (const file of [page, metadata]) {
        const original = await dist(file)
        expect(original).toContain('"keywords"')
        for (const changed of [
          original.replace(/"da-DK"(?=,\s*"keywords")/, '"fr"'),
          original.replace('"mainEntityOfPage":', '"missing":'),
        ]) {
          expect(changed).not.toBe(original)
          await write({ ['dist/' + file]: changed })
          await check(dir, file)
        }
        await write({ ['dist/' + file]: original })
      }
    },
  )
})

for (const [type, suffix] of [
  ['WebPage', '#webpage'],
  ['BlogPosting', '#article'],
] as const) {
  test(type + ' accepts matching facts in either order and requires a complete node', async () => {
    await withSite({ ...files, ...posts }, async ({ dir, dist, write, build }) => {
      await build()
      const original = await dist(page)
      const url = site.url + tea.path
      const fact = JSON.stringify({ '@type': type, '@id': url + suffix, url, inLanguage: 'da-DK', keywords: 'Tea' })
      for (const changed of [
        original.replace('"@graph":[', '$&' + fact + ','),
        original.replace(']}</script>', ',' + fact + '$&'),
      ]) {
        expect(changed).not.toBe(original)
        await write({ ['dist/' + page]: changed })
        await check(dir)
        await write({
          ['dist/' + page]: changed.replace(type === 'WebPage' ? '"isPartOf":' : '"mainEntityOfPage":', '"missing":'),
        })
        await check(dir, page)
      }
    })
  })
}

test('authored Article metadata does not supply a generated WebPage modification date', async () => {
  const date = '2026-03-04T00:00:00Z'
  const extra =
    '<meta property="article:modified_time" content="' +
    date +
    '"><script type="application/ld+json">' +
    JSON.stringify({ '@context': 'https://schema.org', '@type': 'Article', dateModified: date, inLanguage: 'en' }) +
    '</script>'
  await withSite(
    { ...files, ...posts, 'src/pages/index.html': '<head>' + extra + '</head><h1>Cafe</h1>' },
    async ({ dir, build }) => {
      await build()
      await check(dir)
    },
  )
})
