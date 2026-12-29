import { expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createBuildContext } from '../build/build-context'
import { runChecks } from '../build/check'
import { auditDiscovery } from '../build/discovery-audit'
import { build } from '../build/index'
import { loadSiteConfig } from '../build/site-config'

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
    await change(page, '</head>', '<title>Duplicate</title></head>')
    expect(audit()).toContainEqual(expect.objectContaining({ message: 'Missing or duplicate title' }))
    await change(page, '<title>Duplicate</title>', '')
    await put('dist/routes/hidden.md', 'Secret response')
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
