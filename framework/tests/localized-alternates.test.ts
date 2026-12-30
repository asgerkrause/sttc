import { expect, test } from 'bun:test'
import { rm } from 'fs/promises'
import { join } from 'path'
import { createBuildContext } from '../build/build-context'
import { runChecks } from '../build/check'
import { auditPublication } from '../build/discovery-audit'
import { buildForDiscovery, buildWithDependencies } from '../build/index'
import { loadSiteConfig } from '../build/site-config'
import { withSite } from './site'

const url = 'https://cafe.test'
const site = { name: 'Cafe', url, description: 'Our menu.', scroll: 'native' }
const rows = [
  { path: '/', locale: 'en', group: 'home' },
  { path: '/da/', locale: 'da-dk', group: 'home' },
  { path: '/café&茶/', locale: 'zh-hant', group: 'home' },
  { path: '/prices/', locale: 'en', group: 'prices' },
  { path: '/da/priser/', locale: 'da-DK', group: 'prices' },
  { path: '/insights/', locale: 'en', group: 'news' },
  { path: '/da/nyt/', locale: 'da-DK', group: 'news' },
  { path: '/insights/kaffe/', locale: 'da-DK' },
]
const config = (localization: unknown) => JSON.stringify({ ...site, localization }, null, 2)
const feed = '<link rel="alternate" type="application/rss+xml" href="/feed.xml">'
const files = {
  'src/site.json': config(rows),
  'src/shell.html': `<html lang="{{locale}}"><head>${feed}</head><body><main></main></body></html>`,
  'src/pages/da.html': '<head><meta name="author" content="Cafe"></head><h1>Forside</h1>',
  'src/pages/café&茶.html': '<h1>茶</h1>',
  'src/pages/prices.html': '<h1>Prices</h1>',
  'src/pages/da/priser.html': '<h1>Priser</h1>',
  'src/pages/da/nyt.html': '<h1>Nyt</h1>',
  'src/pages/private.html': '<head><SEO unlisted /></head><h1>Private</h1>',
  'src/components/Section.html': '<section>{{slot}}</section>',
  'src/templates/post.html': '<h1>{{title}}</h1>{{body}}',
  'content/posts/kaffe.md': '---\ntitle: Kaffe\ndescription: Smag.\ndate: 2026-01-01\n---\nSmag.',
  'content/posts/draft.md': '---\ntitle: Draft\ndescription: Preview.\ndraft: true\ndate: 2026-01-02\n---\nLater.',
}

test('group membership errors identify the source row before publication', async () => {
  await withSite(files, async ({ write, build }) => {
    async function rejects(member: unknown, error: string, line: number) {
      await write({ 'src/site.json': config([rows[0], member]) })
      await expect(build(['--allow-broken-links'])).rejects.toMatchObject({
        file: 'src/site.json',
        line,
        message: expect.stringContaining(error),
        hint: expect.any(String),
      })
    }
    await rejects({ ...rows[1], locale: 'EN' }, 'Duplicate locale en', 14)
    await rejects({ ...rows[1], group: ' ' }, 'Invalid translation group', 15)
    for (const path of ['/404/', '/private/', '/insights/draft/', '/missing/'])
      await rejects({ ...rows[1], path }, path, 13)
  })
})

const home = ['da-DK /da/', 'en /', 'zh-Hant /caf%C3%A9&amp;%E8%8C%B6/']
const prices = ['da-DK /da/priser/', 'en /prices/']
const news = ['da-DK /da/nyt/', 'en /insights/']
const logger = { log() {}, warn() {} }

test('every member publishes exactly its group including self in both outputs, outside body links', async () => {
  await withSite(files, async ({ dir, dist }) => {
    expect(await buildForDiscovery({ rootDir: dir, logger }, auditPublication)).toEqual([])
    const xml = await dist('sitemap.xml')
    expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"')
    const groups = [home, prices, news, ['da-DK /insights/kaffe/']]
    for (const group of groups) {
      for (const member of group) {
        const [locale, path] = member.split(' ')
        const html = await dist(decodeURIComponent(path.slice(1).replace('&amp;', '&')) + 'index.html')
        expect(html).toContain(`lang="${locale}"`)
        expect(html).toContain(`rel="canonical" href="${url}${path}"`)
        expect(html).toContain(feed)
        expect(html).toContain('rel="alternate" type="text/markdown"')
        const entry = xml.split(`<loc>${url}${path}</loc>`)[1]?.split('</url>')[0]
        if (entry === undefined) throw new Error('Missing sitemap entry for ' + path)
        for (const [source, tag] of [
          [html.split('</head>')[0], 'link'],
          [entry, 'xhtml:link'],
        ]) {
          const links = [
            ...source.matchAll(/<([\w:]+) rel="alternate" hreflang="([^"]*)" href="https:\/\/cafe\.test([^"]*)"/g),
          ]
          expect(links.map(([, name, language, href]) => name + ' ' + language + ' ' + href)).toEqual(
            group.length === 1 ? [] : group.map((target) => tag + ' ' + target),
          )
        }
      }
    }
    for (const file of ['404.html', '404/index.html', 'private/index.html'])
      expect(await dist(file)).not.toContain('hreflang')
    const { dependencies } = await buildWithDependencies({ rootDir: dir, logger })
    expect(dependencies.lookup('src/pages/café&茶.html').linkedFrom).toEqual(['/', '/da/'])
    expect(dependencies.lookup('src/pages/da/nyt.html').linkedFrom).toEqual(['/insights/'])
    const record: unknown = JSON.parse(await dist('routes/index.json'))
    expect(record).toMatchObject({ internalLinks: [] })
    expect(await dist('index.md')).not.toContain('cafe.test')
  })
})

