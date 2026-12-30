import { expect, test } from 'bun:test'
import { cp, rename, rm } from 'fs/promises'
import { join } from 'path'
import defaults from '../../templates/default/vercel.json'
import { compare } from '../benchmarks/incremental/site'
import { auditDiscovery } from '../build/discovery-audit'
import { loadSiteConfig } from '../build/site-config'
import { startServer } from './browser/fixture'
import { withSite } from './site'

const repo = join(import.meta.dir, '../..')
const site = { name: 'Cafe', url: 'https://cafe.test', description: 'Our menu.', scroll: 'native', locale: 'en-US' }
const danish = { path: '/da/', locale: 'da-dk' }
const price = { path: '/da/priser/', locale: 'da-DK' }
const shell = `<!doctype html>
<html lang="{{locale}}">
<head>
  <meta charset="UTF-8">
  <script src="/router.js" type="module"></script>
  <script src="/assets/js/app.js" type="module"></script>
</head>
<body data-default="{{site.locale}}">
  {#if isLocale.da-DK}<DanishNav />{:else}<nav><a href="/">Home</a><a href="/prices/">Prices</a></nav>{/if}
  <main></main>
  <footer>{#if isLocale.en-US}Contact{:else if isLocale.da-DK}Kontakt{:else}{{locale}}{/if}</footer>
</body></html>`
const nav = '<nav><a href="/da/">Forside</a><a href="/da/priser/">Priser</a></nav>'
const pages = {
  'src/shell.html': shell,
  'src/components/DanishNav.html': nav,
  'src/pages/prices.html': '<h1>Prices</h1>',
  'src/pages/da.html': '<h1>Forside</h1>',
  'src/pages/da/priser.html': '<head><SEO title="Priser" /><meta name="author" content="Cafe"></head><h1>Priser</h1>',
}
const post = '---\ntitle: Kaffe\ndescription: Smag.\ndate: 2026-01-01\n---\nSmag.'
const articles = {
  'src/components/Section.html': '<section>{{slot}}</section>',
  'src/templates/post.html': '<h1>{{title}}</h1>{{body}}',
  'content/posts/kaffe.md': post,
  'content/posts/draft.md': post.replace('title:', 'draft: true\ntitle:'),
  'src/pages/private.html': '<head><SEO unlisted /></head><h1>Private</h1>',
}
const moves = {
  'vercel.json': JSON.stringify({
    ...defaults,
    redirects: [{ source: '/old/', destination: '/da/priser/', permanent: true }],
  }),
}

function config(localization: unknown, extra = {}) {
  return JSON.stringify({ ...site, ...extra, localization }, null, 2)
}

test('rejects a lone translation at the source and points at the shell for wrong lang', async () => {
  await withSite(pages, async ({ write, build }) => {
    await write({
      'src/site.json': config([{ path: '/', locale: 'en', group: 'home' }]),
    })
    await expect(build()).rejects.toMatchObject({
      file: 'src/site.json',
      line: 11,
      hint: expect.stringMatching(/remove.*group/i),
    })
    await write({ 'src/site.json': config([danish]), 'src/shell.html': shell.replace('{{locale}}', 'en-US') })
    await expect(build()).rejects.toMatchObject({
      file: 'src/shell.html',
      line: 2,
      hint: expect.stringContaining('{{locale}}'),
    })
  })
})

test('only final listed owners qualify, even when broken links are allowed', async () => {
  await withSite({ ...pages, ...articles, ...moves }, async ({ dir, write, build }) => {
    for (const path of ['/old/', '/missing/', '/404/', '/private/', '/insights/draft/']) {
      await write({ 'src/site.json': config([{ path, locale: 'da' }], { redirects: 'vercel.json' }) })
      await expect(build(['--allow-broken-links'])).rejects.toMatchObject({
        file: 'src/site.json',
        line: 10,
        message: expect.stringContaining(path),
        hint: expect.any(String),
      })
    }
    // Dev actually composes the draft, so a missing owner cannot explain this rejection.
    await write({ 'src/site.json': config([{ path: '/insights/draft/', locale: 'da' }]) })
    const child = Bun.spawn([process.execPath, join(repo, 'framework/cli/sttc.ts'), 'build', '--json'], {
      cwd: dir,
      env: { ...Bun.env, SNZ_DEV: '1' },
      stdout: 'pipe',
    })
    const output = await new Response(child.stdout).text()
    expect(await child.exited).toBe(1)
    expect(output).toContain('Cannot localize /insights/draft/')
  })
})

