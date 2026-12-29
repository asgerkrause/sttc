import { expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createBuildContext } from '../build/build-context'
import { runChecks } from '../build/check'
import { auditDiscovery } from '../build/discovery-audit'
import { build } from '../build/index'
import { loadSiteConfig } from '../build/site-config'
import { withSite } from './site'

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'sttc-discovery-audit-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function checked(rootDir: string) {
  const context = createBuildContext({ rootDir })
  const { routes } = await build({ context, logger: { log() {}, warn() {} } })
  const site = await loadSiteConfig(context.siteFile)
  return { context, audit: () => auditDiscovery(context.distDir, routes, site) }
}

for (const project of ['.', 'templates/default']) {
  test('checked public output matches ' + project, () =>
    fixture(async (root) => {
      await cp(join(project, 'src'), join(root, 'src'), { recursive: true })
      const { audit } = await checked(root)
      expect(audit()).toEqual([])
    }),
  )
}

test('detects drift beyond ordinary checks without disclosing hidden responses', () =>
  fixture(async (root) => {
    const put = async (file: string, value: string) => {
      await mkdir(join(root, file, '..'), { recursive: true })
      await writeFile(join(root, file), value)
    }
    await put(
      'src/site.json',
      JSON.stringify({
        name: 'Site',
        url: 'https://example.com/',
        description: 'Info',
        discovery: { featured: ['docs/café'], notes: 'Read this first.' },
        twitter: 'site',
      }),
    )
    await put('src/shell.html', '<html><head></head><body><header>Site</header><main></main></body></html>')
    await put('src/app.ts', 'export {}')
    await put('src/styles.css', 'body { margin: 0 }')
    await put('src/pages/index.html', '<h1>Home</h1>')
    await put('src/pages/hidden.html', '<head><SEO unlisted /></head><h1>Unlisted</h1>')
    await put('src/pages/404.html', '<h1>Missing</h1>')
    await put(
      'src/pages/docs/café.html',
      `<head><SEO title="A &amp; B" description="Read." image="/custom.png" /></head>
    <p>Visible</p><p hidden>Secret response</p><dialog>Private dialog</dialog>
    <p data-snz-no-markdown>Excluded</p><details><summary>More</summary>Answer</details>
    <p hidden="until-found">Searchable</p><a href="/">Home</a>`,
    )
    await put('src/templates/posts-index.html', '<h1>Stories</h1>')
    await put('src/templates/post.html', '<h1>{{title}}</h1>{{body}}')
    await put('content/posts/story.md', '---\ntitle: Story\ndescription: News\ndate: 2026-03-01\n---\nStory body.')
    const { audit, context } = await checked(root)
    expect(audit()).toEqual([])
    const change = async (file: string, from: string, to: string) => {
      const original = await readFile(join(root, 'dist', file), 'utf8')
      expect(original).toContain(from)
      await put('dist/' + file, original.replace(from, to))
    }
    const page = 'docs/café/index.html'
    await change(
      'insights/story/index.html',
      'article:published_time" content="2026',
      'article:published_time" content="1999',
    )
    expect(audit()).toContainEqual(
      expect.objectContaining({ message: 'Missing or inconsistent article:published_time' }),
    )
    await change(
      'insights/story/index.html',
      'article:published_time" content="1999',
      'article:published_time" content="2026',
    )
    await change(page, '</head>', '<title>Duplicate</title></head>')
    expect(audit()).toContainEqual(expect.objectContaining({ message: 'Missing or duplicate title' }))
    await change(page, '<title>Duplicate</title>', '')
    await put('dist/routes/hidden.md', 'Secret response')
    expect(audit()).toContainEqual(expect.objectContaining({ file: 'dist/routes/hidden.md', route: '/hidden/' }))
    await rm(join(root, 'dist/routes/hidden.md'))
    await symlink(join(root, 'missing'), join(root, 'dist/routes/hidden.md'))
    expect(audit()).toContainEqual(expect.objectContaining({ file: 'dist/routes/hidden.md', route: '/hidden/' }))
    await rm(join(root, 'dist/routes/hidden.md'))
    await change('routes/docs/café.json', '{', '{"text":"Private dialog",')
    expect(audit()).toContainEqual(expect.objectContaining({ file: 'dist/routes/docs/café.json' }))
    await change('routes/docs/café.json', '{"text":"Private dialog",', '{')
    expect(audit()).toEqual([])
    await change(page, 'property="og:title"', 'property="og:wrong"')
    await change(page, 'name="twitter:image"', 'name="twitter:other"')
    await change(page, '"@type":"WebPage"', '"@type":"Wrong"')
    for (const file of ['routes/docs/café.md', 'docs/café/index.md']) await change(file, 'Visible', 'Secret response')
    await change('routes/docs/café.json', '"internalLinks": [', '"internalLinks": ["Private dialog",')
    await change('llms-full.txt', 'Answer', 'Excluded')
    await change('llms.txt', 'Read.', 'Stale.')
    await change('site.jsonld', '"name": "A & B"', '"name": "Old"')
    expect((await runChecks({ context })).errors).toEqual([])
    const findings = audit()
    expect(audit()).toEqual(findings)
    expect(JSON.stringify(findings)).not.toMatch(/Secret response|Private dialog|Excluded/)
    for (const file of [
      page,
      'routes/docs/café.md',
      'docs/café/index.md',
      'routes/docs/café.json',
      'llms-full.txt',
      'llms.txt',
      'site.jsonld',
    ]) {
      expect(findings).toContainEqual(
        expect.objectContaining({
          file: 'dist/' + file,
          route: '/docs/café/',
          severity: 'error',
          hint: expect.any(String),
        }),
      )
    }
    for (const field of ['og:title', 'twitter:image', 'JSON-LD'])
      expect(findings.some((f) => f.message.includes(field))).toBe(true)
    await change(page, '<title ', '<wrong ')
    await change(page, 'name="description"', 'name="other"')
    await change(page, 'rel="canonical"', 'rel="other"')
    await change('sitemap.xml', '/docs/caf%C3%A9/', '/hidden/')
    await change('site.manifest.json', '"slug": "docs/café"', '"slug": "hidden"')
    await put('dist/routes/docs/café.json', '{')
    const faults = audit()
    for (const field of [
      'title',
      'description',
      'canonical',
      'sitemap.xml',
      'site.manifest.json',
      'routes/docs/café.json',
    ])
      expect(faults.some((f) => f.message.includes(field) || f.file?.endsWith(field))).toBe(true)
    const original = await readFile(join(root, 'dist/routes/index.md'), 'utf8')
    await put('index.md', original)
    await rm(join(root, 'dist/routes'), { recursive: true })
    await symlink(root, join(root, 'dist/routes'), 'dir')
    expect(audit().some((f) => f.file === 'dist/routes/index.md')).toBe(true)
  }))