async function check(dir: string, problem?: string) {
  for (const allowBrokenLinks of [false, true]) {
    const { errors } = await runChecks({ context: createBuildContext({ rootDir: dir }), allowBrokenLinks })
    if (problem) expect(errors.join('\n')).toContain(problem)
    else expect(errors).toEqual([])
    const command = [process.execPath, join(import.meta.dir, '../cli/sttc.ts'), 'check', '--skip-build', '--json']
    if (allowBrokenLinks) command.push('--allow-broken-links')
    const child = Bun.spawn(command, { cwd: dir, stdout: 'pipe' })
    const output = await new Response(child.stdout).text()
    const result: unknown = JSON.parse(output)
    expect(await child.exited).toBe(problem ? 1 : 0)
    expect(result).toMatchObject({ version: 1, command: 'check', outcome: problem ? 'failure' : 'success' })
    if (problem) expect(output).toContain(problem)
  }
}

test('skip-build compares active HTML and sitemap links to source even when all copies agree', async () => {
  await withSite(files, async ({ dir, build, write, dist }) => {
    const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
    const html = await dist('da/index.html')
    const xml = await dist('sitemap.xml')
    const link = '<link rel="alternate" hreflang="en" href="https://cafe.test/" data-snz-hreflang data-snz-head>'
    const alternate = '<xhtml:link rel="alternate" hreflang="en" href="https://cafe.test/" />'
    const example = link.replace(url, '/missing')
    const inert = `<!--${link}--><template>${link}${example}</template><script type="application/json">${JSON.stringify(link)}</script>`
    const equivalent = '<link href="https://cafe.test/" hreflang="&#101;n" rel="other&#9;ALTernAte">'
    expect(html).toContain(link)
    expect(xml).toContain(alternate)
    await write({ 'dist/da/index.html': html.replace(link, inert + equivalent) })
    await check(dir)
    for (const changed of [
      inert,
      link + equivalent,
      link.replace('="en"', '="fr"'),
      link.replace('cafe.test', 'foreign.test'),
      link.replace('test/', 'test/prices/'),
    ]) {
      await write({ 'dist/da/index.html': html.replace(link, changed) })
      await check(dir, '/da/ hreflang')
    }
    await write({ 'dist/da/index.html': html.replace('</head>', '<meta name="ROBOTS" content="NOINDEX"></head>') })
    await check(dir, 'Cannot localize /da/')
    await write({ 'dist/da/index.html': html })
    for (const changed of [
      xml.replace(alternate, ''),
      xml.replace(alternate, alternate + alternate),
      xml.replace(alternate, alternate.replace('="en"', '="fr"')),
      xml.replace(alternate, '<!--' + alternate + '-->'),
      xml.replace('http://www.w3.org/1999/xhtml', 'https://foreign.test/'),
      xml.replace('<url>', '<url xmlns:xhtml="https://foreign.test/">'),
      xml.replaceAll('&amp;', '&'),
    ]) {
      await write({ 'dist/sitemap.xml': changed })
      await check(dir, 'sitemap.xml hreflang')
    }
    await write({ 'dist/sitemap.xml': xml })
    const copy = await dist('404.html')
    for (const replacement of [equivalent + '</head>', '</head>' + equivalent]) {
      await write({ 'dist/404.html': copy.replace('</head>', replacement) })
      await check(dir, '/404/ hreflang')
      expect(auditPublication(publication).map(({ file }) => file)).toContain('dist/404.html')
    }
    await write({ 'dist/404.html': copy })
    for (const path of ['private/', '404/', 'insights/kaffe/']) {
      const file = path + 'index.html'
      const original = await dist(file)
      await write({ ['dist/' + file]: original.replace('</head>', equivalent + '</head>') })
      await check(dir, '/' + path + ' hreflang')
      await write({ ['dist/' + file]: original })
    }
    for (const page of ['index.html', 'da/index.html', 'café&茶/index.html']) {
      await write({ ['dist/' + page]: (await dist(page)).replace(link, '') })
    }
    await write({ 'dist/sitemap.xml': xml.replaceAll(alternate, '') })
    await check(dir, '/da/ hreflang')
    const findings = auditPublication(publication)
    expect(findings.map(({ file }) => file)).toContain('dist/da/index.html')
    expect(findings.map(({ file }) => file)).toContain('dist/sitemap.xml')
    await build()
    await rm(join(dir, 'dist/da/index.html'))
    await check(dir, 'No public page owns /da/')
    await build()
    await rm(join(dir, 'src/pages/da.html'))
    await check(dir, 'No public page owns /da/')
  })
}, 30000)