test('only required variants contribute behavior and shared head scripts cannot escape a branch', async () => {
  const conditional = shell.replace('</head>', '{#if isLocale.da-DK}<script>console.log("hej")</script>{/if}</head>')
  await withSite(
    {
      ...pages,
      'src/shell.html': conditional,
      'src/components/DanishNav.html': nav + '<script>el.hidden = true</script><style>nav{display:none}</style>',
      'src/site.json': config([], { runtime: 'none' }),
    },
    async ({ build, dist, write }) => {
      await build()
      expect(await dist('da/index.html')).not.toContain('components.')
      await write({ 'src/site.json': config([danish]) })
      await expect(build()).rejects.toMatchObject({ file: 'src/shell.html', hint: expect.stringMatching(/component/) })
      await write({ 'src/shell.html': shell, 'src/site.json': config([danish], { runtime: 'none' }) })
      await expect(build()).rejects.toMatchObject({
        file: 'src/components/DanishNav.html',
        message: expect.stringMatching(/runtime/),
      })
    },
  )
})

test('the assigned root does not replace the default for hidden pages, posts or their Markdown', async () => {
  await withSite(
    {
      ...pages,
      ...articles,
      'src/shell.html': shell.replace('<main>', '{#if isLocale.da-DK}<main hidden>{:else}<main>{/if}'),
      'src/site.json': config([
        { ...danish, path: '/' },
        { ...danish, path: '/insights/kaffe/' },
      ]),
      'content/posts/english.md': post
        .replace('Kaffe', 'Coffee')
        .replace('---\nSmag.', '---\n<Section>Visible.</Section>'),
      'content/posts/kaffe.md': post.replace('---\nSmag.', '---\n<Section>Hidden body.</Section>'),
    },
    async ({ dist, build }) => {
      await build()
      expect(await dist('index.html')).toContain('lang="da-DK"')
      expect(await dist('private/index.html')).toContain('lang="en-US"')
      expect(await dist('404.html')).toContain('lang="en-US"')
      expect(await dist('insights/kaffe/index.md')).toBe('\n')
      expect(await dist('insights/english/index.md')).toContain('Visible.')
      expect(await dist('feed.json')).toContain('Visible.')
      expect(await dist('feed.json')).not.toContain('Hidden body.')
    },
  )
})