test('wrapped metadata, shell sprites and additional Open Graph images stay public', () =>
  fixture(async (root) => {
    await cp('templates/default/src', join(root, 'src'), { recursive: true })
    const put = (file: string, value: string) => writeFile(join(root, 'src', file), value)
    await put(
      'site.json',
      JSON.stringify({
        name: 'Site',
        url: 'https://example.com',
        description: 'Site\n  description',
        topics: ['News'],
        contact: { email: 'hi@example.com' },
        discovery: { featured: ['story'], notes: 'First.\n\nSecond.' },
      }),
    )
    await put(
      'pages/story.html',
      '<head><SEO title="A\n  story" description="Read\n more [here](/index.md): now" image="/a.png" /><meta property="og:image" content="https://example.com/b.png"></head><h1>Story</h1>',
    )
    const sprite = '<svg><title>Sprite</title></svg>'
    for (const head of [sprite, '<noscript>' + sprite + '</noscript>']) {
      await put('shell.html', '<html><head>' + head + '</head><body><main></main></body></html>')
      const { audit } = await checked(root)
      expect(audit()).toEqual([])
    }
    const { audit } = await checked(root)
    const seed = async (file: string, change: (source: string) => string, message: string, route = '/') => {
      const path = join(root, 'dist', file)
      const before = await readFile(path, 'utf8')
      const after = change(before)
      expect(after).not.toBe(before)
      await writeFile(path, after)
      const findings = audit()
      expect(findings).toContainEqual(expect.objectContaining({ file: 'dist/' + file, route, message }))
      expect(JSON.stringify(findings)).not.toContain('PRIVATE')
      await writeFile(path, before)
    }
    await seed(
      'sitemap.xml',
      (s) => s.replace('</urlset>', '<url><loc>https://example.com/old/</loc></url></urlset>'),
      'Extra public routes',
    )
    await seed('llms.txt', (s) => s.replace('First.', 'Stale.'), 'Unexpected discovery index content')
    await seed(
      'llms.txt',
      (s) => s.replace('## Optional', '## Optional\n\n- [PRIVATE](https://example.com/hidden/): old'),
      'Unexpected discovery index content',
    )
    await seed('llms.txt', (s) => s.replace('hi@example.com', 'PRIVATE'), 'Unexpected discovery index content')
    await seed(
      'llms.txt',
      (s) => s.replace('## Optional', '').replace('## Pages', '## Optional\n\n## Pages'),
      'Incorrect route listing',
      '/story/',
    )
    await seed('llms-full.txt', (s) => s.replace('First.', 'Stale.'), 'Aggregate index differs from llms.txt')
    await seed('llms-full.txt', (s) => s + 'PRIVATE', 'Unexpected aggregate text')
    await seed('site.manifest.json', (s) => s.replace('"uses":', '"text":"PRIVATE","uses":'), 'Invalid site manifest')
    await seed('site.manifest.json', (s) => s.replace('{', '{"text":"PRIVATE",'), 'Invalid site manifest')
    await seed('site.manifest.json', (s) => s.replace('Site\\n  description', 'PRIVATE'), 'Invalid site manifest')
    await seed('site.jsonld', (s) => s.replace('{', '{"text":"PRIVATE",'), 'Invalid site graph')
    await seed(
      'site.jsonld',
      (s) => s.replace('"@graph": [', '"@graph": [{"@type":"Answer","text":"PRIVATE"},'),
      'Unexpected site graph nodes',
    )
    await seed(
      'story/index.html',
      (s) => s.replaceAll('https://example.com/a.png', '/a.png'),
      'Missing or inconsistent og:image',
      '/story/',
    )
    await seed(
      'story/index.html',
      (s) =>
        s.replace(
          '</head>',
          '<script type="application/ld+json">{"@id":"https://example.com/story/#webpage","name":"PRIVATE"}</script></head>',
        ),
      'Inconsistent page JSON-LD',
      '/story/',
    )
    await seed(
      'story/index.html',
      (s) =>
        s.replace(
          'name="twitter:image" content="https://example.com/a.png"',
          'name="twitter:image" content="https://example.com/b.png"',
        ),
      'Missing or inconsistent twitter:image',
      '/story/',
    )
    expect(audit()).toEqual([])
  }))