const english = '<xhtml:link rel="alternate" hreflang="en" href="https://cafe.test/" />'
const alias = english.replace('xhtml:link', 'h:link xmlns:h="http://www.w3.org/1999/xhtml"')
for (const [name, replacement] of Object.entries({
  equivalent: alias,
  unicodeAlias: alias.replace('h:link xmlns:h', 'æ·x:link xmlns:æ·x'),
  middleDot: english.replace(' rel=', ' xmlns:·="urn:t" rel='),
  middleDotStart: english.replace(' rel=', ' xmlns:·x="urn:t" rel='),
  combiningStart: english.replace(' rel=', ' xmlns:\u0301x="urn:t" rel='),
  xmlLang: alias.replace(' rel=', ' xml:lang="en" rel='),
  defaultNamespace: english.replace('xhtml:link', 'link xmlns="http://www.w3.org/1999/xhtml"'),
  unboundAttribute: english.replace(' rel=', ' bad:href="https://foreign.test/" rel='),
  emptyNamespace: english.replace(' rel=', ' xmlns:z="" rel='),
  duplicateExpanded: english.replace(' rel=', ' xmlns:x="urn:t" xmlns:y="urn:t" x:lang="fr" y:lang="es" rel='),
  reserved: english.replace('xhtml:link', 'xml:link xmlns:xml="http://www.w3.org/1999/xhtml"'),
  rebound: alias.replace('xmlns:h', 'xmlns:xml="http://www.w3.org/1999/xhtml" xmlns:h'),
  duplicate: english + alias,
  foreign: english + alias.replace('cafe.test', 'foreign.test'),
  uppercase: english.replace('hreflang', 'HREFLANG'),
  nested: '<xhtml:div>' + english + '</xhtml:div>',
  cdata: '<![CDATA[' + english + ']]>',
  unclosed: english.replace('/>', '>'),
})) {
  test('sitemap XML namespace and structure: ' + name, async () => {
    await withSite(files, async ({ dir, write, dist }) => {
      const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
      const xml = await dist('sitemap.xml')
      expect(xml).toContain(english)
      await write({ 'dist/sitemap.xml': xml.replace(english, replacement) })
      const findings = auditPublication(publication)
      const valid = ['equivalent', 'unicodeAlias', 'xmlLang', 'defaultNamespace'].includes(name)
      await check(dir, valid ? undefined : 'sitemap.xml hreflang')
      if (valid) expect(findings).toEqual([])
      else expect(findings.map(({ file }) => file)).toContain('dist/sitemap.xml')
    })
  })
}

for (const [file, path, source] of [
  ['src/pages/da.html', '/da/', '<head><SEO unlisted /></head><h1>Forside</h1>'],
  [
    'src/pages/da.html',
    '/da/',
    '<script type="application/json" data-snz>{"hide":true}</script><head>{#if hide}<SEO unlisted />{/if}</head><h1>Forside</h1>',
  ],
  [
    'src/templates/posts-index.html',
    '/insights/',
    '<head>{#if posts}<SEO unlisted />{/if}</head><h1>News</h1>{{items}}',
  ],
  ['src/templates/tags.html', '/tags/coffee/', '<head>{#if tag}<SEO unlisted />{/if}</head><h1>Tag</h1>{{items}}'],
]) {
  const variant = source.startsWith('<script') ? ' with route data' : ''
  test('skip-build catches a newly unlisted translation in ' + file + variant, async () => {
    await withSite(
      {
        ...files,
        'src/site.json': config([...rows, { path: '/tags/coffee/', locale: 'fr', group: 'news' }]),
        'content/posts/kaffe.md': files['content/posts/kaffe.md'].replace('title:', 'tags: [Coffee]\ntitle:'),
      },
      async ({ dir, build, write }) => {
        await build()
        await write({ [file]: source })
        await check(dir, 'Cannot localize ' + path)
        await expect(build()).rejects.toMatchObject({ file: 'src/site.json', message: 'Cannot localize ' + path })
      },
    )
  })
}