for (const runtime of [undefined, 'none']) {
  test(`localized navigation, assets and audited metadata on first response with runtime ${runtime ?? 'default'}`, async () => {
    const localization = [
      danish,
      price,
      { path: '/insights/', locale: 'da-DK' },
      { path: '/insights/kaffe/', locale: 'da-DK' },
      { path: '/café&茶/', locale: 'zh-hant-TW' },
    ]
    await withSite(
      {
        ...pages,
        ...articles,
        ...moves,
        'src/site.json': config(localization, { runtime, redirects: 'vercel.json' }),
        'src/pages/café&茶.html': '<h1>茶</h1>',
        'src/pages/da/unassigned.html': '<h1>English</h1>',
        'src/styles.css': '@font-face{font-family:Menu;src:url("./styles/menu.woff2")}',
        'src/styles/menu.woff2': 'font',
        'src/images/menu.png': await new Bun.Image(join(repo, 'templates/default/src/images/og.png'))
          .resize(120, 60, { fit: 'fill' })
          .png()
          .bytes(),
        'src/components/Image.html': '<figure>{{imgMain}}</figure>',
        'src/components/DanishNav.html':
          nav.replace('Forside', '<Image src="menu" max="60" alt="Forside" />') +
          '<style>nav{color:salmon}</style>' +
          (runtime ? '' : '<script>el.dataset.mounted = "once"</script>'),
      },
      async ({ dir, build, dist, write }) => {
        await build()
        const slugs = [
          'index',
          'prices',
          'da',
          'da/priser',
          'da/unassigned',
          'private',
          '404',
          'insights',
          'insights/kaffe',
          'café&茶',
        ]
        const settings = await loadSiteConfig(join(dir, 'src/site.json'))
        expect(auditDiscovery(join(dir, 'dist'), slugs, settings)).toEqual([])
        for (const slug of slugs) {
          const path = slug === 'index' ? '' : slug + '/'
          const html = await dist(path + 'index.html')
          const da = ['da', 'da/priser', 'insights', 'insights/kaffe'].includes(slug)
          const chinese = slug === 'café&茶'
          expect(html).toContain(`lang="${da ? 'da-DK' : chinese ? 'zh-Hant-TW' : 'en-US'}"`)
          expect(html).toContain('data-default="en-US"')
          expect(html).toContain(`property="og:locale" content="${da ? 'da_DK' : chinese ? 'zh_TW' : 'en_US'}"`)
          expect(html).toContain(
            `rel="canonical" href="https://cafe.test/${chinese ? 'caf%C3%A9&amp;%E8%8C%B6/' : path}"`,
          )
          expect(html).not.toContain('hreflang')
          expect(html).toContain(`<footer>${da ? 'Kontakt' : chinese ? 'zh-Hant-TW' : 'Contact'}</footer>`)
          expect(html.includes('href="/da/"')).toBe(da)
          expect(html.includes('>Priser</a>')).toBe(da)
          expect(html.includes('alt="Forside"')).toBe(da)
          expect(html.includes('>Prices</a>')).toBe(!da)
          expect(html.match(/rel="preload"[^>]+menu\.[a-f0-9]+\.woff2/g)).toHaveLength(1)
          expect(html.includes('data-snz-component="DanishNav"')).toBe(da && !runtime)
          expect(html.includes('/assets/js/router.')).toBe(!runtime)
          if (runtime) expect(html).not.toContain('<script src=')
        }
        const nested = await dist('da/priser/index.html')
        expect(nested).toContain('href="/da/priser/" aria-current="page"')
        expect(nested.match(/aria-current/g)).toHaveLength(1)
        expect(await dist('index.html')).toContain('href="/" aria-current="page"')
        expect(nested).toContain('width="60"')
        const css = nested.match(/href="\/(assets\/css\/components\.[a-f0-9]+\.css)"/)?.[1]
        if (!css) throw new Error('Missing component CSS')
        expect(await dist(css)).toContain('nav')
        if (!runtime) {
          const app = nested.match(/src="\/(assets\/js\/app\.[a-f0-9]+\.js)"/)?.[1]
          if (!app) throw new Error('Missing app')
          expect((await dist(app)).match(/DanishNav/g)).toHaveLength(1)
        }
        expect(await dist('404.html')).toBe(await dist('404/index.html'))
        await expect(dist('insights/draft/index.html')).rejects.toThrow()
        await write({ 'dist/da/priser/index.html': nested.replace('da_DK', 'en_US') })
        expect(auditDiscovery(join(dir, 'dist'), slugs, settings)).toContainEqual(
          expect.objectContaining({ route: '/da/priser/', message: 'Missing or inconsistent og:locale' }),
        )
      },
    )
  })
}

test('legacy locale and hardcoded shell stay untouched, opting in without a default uses en', async () => {
  await withSite(
    {
      ...pages,
      'src/site.json': config(undefined, { locale: 'legacy_locale' }),
      'src/shell.html': '<html lang="fr"><head></head><body><nav><a href="/">Home</a></nav><main></main></body></html>',
    },
    async ({ build, dist, write }) => {
      await build()
      const html = await dist('index.html')
      expect(html).toContain('lang="fr"')
      expect(html).toContain('property="og:locale" content="legacy_locale"')
      expect(html).not.toContain('aria-current')
      await write({
        'src/site.json': config([], { locale: undefined }),
        'src/shell.html': shell.replace(' data-default="{{site.locale}}"', ''),
      })
      await build()
      expect(await dist('index.html')).toContain('lang="en"')
    },
  )
})