test('route head metadata includes template links and schemas but only counts document titles', () =>
  fixture(async (root) => {
    const src = join(root, 'src')
    await cp('templates/default/src', src, { recursive: true })
    await writeFile(
      join(src, 'site.json'),
      JSON.stringify({
        name: 'Site',
        url: 'https://example.com',
        description: 'Info',
        discovery: { featured: ['index'] },
      }),
    )
    await writeFile(
      join(src, 'shell.html'),
      '<html><head><template><a href="/notes/">Shell</a></template></head><body><main></main></body></html>',
    )
    await writeFile(join(src, 'pages/hidden.html'), '<head><SEO unlisted /></head><h1>Hidden</h1>')
    const folder = join(src, 'pages/hidden/index.md')
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, 'about.html'),
      `<head>
      <SEO title="About" description="Read about ## Optional" />
      <template><title>Other</title><a href="/">Home</a><div itemscope itemtype="https://schema.org/Question">Q</div></template>
    </head><h1>About</h1>`,
    )
    await writeFile(
      join(src, 'pages/notes.html'),
      '<head><SEO title="Notes" description="Read\n## Optional\n\nMore" /></head><h1>Notes</h1>',
    )
    const { audit, context } = await checked(root)
    expect(audit()).toEqual([])
    const file = join(context.distDir, 'hidden/index.md/about/index.html')
    const html = await readFile(file, 'utf8')
    await writeFile(file, html.replace(/<title data-snz-head>About<\/title>/, ''))
    expect(audit()).toContainEqual(
      expect.objectContaining({ route: '/hidden/index.md/about/', message: 'Missing or duplicate title' }),
    )
  }))