test('published translations must resolve to their own directory index', async () => {
  await withSite(files, async ({ dir, write }) => {
    const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
    await write({ 'dist/da.html': '<h1>Shadow</h1>' })
    await check(dir, '/da/ hreflang')
    expect(auditPublication(publication)).toContainEqual(
      expect.objectContaining({ route: '/da/', message: expect.stringContaining('hreflang') }),
    )
  })
})

test('skip-build rejects a second authored owner of a translation', async () => {
  await withSite(files, async ({ dir, build, write }) => {
    await build()
    await write({ 'src/pages/da/index.html': '<h1>Another page</h1>' })
    await check(dir, 'Multiple owners for /da/')
    await expect(build()).rejects.toThrow('Duplicate route slug')
  })
})

const foreign = '<link rel="alternate" hreflang="da-DK" href="https://foreign.test/da/">'
const robots = '<meta name="robots" content="noindex">'
const fallback = '<noscript>Please enable JavaScript.</noscript>'
const iframe = '<noscript><iframe src="https://cafe.test/pixel"></iframe></noscript>'
const example = (value: string) => `<meta name="example" content='${value}'>`
const upperLink = foreign.replace('<link', '<LINK')
const escapedScript = '<script type="text/plain"><!--<script></script>' + foreign + '--></script>'
const pair = (inside: string) =>
  '<meta name="example" content="<CODE>">' + inside + '<meta name="end" content="</CODE>">'
const icon = '<template><svg><title/></svg></template>'
const titled = '<template><svg><title>ok</title></svg></template>'
for (const [name, markup, problem] of [
  ['SVG title', icon],
  ['SVG titles around link', icon + foreign + titled, '/da/ hreflang'],
  ['SVG titles around robots', icon + robots + titled, 'Cannot localize /da/'],
  ['nested SVG', '<template><svg><svg><title/></svg><title/></svg></template>' + robots, 'Cannot localize /da/'],
  ['MathML', '<template><math><title/></math></template>' + foreign, '/da/ hreflang'],
  ['paired examples', pair('')],
  ['paired examples around link', pair(foreign), '/da/ hreflang'],
  ['paired examples around robots', pair(robots), 'Cannot localize /da/'],
  ['paired examples around inert link', pair('<template>' + foreign + '</template>')],
  ['paired examples around template end', '<template>' + pair('</template>' + foreign), '/da/ hreflang'],
  ['paired examples with single quotes', example('<Card>') + robots + example('</Card>'), 'Cannot localize /da/'],
  ['revealed link', '<![if !IE]>' + foreign + '<![endif]>', '/da/ hreflang'],
  ['revealed robots', '<![if !IE]>' + robots + '<![endif]>', 'Cannot localize /da/'],
  ['hidden comment', '<!--[if IE]>' + robots + foreign + '<![endif]-->'],
  ['processing instruction', '<?example?>' + foreign, '/da/ hreflang'],
  ['bogus comment', '<!example ' + robots + foreign, '/da/ hreflang'],
  ['inert bogus comment', '<!example ' + foreign],
  ['ordinary text fallback', fallback],
  ['ordinary iframe fallback', iframe],
  ['style fallback', '<noscript><style>body{display:none}</style></noscript>'],
  ['text then alternate', fallback + foreign, '/da/ hreflang'],
  ['iframe then alternate', iframe + foreign, '/da/ hreflang'],
  ['image then alternate', '<noscript><img src="/tracking.gif"></noscript>' + foreign, '/da/ hreflang'],
  ['text then robots', fallback + robots, 'Cannot localize /da/'],
  ['iframe then robots', iframe + robots, 'Cannot localize /da/'],
  ['text then inert template', fallback + '<template>' + robots + foreign + '</template>'],
  ['quoted alternate', example(upperLink)],
  ['quoted missing path', example(upperLink.replace('https://foreign.test/da/', '/missing/'))],
  ['quoted robots', example(robots.replace('<meta', '<META'))],
  ['quoted end inside template', '<template>' + example('</TEMPLATE>') + foreign + '</template>'],
  ['quoted end before a live link', '<template>' + example('</TEMPLATE>') + '</template>' + foreign, '/da/ hreflang'],
  ['quoted opener inside template', '<template>' + example('<TEMPLATE>') + '</template>' + foreign, '/da/ hreflang'],
  ['nested HTML templates', '<template><template />' + foreign + '</template>' + foreign + '</template>'],
]) {
  test('route head metadata in both scripting modes: ' + name, async () => {
    await withSite(files, async ({ dir, dist, write, build }) => {
      const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
      const html = await dist('da/index.html')
      await write({ 'dist/da/index.html': html.replace('</head>', markup + '</head>') })
      await check(dir, problem)
      const findings = auditPublication(publication)
      if (problem) expect(findings.map(({ route }) => route)).toContain('/da/')
      else expect(findings).toEqual([])
      await write({ 'src/pages/da.html': '<head>' + markup + '</head><h1>Forside</h1>' })
      if (problem) await expect(build()).rejects.toThrow(problem)
      else expect(await buildForDiscovery({ rootDir: dir, logger }, auditPublication)).toEqual([])
    })
  })
}