test('dev publishes complete shell edits and rolls back invalid assignments through redirect changes', async () => {
  const configFile = 'src/site.json'
  const source = 'src/pages/da/extra.html'
  const extra = { path: '/da/extra/', locale: 'da-DK' }
  const pair = (translation: typeof price) => [
    { path: '/prices/', locale: 'en-US', group: 'prices' },
    { ...translation, group: 'prices' },
  ]
  await withSite(
    { ...pages, ...moves, [source]: '<h1>Extra</h1>', [configFile]: config([danish, ...pair(price)]) },
    async ({ dir, write, dist }) => {
      const dev = await startServer(dir, repo, 'dev')
      try {
        const events = await fetch(dev.url + '/__snz/events', { signal: AbortSignal.timeout(20000) })
        if (!events.body) throw new Error('Missing dev event stream')
        const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
        const next = async () => (await reader.read()).value
        expect(await next()).toContain('hello')
        // A truncate followed by a write can queue two reloads for a single fixture edit.
        async function replace(file: string, value: string) {
          await write({ '.edit': value })
          await rename(join(dir, '.edit'), join(dir, file))
        }
        async function save(file: string, value: string, path: string) {
          await withSite(moves, async (clean) => {
            await cp(join(dir, 'src'), join(clean.dir, 'src'), { recursive: true })
            await clean.write({ [file]: value })
            await clean.build()
            const page = path.slice(1) + 'index.html'
            const expected = await clean.dist(page)
            expect(expected).not.toBe(await dist(page))
            await replace(file, value)
            expect(await next()).toContain('reload')
            compare(join(dir, 'dist'), join(clean.dir, 'dist'))
            const response = await fetch(dev.url + path)
            expect(response.status).toBe(200)
            // Dev inserts its reload client immediately before </body>.
            expect(await response.text()).toContain(expected.split('</body>')[0])
          })
        }
        const english = 'prices/index.html'
        expect(await dist(english)).toContain('hreflang="da-DK" href="https://cafe.test/da/priser/"')
        await save(configFile, config([danish, ...pair(extra)]), price.path)
        const reassigned = await dist(english)
        expect(reassigned).toContain('hreflang="da-DK" href="https://cafe.test/da/extra/"')
        expect(await dist('da/priser/index.html')).toContain('lang="en-US"')
        expect(await dist('da/extra/index.html')).toContain('lang="da-DK"')
        await save('src/shell.html', shell.replace('Kontakt', 'Skriv'), extra.path)
        expect(await dist('da/extra/index.html')).toContain('Skriv')
        await save(source, '<h1>Updated</h1>', extra.path)
        expect(await dist('da/extra/index.html')).toContain('Updated')
        await save('src/styles.css', 'body{margin:1px}', extra.path)
        const before = await dist('da/extra/index.html')
        await rm(join(dir, source))
        expect(await next()).toContain('build-error')
        expect((await fetch(dev.url + '/da/priser/')).status).toBe(500)
        expect(await dist('da/extra/index.html')).toBe(before)
        expect(await dist(english)).toContain('hreflang="da-DK" href="https://cafe.test/da/extra/"')
        const redirects = { redirects: 'vercel.json' }
        await save(configFile, config(pair(price), redirects), price.path)
        expect(await dist(english)).toContain('hreflang="da-DK" href="https://cafe.test/da/priser/"')
        expect(await dist('da/priser/index.html')).toContain('Skriv')
        const move = await fetch(dev.url + '/old/', { redirect: 'manual' })
        expect(move.status).toBe(308)
        expect(move.headers.get('location')).toBe('/da/priser/')
        await replace(configFile, config([{ ...price, path: '/old/' }], redirects))
        expect(await next()).toContain('build-error')
        expect((await fetch(dev.url + '/old/', { redirect: 'manual' })).status).toBe(500)
        await save(configFile, config([], redirects), price.path)
        expect(await dist('da/priser/index.html')).toContain('lang="en-US"')
        await reader.cancel()
      } finally {
        await dev.stop()
      }
    },
  )
}, 30000)