test('shell exclusions apply to both Markdown copies and the aggregate, but keep route metadata', () =>
  withSite({ 'src/pages/index.html': '<p>PRIVATE</p><a href="/">Home</a>' }, async (site) => {
    const { audit, context } = await checked(site.dir)
    const html = await site.dist('index.html')
    const page = join(context.distDir, 'index.html')
    for (const attr of ['hidden="until-found"', 'inert', 'aria-hidden="true"']) {
      await writeFile(page, html.replace('<main>', '<main ' + attr + '>'))
      expect(audit()).toEqual([])
    }
    const copies = ['index.md', 'routes/index.md', 'llms-full.txt']
    for (const [opening, after] of [
      ['<main hidden>', ''],
      ['<main data-snz-no-markdown>', ''],
      ['<div hidden><main>', '</div>'],
      ['<div data-snz-no-markdown><div><main>', '</div></div>'],
      ['<dialog><main>', '</dialog>'],
      ['<main hidden>', '<main>Shell only</main>'],
    ]) {
      await writeFile(page, html.replace('<main>', opening).replace('</main>', '</main>' + after))
      expect((await runChecks({ context })).errors).toEqual([])
      const findings = audit()
      expect(findings.map(({ file }) => file)).toEqual(copies.map((file) => 'dist/' + file))
      expect(JSON.stringify(findings)).not.toContain('PRIVATE')
    }
    const markdown = await site.dist('index.md')
    for (const file of copies)
      await writeFile(join(context.distDir, file), (await site.dist(file)).replace(markdown, '\n'))
    expect(audit()).toEqual([])
  }))

test('shell preloads cannot replace the route main or contribute their links', () =>
  withSite(
    {
      'src/site.json': JSON.stringify({
        name: 'Site',
        url: 'https://example.com',
        description: 'Info',
        runtime: 'none',
        scroll: 'native',
      }),
      'src/shell.html':
        '<html><head></head><body><main hidden>Preload</main><main></MAIN><main hidden>Later</main></body></html>',
      'src/pages/about.html': '<p>About</p><a href="/">Home</a>',
    },
    async (site) => {
      const { audit } = await checked(site.dir)
      expect(audit()).toEqual([])
      await site.write({
        'src/shell.html':
          '<html><head></head><body><main hidden>\n<nav><a href="/">Preload</a></nav>\n  </main><main></main></body></html>',
      })
      expect((await checked(site.dir)).audit()).toEqual([])
    },
  ))

test('a complete route link quoted in a description never counts as a listing', () => {
  const link = '- [Site](https://example.com/index.md): Info'
  return withSite(
    {
      'src/site.json': JSON.stringify({ name: 'Site', url: 'https://example.com', description: 'Info' }),
      'src/pages/a.html': `<head><SEO title="A" description="Also see ${link}" /></head><h1>A</h1>`,
      'src/pages/b.html': `<head><SEO title="B" description="Example:\n${link}" /></head><h1>B</h1>`,
      'src/pages/c.html': `<head><SEO title="Site](https://example.com/index.md): Info\nMore" /></head><h1>C</h1>`,
    },
    async (site) => {
      const { audit, context } = await checked(site.dir)
      expect(audit()).toEqual([])
      const index = await site.dist('llms.txt')
      const last = '\n' + link + '\n\n## Optional'
      expect(index).toContain(last)
      for (const replacement of ['\n\n## Optional', '\n' + link + last]) {
        await writeFile(join(context.distDir, 'llms.txt'), index.replace(last, replacement))
        expect(audit()).toContainEqual(
          expect.objectContaining({ file: 'dist/llms.txt', route: '/', message: 'Incorrect route listing' }),
        )
      }
      await writeFile(
        join(context.distDir, 'llms.txt'),
        index.replace('## Pages\n\n', '').replace('\n\n## Optional', '\n## Optional'),
      )
      expect(audit()).toContainEqual(
        expect.objectContaining({ file: 'dist/llms.txt', message: 'Unexpected discovery index content' }),
      )
    },
  )
})