for (const [name, markup] of [
  ['SVG title', '<svg><title/></svg>'],
  ['SVG style', '<svg><style/></svg>'],
  ['SVG script', '<svg><script/></svg>'],
  ['nested SVG', '<svg><foreignObject><svg><title/></svg></foreignObject><title/></svg>'],
  ['MathML', '<math><mrow><title/></mrow></math>'],
]) {
  test('body links after foreign content: ' + name, async () => {
    const source = '<h1>Forside</h1>' + markup + '<a href="/">Home</a>'
    await withSite({ ...files, 'src/pages/da.html': source }, async ({ dir, dist, write, build }) => {
      expect(await buildForDiscovery({ rootDir: dir, logger }, auditPublication)).toEqual([])
      await check(dir)
      const broken = (html: string) => html.replace('<a href="/">', '<a href="/missing/">')
      await write({ 'dist/da/index.html': broken(await dist('da/index.html')) })
      const context = createBuildContext({ rootDir: dir })
      expect((await runChecks({ context })).errors.join('\n')).toContain('broken route /missing/')
      expect((await runChecks({ context, allowBrokenLinks: true })).errors).toEqual([])
      await write({ 'src/pages/da.html': broken(source) })
      await expect(build()).rejects.toThrow('broken route /missing/')
      await build(['--allow-broken-links'])
    })
  })
}

test('foreign content keeps asset checks in paired SVG styles and scripts', async () => {
  await withSite(files, async ({ dir, dist, write, build }) => {
    await build()
    const html = await dist('da/index.html')
    for (const tag of [
      '<style>circle { fill: url(/assets/files/missing.svg) }</style>',
      '<style><![CDATA[/*</style>*/circle { fill: url(/assets/files/missing.svg) }]]></style>',
      '<script>const text = "/assets/files/missing.svg"</script>',
    ]) {
      await write({ 'dist/da/index.html': html.replace('</main>', '<svg>' + tag + '</svg></main>') })
      await check(dir, 'missing public asset /assets/files/missing.svg')
    }
  })
})

for (const [mode, assignments] of Object.entries({ grouped: rows, ungrouped: [{ path: '/da/', locale: 'da' }] })) {
  const localized = { ...files, 'src/site.json': config(assignments) }
  for (const [name, markup, problem] of [
    ['comment only', '<!-- {{missing}} <slot> -->'],
    ['declaration beside comment', '<!-- icon --><!example {{missing}}>', 'unresolved template placeholder'],
    ['CDATA', '<svg><text><![CDATA[{{missing}}]]></text></svg>', 'unresolved template placeholder'],
    [
      'comment and CDATA',
      '<!-- icon --><svg><text><![CDATA[{{missing}}]]></text></svg>',
      'unresolved template placeholder',
    ],
    [
      'MathML CDATA',
      '<math><mtext><![CDATA[{{missing}}]]></mtext></math><!-- math -->',
      'unresolved template placeholder',
    ],
    ['comment and slot', '<!-- icon --><svg><text><![CDATA[<slot>]]></text></svg>', 'stray <slot> tag'],
  ]) {
    test(mode + ' placeholder validation: ' + name, async () => {
      await withSite(localized, async ({ dir, build, write, dist }) => {
        await build()
        const html = await dist('da/index.html')
        await write({ 'dist/da/index.html': html.replace('</main>', markup + '</main>') })
        await check(dir, problem)
        await write({ 'src/pages/da.html': '<h1>Forside</h1>' + markup })
        if (problem) await expect(build(['--allow-broken-links'])).rejects.toThrow(problem)
        else await build()
      })
    })
  }

  const stylesheet = '<link rel="stylesheet" hreflang="da" href="/missing.css">'
  const alternate = '<link rel="alternate stylesheet" hreflang="da" title="Print" href="/missing.css">'
  const translation = '<link rel="alternate" hreflang="da" href="/missing/">'
  const valid = (link: string) => link.replace('/missing.css', '/assets/files/fallback.css')
  for (const { name, markup, broken, head } of [
    { name: 'stylesheet', markup: stylesheet, broken: true },
    { name: 'without language', markup: stylesheet.replace(' hreflang="da"', ''), broken: true },
    { name: 'alternate stylesheet', markup: alternate, broken: true },
    { name: 'valid stylesheet', markup: valid(stylesheet) },
    { name: 'alternate stylesheet in head', markup: alternate, broken: true, head: true },
    { name: 'valid alternate stylesheet in head', markup: valid(alternate), head: true },
    { name: 'inert translation', markup: '<template>' + translation + '</template>' },
    { name: 'nested template', markup: '<template><template>' + stylesheet + '</template></template>' },
    { name: 'after template', markup: '<template>' + translation + '</template>' + stylesheet, broken: true },
  ]) {
    test(mode + ' fallback resources: ' + name, async () => {
      await withSite(
        { ...localized, 'src/files/fallback.css': 'main { color: black }' },
        async ({ dir, build, write, dist }) => {
          const fallback = '<noscript>' + markup + '</noscript>'
          await build()
          const html = await dist('da/index.html')
          const end = head ? '</head>' : '</main>'
          await write({ 'dist/da/index.html': html.replace(end, fallback + end) })
          const context = createBuildContext({ rootDir: dir })
          const { errors } = await runChecks({ context })
          if (broken) expect(errors.join('\n')).toContain('broken route /missing.css')
          else expect(errors).toEqual([])
          expect((await runChecks({ context, allowBrokenLinks: true })).errors).toEqual([])
          const body = '<h1>Forside</h1>'
          await write({ 'src/pages/da.html': head ? '<head>' + fallback + '</head>' + body : body + fallback })
          if (broken) await expect(build()).rejects.toThrow('broken route /missing.css')
          else expect(await buildForDiscovery({ rootDir: dir, logger }, auditPublication)).toEqual([])
          await build(['--allow-broken-links'])
        },
      )
    })
  }
}