for (const runtime of [undefined, 'none']) {
  const mode = runtime ?? 'default'
  test(`localized navigation resolves against the first active base and compares to the page (${mode})`, async () => {
    const example = '<base href="/wrong/">'
    const ignored = `<base target="_self"><template>${example}</template><!--${example}--><script type="application/json">${JSON.stringify(example)}</script>`
    const menu = '<nav><a href="./" aria-current="step">Forside</a><a href="priser/">Priser</a></nav>'
    const home = menu.replace('step', 'page')
    const current = '<nav><a href="./">Forside</a><a href="priser/" aria-current="page">Priser</a></nav>'
    await withSite(
      { ...pages, 'src/site.json': config([danish, price], { runtime }), 'src/components/DanishNav.html': menu },
      async ({ write, build, dist }) => {
        for (const [href, expected] of [
          ['/da/', current],
          ['&#46;&#46;/', current],
          ['', home],
          ['data:text/html,test', home],
          ['http://[', menu],
          ['https://other.test/da/', menu],
        ]) {
          await write({
            'src/shell.html': shell.replace('</head>', `${ignored}<base href="${href}"><base href="/da/"></head>`),
          })
          await build()
          expect(await dist('da/priser/index.html')).toContain(expected)
        }
        await write({
          'src/shell.html': shell,
          'src/pages/da/priser.html': '<head><base href="/da/"></head><h1>Priser</h1>',
          'src/components/DanishNav.html': current,
        })
        await build()
        expect(await dist('da/priser/index.html')).toContain(current)
      },
    )
  })

  for (const localized of [false, true]) {
    test(`/__shell__/ owns only its route components and schema (${mode}, ${localized ? 'localized' : 'legacy'})`, async () => {
      const menu = '<Menu name="Home" />'
      const navigation = localized ? `{#if isLocale.da-DK}<Danish name="Butikker" />{:else}${menu}{/if}` : menu
      const schema = '<!--\n @attr name! Label.\n @schema SiteNavigationElement name=name\n-->\n<nav>{{name}}</nav>'
      await withSite(
        {
          'src/site.json': config(localized ? [danish] : undefined, { runtime }),
          'src/shell.html': `<html lang="{{locale}}"><head></head><body>${navigation}<main></main></body></html>`,
          'src/components/Menu.html': schema,
          'src/components/Danish.html': schema,
          'src/components/Offer.html': '<!--\n @attr name! Label.\n @schema Service name=name\n-->\n<p>{{name}}</p>',
          'src/pages/da.html': '<h1>Dansk</h1>',
          'src/pages/control.html': '<Offer name="Repair" />',
          'src/pages/__shell__.html': '<Offer name="Design" />',
        },
        async ({ build, dist }) => {
          await build()
          expect(await dist('da/index.html')).toContain(localized ? '<nav>Butikker</nav>' : '<nav>Home</nav>')
          const manifest = JSON.parse(await dist('site.manifest.json'))
          for (const [slug, name] of [
            ['control', 'Repair'],
            ['__shell__', 'Design'],
          ]) {
            const html = await dist(`${slug}/index.html`)
            expect(html).toContain('<nav>Home</nav>')
            const head = html.split('</head>')[0]
            expect(head).toContain(name)
            expect(head).not.toContain('Butikker')
            expect(head).not.toContain('SiteNavigationElement')
            const schemas = ['WebPage', 'Service']
            const route = JSON.parse(await dist(`routes/${slug}.json`))
            expect(route.schemas).toEqual(schemas)
            expect(route.extraJsonLd).toEqual([{ '@type': 'Service', name }])
            expect(manifest.routes).toContainEqual(expect.objectContaining({ slug, schemas }))
          }
          expect(manifest.components).toEqual([expect.objectContaining({ name: 'Offer', uses: 2 })])
        },
      )
    })
  }

  test(`root language follows the public path with empty and explicit SEO paths (${mode})`, async () => {
    await withSite(
      { ...pages, 'src/site.json': config([{ ...danish, path: '/' }], { runtime }) },
      async ({ write, build, dist }) => {
        for (const path of ['/', '']) {
          await write({ 'src/pages/index.html': `<head><SEO path="${path}" /></head><h1>Hej</h1>` })
          await build()
          const home = await dist('index.html')
          expect(home).toContain('lang="da-DK"')
          expect(home).toContain('property="og:locale" content="da_DK"')
          expect(home).toContain('rel="canonical" href="https://cafe.test/"')
          expect(home).toContain('>Forside</a>')
        }
      },
    )
  })

  for (const variant of ['head', 'main']) {
    test(`audit isolates the ${variant} of a single Danish page and detects route corruption (${mode})`, async () => {
      const old = '<title>Old</title><script type="application/ld+json">{}</script>'
      const tail = '<template><a href="/">{{locale}}</a><div itemtype="https://schema.org/Question"></div></template>'
      const preload = '<main hidden>\n<a href="/">Preload</a>\n  </main>'
      const slot = '{#if isLocale.da-DK}' + preload + '{/if}<main></main>{#if isLocale.en-US}' + preload + '{/if}'
      const head = variant === 'head' ? old + '\n' + tail : ''
      const body = variant === 'main' ? slot : '<main></main>'
      const extra = '<template><a href="/da/">Dansk</a><div itemtype="https://schema.org/Thing"></div></template>'
      await withSite(
        {
          'src/site.json': config([danish], { runtime }),
          'src/shell.html': `<html lang="{{locale}}"><head>${head}</head><body>${body}</body></html>`,
          'src/pages/da.html': `<head>${extra}</head><p>Artikel</p>`,
        },
        async ({ build, dist, write, dir }) => {
          await build()
          const settings = await loadSiteConfig(join(dir, 'src/site.json'))
          const audit = () => auditDiscovery(join(dir, 'dist'), ['404', 'da', 'index'], settings)
          expect(audit()).toEqual([])
          const html = await dist('da/index.html')
          for (const changed of [
            html.replace('href="/da/"', 'href="/"'),
            html.replace('schema.org/Thing', 'schema.org/Question'),
          ]) {
            await write({ 'dist/da/index.html': changed })
            expect(audit().map(({ file }) => file)).toEqual(['dist/routes/da.json', 'dist/site.manifest.json'])
          }
          await write({ 'dist/da/index.html': html.replace('Artikel', 'Ændret') })
          expect(audit().map(({ file }) => file)).toEqual([
            'dist/da/index.md',
            'dist/routes/da.md',
            'dist/llms-full.txt',
          ])
        },
      )
    })
  }

  test(`og:locale follows the rejected tag through shell composition (${mode})`, async () => {
    const file = 'src/shell.html'
    const slash = '<meta/property="og:locale" content="en_US">'
    const conditional = '<meta{#if isLocale.da-DK} property="og:locale"{:else} name="author"{/if} content="en_US">'
    const meta = '<meta property="og:locale" content="en_US">'
    const field = '<meta property="og:<Field />" content="en_US">'
    const example = (tag: string) => `<Example>${tag}</Example>`
    await withSite(
      {
        ...pages,
        'src/site.json': config([danish], { runtime }),
        'src/components/Example.html': '<template>{{slot}}</template>',
        'src/components/Generated.html': meta,
        'src/components/Field.html': 'locale',
      },
      async ({ build, write }) => {
        for (const [before, active] of [
          [example(meta), meta],
          [example(meta), slash],
          [example(conditional), conditional],
          [`<template>${field}</template>`, field],
          [`<template>${field}</template><!-- &#65; -->`, field],
          [example(meta.replace('en_US', 'da_DK')), meta],
          ['<meta name="generator" property="og:locale" content="Other">', meta],
        ]) {
          const source = (tag: string) =>
            shell.replace(
              '<meta charset="UTF-8">',
              `${before}\n{#if isLocale.fr}\nunused{:else if isLocale.da-DK}\n${tag}\n{/if}`,
            )
          await write({ [file]: source('') })
          await build()
          for (const tag of [active, `<noscript>${active}</noscript>`, '<Generated />']) {
            await write({ [file]: source(tag) })
            await expect(build()).rejects.toMatchObject({
              file,
              line: tag === '<Generated />' ? 6 : 7,
              message: expect.stringContaining('og:locale'),
              hint: expect.stringMatching(/remove/i),
            })
          }
        }
      },
    )
  })

  for (const file of ['src/shell.html', 'src/pages/da.html']) {
    test(`rejects an active authored og:locale in ${file} only on localized sites (${mode})`, async () => {
      const meta = '<meta content="en_US" property="og&#58;locale">'
      const inert = `<!-- ${meta} --><template>${meta}<noscript>${meta}</noscript></template><script type="application/json">${JSON.stringify(meta)}</script>`
      const route = '<head>\n<SEO title="Dansk" />\n</head><h1>Hej</h1>'
      const source = (tag: string) =>
        file === 'src/shell.html'
          ? shell.replace(
              '<meta charset="UTF-8">',
              `${inert}\n{#if isLocale.fr}${meta}{:else if isLocale.da-DK}\n${tag}{/if}`,
            )
          : route.replace('</head>', tag + '</head>')
      await withSite(
        { ...pages, 'src/site.json': config([danish], { runtime }), [file]: source(inert) },
        async ({ build, write }) => {
          for (const tag of [meta, `<noscript>${meta}</noscript>`]) {
            await write({ [file]: source(tag) })
            await expect(build()).rejects.toMatchObject({
              file,
              message: expect.stringContaining('og:locale'),
              hint: expect.stringMatching(/remove/i),
              line: file === 'src/shell.html' ? 6 : 3,
            })
          }
          await write({ [file]: source(inert) })
          await build()
          await write({
            'src/site.json': config(undefined, { runtime }),
            'src/shell.html': `<html lang="en"><head>${meta}</head><body><main></main></body></html>`,
            'src/pages/da.html': route.replace('</head>', meta + '</head>'),
          })
          await build()
        },
      )
    })
  }
}