test('public Markdown and JSON files cannot contain excluded descendants', () =>
  fixture(async (root) => {
    const src = join(root, 'src')
    await cp('templates/default/src', src, { recursive: true })
    await writeFile(join(src, 'pages/a.html'), '<h1>A</h1>')
    for (const suffix of ['md', 'json']) {
      const folder = join(src, 'pages/a.' + suffix)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'child.html'), '<head><SEO unlisted /></head><h1>Hidden</h1>')
    }
    const { audit } = await checked(root)
    expect(audit()).toEqual([])
  }))

test('unrelated metadata cannot replace document directives or social fields', () =>
  withSite(
    {
      'src/pages/index.html': `<head>
        <meta vocab="https://example.com/vocab/" property="robots" content="noindex">
        <meta property="description" content="Other entity">
        <meta property="canonical" content="Other URL">
        <meta name="canonical" content="Other name">
        <meta name="og:title" content="Other title">
        <meta property="twitter:title" content="Other title">
      </head><h1>Home</h1>`,
    },
    async (site) => {
      const { context, audit } = await checked(site.dir)
      expect(audit()).toEqual([])
      const html = await site.dist('index.html')
      for (const directive of [
        'name="description"',
        'rel="canonical"',
        'property="og:title"',
        'name="twitter:title"',
      ]) {
        expect(html).toContain(directive)
        await writeFile(join(context.distDir, 'index.html'), html.replace(directive, 'data-ignored'))
        const key = directive.split('"')[1]
        expect(audit()).toContainEqual(
          expect.objectContaining({ file: 'dist/index.html', message: 'Missing or inconsistent ' + key }),
        )
      }
    },
  ))

test('document directives match whole names, robots directives and canonical rel tokens regardless of case', () =>
  withSite({}, async (site) => {
    const { context, audit } = await checked(site.dir)
    const page = join(context.distDir, 'index.html')
    const html = await site.dist('index.html')
    const membership = 'Incorrect public membership'
    for (const [tag, message] of [
      ['<meta name="ROBOTS" content="noindex">', membership],
      ['<meta name="Robots" content="NOINDEX, follow">', membership],
      ['<meta name="robots" content="none">', membership],
      ['<meta name="robots" content="follow, NoNe">', membership],
      ['<link rel="Canonical" href="https://example.com/other/">', 'Missing or inconsistent canonical'],
      ['<link rel="alternate\tCANONICAL next" href="https://example.com/other/">', 'Missing or inconsistent canonical'],
      ['<meta name="Description" content="Other description">', 'Missing or inconsistent description'],
    ]) {
      await writeFile(page, html.replace('</head>', tag + '</head>'))
      expect((await runChecks({ context })).errors).toEqual([])
      expect(audit()).toContainEqual(expect.objectContaining({ route: '/', message }))
    }
    await writeFile(
      page,
      html
        .replace('name="description"', 'name="Description"')
        .replace('rel="canonical"', 'rel="alternate Canonical"')
        .replace(
          '</head>',
          `<meta name="Robots" content="max-image-preview:none, noindexing, nonesuch">
          <meta name="robots" content="max-image-preview: none">
          <meta property="ROBOTS" content="NONE">
          <link rel="noncanonical alternate" href="https://example.com/other/"></head>`,
        ),
    )
    expect(audit()).toEqual([])
  }))