test('ungrouped localization keeps quoted examples but rejects conditional noindex', async () => {
  await withSite(
    {
      ...files,
      'src/site.json': config([{ path: '/da/', locale: 'da' }]),
      'src/pages/da.html': '<head>' + example(upperLink) + '</head><h1>Forside</h1>',
    },
    async ({ dir, dist, write, build }) => {
      expect(await buildForDiscovery({ rootDir: dir, logger }, auditPublication)).toEqual([])
      expect(await dist('da/index.html')).toContain(upperLink)
      await check(dir)
      await write({ 'src/pages/da.html': '<head>' + fallback + robots + '</head><h1>Forside</h1>' })
      await expect(build()).rejects.toThrow('Cannot localize /da/')
    },
  )
})

test('an unlisted page must stay unlisted with scripting enabled', async () => {
  await withSite(files, async ({ dir, dist, write }) => {
    const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
    const html = await dist('private/index.html')
    const changed = html.replace(/<meta name="robots"[^>]+>/, '<noscript>$&</noscript>')
    expect(changed).not.toBe(html)
    await write({ 'dist/private/index.html': changed })
    await check(dir, '/private/')
    expect(auditPublication(publication).map(({ route }) => route)).toContain('/private/')
  })
})

for (const value of ['<LINK rel="canonical" href="/missing/">', '<TITLE>Fake</TITLE>', '</HEAD>']) {
  test('quoted markup cannot change the published head: ' + value, async () => {
    await withSite(files, async ({ dir, dist, write }) => {
      const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
      const html = await dist('da/index.html')
      await write({ 'dist/da/index.html': html.replace('<head>', '<head>' + example(value)) })
      await check(dir)
      expect(auditPublication(publication)).toEqual([])
    })
  })
}

for (const [name, anchor, markup, problem] of [
  ['SVG script and style', '<head>', '<head><template><svg><script/><style/></svg></template>'],
  ['MathML title', '<head>', '<head><template><math><title/></math></template>'],
  ['foreign CDATA', '<head>', '<head><template><svg><![CDATA[<g></template>' + foreign + ']]></svg></template>'],
  [
    'SVG integration point',
    '<head>',
    '<head><template><svg><foreignObject data-path=x/><style/></template>' +
      foreign +
      '</style></foreignObject></svg></template>',
  ],
  [
    'MathML integration point',
    '<head>',
    '<head><template><math><mtext><title/></template>' + foreign + '</title></mtext></math></template>',
  ],
  [
    'MathML annotation integration point',
    '<head>',
    '<head><template><math><annotation-xml encoding="text/html"><script type="text/plain"/></template>' +
      foreign +
      '</script></annotation-xml></math></template>',
  ],
  ['double escaped script', '<head>', '<head>' + escapedScript],
  ['after escaped script', '</head>', escapedScript + robots + '</head>', 'Cannot localize /da/'],
  ['quoted end tag value', '</head>', '<style></style title=">">' + foreign + '</head>', '/da/ hreflang'],
  ['noscript', '<head>', '<head><noscript>' + foreign + '</noscript>', '/da/ hreflang'],
  [
    'noindex',
    '<head>',
    '<head><template><body></body></template><noscript>' + robots + '</noscript>',
    'Cannot localize /da/',
  ],
  ['div', '<head>', '<head><div></div>', '/da/ hreflang'],
  ['image', '<head>', '<head><img src="/tracking.gif">', '/da/ hreflang'],
  ['nonbreaking separator', '<head>', '<head><meta\u00a0charset="UTF-8">', '/da/ hreflang'],
  ['ASCII separators', '<head>', '<head><meta\tcharset="UTF-8"><meta\fname="author" content="A\u00a0B">'],
  ['slash script', '<head>', '<head><script src="https://cafe.test/tools.js" />', '/da/ hreflang'],
  ['slash style', '<head>', '<head><style />', '/da/ hreflang'],
  ['text', '<head>', '<head>Not metadata', '/da/ hreflang'],
  ['template', '<head>', '<head><template><div><noscript>' + robots + foreign + '</noscript></div></TEMPLATE>'],
  ['before head', '<head>', foreign + '<head>', '/da/ hreflang'],
  ['early text', '<head>', 'Hello<head>', '/da/ hreflang'],
  ['early end', '<head>', '<head></html>', '/da/ hreflang'],
  ['after head', '</head>', '</head>' + foreign, '/da/ hreflang'],
  ['after head robots', '</head>', '</head>' + robots, 'Cannot localize /da/'],
  ['after head template', '</head>', '</head><template>' + robots + foreign + '</template>'],
  ['template in noscript', '<head>', '<head><noscript><template>' + robots + foreign + '</template></noscript>'],
  ['after body text', '</head>', '</head>Body text' + robots + foreign],
  ['in body', '<body>', '<body>' + robots + foreign],
]) {
  test('translation links stay in the document head with and without scripts: ' + name, async () => {
    await withSite(files, async ({ dir, dist, write, build }) => {
      const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
      const inject = (html: string) => html.replace(anchor, markup)
      const html = await dist('da/index.html')
      expect(inject(html)).not.toBe(html)
      await write({ 'dist/da/index.html': inject(html) })
      await check(dir, problem)
      const findings = auditPublication(publication)
      if (problem) expect(findings.map(({ route }) => route)).toContain('/da/')
      else expect(findings).toEqual([])
      await write({ 'src/shell.html': inject(files['src/shell.html']) })
      if (problem) await expect(build()).rejects.toThrow()
      else await build()
    })
  })
}

for (const [name, replacement] of Object.entries({
  noscript: '<noscript>$&</noscript>',
  script: '<script src="https://cafe.test/tools.js" />$&',
  wrappedScript: '<script src="https://cafe.test/tools.js" />$&</script>',
  wrappedStyle: '<style />$&</style>',
  nbsp: '$1\u00a0$2',
  verticalTab: '$1\u000b$2',
})) {
  test('translation links hidden from the browser: ' + name, async () => {
    await withSite(files, async ({ dir, dist, write }) => {
      const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
      const html = await dist('da/index.html')
      await write({
        'dist/da/index.html': html.replace(/(<link rel="alternate") (hreflang=[^>]+>)/, replacement),
      })
      await check(dir, '/da/ hreflang')
      expect(auditPublication(publication).map(({ route }) => route)).toContain('/da/')
    })
  })
}

for (const [attributes, valid] of [
  ['rel="alternate stylesheet" type="text/css" title="Alternate"', false],
  ['rel="STYLESHEET&#9;alternate"', false],
  ['rel="alternate" type="application/pdf"', false],
  ['rel="alternate" type="text/css"', false],
  ['rel="alternate" type="unknown"', false],
  ['rel="alternate" type="; charset=UTF-8"', false],
  ['rel="alternate" type="text/html; charset=UTF-8"', true],
  ['rel="alternate" type="Application/XHTML+XML"', true],
  ['rel="other-stylesheet alternate"', true],
]) {
  test('translation link relationships and types: ' + attributes, async () => {
    await withSite(files, async ({ dir, dist, write }) => {
      const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
      const html = await dist('da/index.html')
      const changed = html.replace('rel="alternate" hreflang=', attributes + ' hreflang=')
      expect(changed).not.toBe(html)
      await write({ 'dist/da/index.html': changed })
      await check(dir, valid ? undefined : '/da/ hreflang')
      const findings = auditPublication(publication)
      if (valid) expect(findings).toEqual([])
      else expect(findings.map(({ route }) => route)).toContain('/da/')
    })
  })
}