test('route head links retain authored whitespace and report a changed destination', () =>
  withSite(
    {
      'src/pages/a.html': `<head><template><a href="/\n">Home</a><a href="/\n  ">Home</a></template></head>
        <a href="/\n">Home</a>`,
    },
    async (site) => {
      const { context, audit } = await checked(site.dir)
      expect(audit()).toEqual([])
      const html = await site.dist('a/index.html')
      expect(html).toContain('href="/\n  "')
      const page = join(context.distDir, 'a/index.html')
      await writeFile(page, html.replace('href="/\n  "', 'href="/a/\n  "'))
      expect((await runChecks({ context })).errors).toEqual([])
      expect(audit().map(({ file }) => file)).toEqual(['dist/routes/a.json', 'dist/site.manifest.json'])
      // Spaces before a query are part of the path. Removing them would hide the changed destination.
      await writeFile(page, html.replace('href="/\n  "', 'href="/\n  ?q"'))
      expect(audit().map(({ file }) => file)).toEqual(['dist/routes/a.json', 'dist/site.manifest.json'])
      await site.write({
        'src/shell.html':
          '<html><head><title>Old</title><script type="application/ld+json">{}</script></head><body><main></main></body></html>',
      })
      expect((await checked(site.dir)).audit()).toEqual([])
    },
  ))

test('replacing shell SEO keeps trailing shell templates out of route links and schemas', () =>
  withSite({}, async (site) => {
    const seo = '<title>Old</title><script type="application/ld+json">{}</script>'
    const link = '<template><a href="/">Shell</a></template>'
    const schema = '<template><div itemscope itemtype="https://schema.org/Question">Q</div></template>'
    const shell = (tail: string) => `<html><head>${seo}${tail}</head><body><main></main></body></html>`
    for (const tail of [link, '\n' + schema]) {
      await site.write({ 'src/shell.html': shell(tail), 'src/pages/a.html': '<p>A</p>' })
      expect((await checked(site.dir)).audit()).toEqual([])
    }

    const styles = await readFile(join(site.dir, 'src/styles.css'), 'utf8')
    await rm(join(site.dir, 'src/styles.css'))
    for (const tail of [link, '\n' + schema + '\n']) {
      await site.write({ 'src/shell.html': shell(tail), 'src/pages/a.html': '<p>A</p><style>p { color: red }</style>' })
      expect((await checked(site.dir)).audit()).toEqual([])
    }
    await site.write({ 'src/styles.css': styles, 'src/pages/a.html': '<p>A</p>' })

    // The same link can also occur later in every body. Its position still matters.
    const body = '<a href="/a/">A</a><a href="/">Home</a>'
    await site.write({ 'src/shell.html': shell('\n' + link), 'src/pages/index.html': body, 'src/pages/a.html': body })
    expect((await checked(site.dir)).audit()).toEqual([])

    // Both public routes end alike. The 404 still distinguishes their template from the shell.
    const route =
      '<head><template><a href="/a/\n  ">A</a><div itemtype="https://schema.org/Thing"></div></template></head>'
    await site.write({
      'src/shell.html': shell(link + schema),
      'src/pages/index.html': route + '<p>Home</p>',
      'src/pages/a.html': route + '<p>A</p><style>p { color: red }</style>',
    })
    const { context, audit } = await checked(site.dir)
    expect(audit()).toEqual([])
    const html = await site.dist('a/index.html')
    for (const changed of [
      html.replace('/a/\n  "', '/\n  "'),
      html.replace('schema.org/Thing', 'schema.org/Question'),
    ]) {
      await writeFile(join(context.distDir, 'a/index.html'), changed)
      expect((await runChecks({ context })).errors).toEqual([])
      expect(audit().map(({ file }) => file)).toEqual(['dist/routes/a.json', 'dist/site.manifest.json'])
    }
    await site.write({ 'src/pages/404.html': route + '<p>Missing</p>' })
    const shared = await checked(site.dir)
    expect(shared.audit()).toEqual([])
    for (const file of ['site.manifest.json', 'routes/a.json']) {
      const source = await site.dist(file)
      const path = join(shared.context.distDir, file)
      await writeFile(path, source.replace('"Thing"', '"Question"'))
      expect(shared.audit().map((finding) => finding.file)).toEqual(['dist/' + file])
      await writeFile(path, source)
    }
  }))