for (const [type, href] of [
  ['application/rss+xml', '/feed.xml'],
  ['application/atom+xml', 'https://cafe.test/atom.xml'],
  ['Application/Feed+JSON; charset=utf-8', '/feed.json'],
  ['text/markdown', '/da/index.md'],
]) {
  test('language-tagged representations survive on grouped and ungrouped pages: ' + type, async () => {
    const tag = '<link rel="alternate" type="' + type + '" hreflang="en" href="' + href + '">'
    await withSite(
      {
        ...files,
        'src/pages/da.html': '<head>' + tag + '</head><h1>Forside</h1>',
        'src/pages/about.html': '<head>' + tag + '</head><h1>About</h1>',
        'src/site.json': config([...rows, { path: '/about/', locale: 'da' }]),
      },
      async ({ dir, dist }) => {
        expect(await buildForDiscovery({ rootDir: dir, logger }, auditPublication)).toEqual([])
        for (const file of ['da/index.html', 'about/index.html']) expect(await dist(file)).toContain(tag.slice(0, -1))
        await check(dir)
      },
    )
  })
}

test('language-tagged shell representations leave each route’s own Markdown target checked', async () => {
  const rss = feed.replace(' href=', ' hreflang="en" href=')
  const markdown = '<link rel="alternate" type="text/markdown" hreflang="en" href="/index.md">'
  await withSite(
    { ...files, 'src/shell.html': files['src/shell.html'].replace(feed, rss + markdown) },
    async ({ dir, dist, write }) => {
      expect(await buildForDiscovery({ rootDir: dir, logger }, auditPublication)).toEqual([])
      const html = await dist('da/index.html')
      expect(html).toContain(rss + markdown)
      await check(dir)
      await write({ 'dist/da/index.html': html.replace('href="/da/index.md"', 'href="/index.md"') })
      await check(dir, 'HTML Markdown target')
    },
  )
})

for (const type of ['text/html', 'application/xhtml+xml', 'application/rss+xml', 'text/markdown', 'unknown']) {
  test('a type cannot hide a generated wrong-language link: ' + type, async () => {
    await withSite(files, async ({ dir, dist, write }) => {
      const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
      const html = await dist('da/index.html')
      const link = html.match(/<link rel="alternate" hreflang="en"[^>]+>/)?.[0]
      if (!link) throw new Error('Missing translation')
      const wrong = link.replace('hreflang="en"', 'hreflang="fr" type="' + type + '"')
      const replacements = [wrong, link + wrong]
      if (type === 'application/rss+xml' || type === 'text/markdown') {
        replacements.push(link.replace('hreflang=', 'type="' + type + '" hreflang='))
      }
      for (const replacement of replacements) {
        await write({ 'dist/da/index.html': html.replace(link, replacement) })
        await check(dir, '/da/ hreflang')
        expect(auditPublication(publication).map(({ route }) => route)).toContain('/da/')
      }
    })
  })
}

test('opting out rejects stale generated links and preserves legacy authored alternates', async () => {
  await withSite(files, async ({ dir, write, dist }) => {
    const publication = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
    await write({ 'src/site.json': config(undefined) })
    await check(dir, 'sitemap.xml hreflang')
    const disabled = { ...publication, site: await loadSiteConfig(join(dir, 'src/site.json')) }
    expect(auditPublication(disabled)).toContainEqual(
      expect.objectContaining({ file: 'dist/sitemap.xml', message: expect.stringContaining('hreflang') }),
    )
    await write({ 'dist/sitemap.xml': (await dist('sitemap.xml')).replaceAll(/<xhtml:link [^>]+>/g, '') })
    await check(dir, '/da/ hreflang')
    expect(auditPublication(disabled)).toContainEqual(
      expect.objectContaining({ file: 'dist/da/index.html', message: expect.stringContaining('hreflang') }),
    )
    const stale = (await dist('da/index.html')).match(/<link rel="alternate" hreflang=[^>]+>/g)?.join('')
    if (!stale) throw new Error('Missing generated links')
    const link = '<link rel="alternate" hreflang="fr" href="https://fr.cafe.test/">'
    await write({
      'src/pages/da.html': '<head>' + link + '</head><h1>Forside</h1>',
      'src/shell.html': files['src/shell.html'].replace(feed, feed + link),
    })
    const legacy = await buildForDiscovery({ rootDir: dir, logger }, (output) => output)
    expect(auditPublication(legacy)).toEqual([])
    await check(dir)
    const clean = await dist('da/index.html')
    await write({
      'dist/da/index.html': clean.replace(
        '</head>',
        '<link rel="preconnect" href="https://cafe.test/">' + stale + '</head>',
      ),
    })
    await check(dir, '/da/ hreflang')
    expect(auditPublication(legacy).map(({ file }) => file)).toContain('dist/da/index.html')
  })
})
