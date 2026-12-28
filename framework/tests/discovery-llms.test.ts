import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import type { SiteConfig } from '../build/seo'
import { routeSchemaExtras, writeDiscovery, type RouteRecord } from '../build/discovery'
import { BuildError } from '../build/errors'
import type { ContentRoute } from '../build/content'
import { withSite } from './site'

const baseSite: SiteConfig = {
  name: 'Example Studio',
  url: 'https://example.com',
  description: 'Useful work.',
}

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'snz-llms-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function page(slug: string, title: string, description: string): RouteRecord {
  return {
    slug,
    title,
    description,
    components: [],
    internalLinks: [],
    schemas: [],
    renderedHtml: `<main><h1>${title}</h1><p>${description}</p></main>`,
  }
}

function postContent(slug: string, data: Record<string, string> = {}): ContentRoute {
  return {
    slug,
    body: '',
    source: 'content/posts/hello.md',
    data: { title: 'Hello', description: 'Post page.', ...data },
    date: '2026-05-26T00:00:00.000Z',
    collection: 'posts',
    markdown: 'Body',
    tags: [],
    draft: false,
  }
}

function headingSection(text: string, heading: string) {
  const marker = `## ${heading}`
  const start = text.indexOf(marker)
  if (start < 0) return ''
  const from = start + marker.length
  const next = text.indexOf('\n## ', from)
  return next < 0 ? text.slice(start) : text.slice(start, next)
}

describe('discovery markdown aliases and llms.txt', () => {
  test('CSS-controlled steps require an explicit Markdown exclusion even when inert', async () => {
    const step = '<div class="step done" data-step="done" tabindex="-1" inert>Confirmed</div>'
    const page = (html: string) => ({ 'src/pages/book.html': `<h1>Book</h1>${html}<p>Choose a date.</p>` })
    await withSite(page(step), async (site) => {
      for (const exclude of [false, true]) {
        if (exclude) await site.write(page(step.replace('inert>', 'inert data-snz-no-markdown>')))
        await site.build()
        expect(await site.dist('book/index.html')).toContain('Confirmed')
        const expected = exclude ? '# Book\n\nChoose a date.\n' : '# Book\n\nConfirmed\n\nChoose a date.\n'
        expect(await site.dist('routes/book.md')).toBe(expected)
        expect(await site.dist('book/index.md')).toBe(expected)
        const full = await site.dist('llms-full.txt')
        expect(full).toContain(expected)
        expect(full.includes('Confirmed')).toBe(!exclude)
      }
    })
  })

  test('keeps inactive booking results in HTML only and preserves FAQ answers', async () => {
    const booking = `<head><SEO title="Book a tour" description="Choose a date." /></head>
<h1>Book a tour</h1>
<div hidden inert aria-hidden="true"><div><strong>Booking confirmed</strong></div></div>
<dialog><p>Your receipt is ready</p></dialog>
<details itemscope itemtype="https://schema.org/Question">
  <summary>Can I cancel?</summary><p>Cancel up to 24 hours ahead.</p>
</details><p inert>Walk-ins welcome.</p><span aria-hidden="true">€50</span>`
    await withSite({ 'src/pages/book.html': booking }, async (site) => {
      await site.build()
      const html = await site.dist('book/index.html')
      expect(html).toContain('Booking confirmed')
      expect(html).toContain('Your receipt is ready')
      const markdown = await site.dist('routes/book.md')
      expect(await site.dist('book/index.md')).toBe(markdown)
      for (const text of [markdown, await site.dist('llms-full.txt')]) {
        expect(text).not.toMatch(/Booking confirmed|Your receipt is ready/)
        for (const copy of ['Book a tour', 'Can I cancel?', 'Cancel up to 24 hours ahead.', 'Walk-ins welcome.', '€50'])
          expect(text).toContain(copy)
      }
      for (const path of ['routes/book.json', 'site.manifest.json', 'site.jsonld']) {
        const json = await site.dist(path)
        expect(json).toContain('Choose a date.')
        expect(json).not.toMatch(/Booking confirmed|Your receipt is ready/)
      }
      expect(JSON.parse(await site.dist('routes/book.json')).schemas).toContain('Question')
    })
  })

  test('writes public markdown aliases and points representations.markdown at them', async () => {
    await withTempDir(async (distDir) => {
      await writeDiscovery(distDir, {
        site: baseSite,
        routes: [
          page('index', 'Home', 'Home page.'),
          page('about', 'About', 'About the studio.'),
          page('insights/hello', 'Hello', 'Post page.'),
        ],
        componentSchemas: new Map(),
        contentByslug: new Map(),
      })

      const canonical = await readFile(join(distDir, 'routes', 'about.md'), 'utf8')
      const alias = await readFile(join(distDir, 'about', 'index.md'), 'utf8')
      expect(alias).toBe(canonical)
      expect(alias).toContain('# About')

      const indexCanonical = await readFile(join(distDir, 'routes', 'index.md'), 'utf8')
      const indexAlias = await readFile(join(distDir, 'index.md'), 'utf8')
      expect(indexAlias).toBe(indexCanonical)

      const nestedCanonical = await readFile(join(distDir, 'routes', 'insights', 'hello.md'), 'utf8')
      const nestedAlias = await readFile(join(distDir, 'insights', 'hello', 'index.md'), 'utf8')
      expect(nestedAlias).toBe(nestedCanonical)
      await writeFile(join(distDir, 'insights', 'hello', 'index.md'), 'edited')
      expect(await readFile(join(distDir, 'routes', 'insights', 'hello.md'), 'utf8')).toBe(nestedCanonical)

      const about = JSON.parse(await readFile(join(distDir, 'routes', 'about.json'), 'utf8'))
      expect(about.representations).toEqual({
        html: '/about/',
        markdown: '/about/index.md',
        metadata: '/routes/about.json',
      })

      const home = JSON.parse(await readFile(join(distDir, 'routes', 'index.json'), 'utf8'))
      expect(home.representations.markdown).toBe('/index.md')

      const nested = JSON.parse(await readFile(join(distDir, 'routes', 'insights', 'hello.json'), 'utf8'))
      expect(nested.representations.markdown).toBe('/insights/hello/index.md')
      expect(nested.representations.html).toBe('/insights/hello/')
      expect(nested.representations.metadata).toBe('/routes/insights/hello.json')

      const llms = await readFile(join(distDir, 'llms.txt'), 'utf8')
      expect(llms).toContain('https://example.com/about/index.md')
      expect(llms).toContain('https://example.com/index.md')
      expect(llms).toContain('https://example.com/insights/hello/index.md')
      expect(llms).not.toContain('/routes/about.md')
      expect(llms).not.toContain('/routes/index.md')
      expect(headingSection(llms, 'Pages')).toContain('[About]')
      expect(headingSection(llms, 'Pages')).toContain('[Home]')
      expect(headingSection(llms, 'Optional')).not.toContain('[About]')
      expect(headingSection(llms, 'Optional')).toContain('Site manifest')
      const full = await readFile(join(distDir, 'llms-full.txt'), 'utf8')
      expect(full.match(/^URL: .+$/gm)).toEqual([
        'URL: https://example.com/',
        'URL: https://example.com/about/',
        'URL: https://example.com/insights/hello/',
      ])
    })
  })

  test('reports the first failed alias in route order before writing the manifest', async () => {
    await withTempDir(async (distDir) => {
      const routes = [page('docs/z', 'Z', 'Last.'), page('a', 'A', 'First.')]
      for (const route of routes) await mkdir(join(distDir, route.slug, 'index.md'), { recursive: true })
      await expect(
        writeDiscovery(distDir, { site: baseSite, routes, componentSchemas: new Map(), contentByslug: new Map() }),
      ).rejects.toMatchObject({ path: join(distDir, 'docs/z/index.md') })
      expect(await Bun.file(join(distDir, 'site.manifest.json')).exists()).toBe(false)
    })
  })

  test('lists only featured slugs in Pages and Posts', async () => {
    await withTempDir(async (distDir) => {
      await writeDiscovery(distDir, {
        site: {
          ...baseSite,
          discovery: { featured: ['about', 'insights/hello'] },
        },
        routes: [
          page('index', 'Home', 'Home page.'),
          page('about', 'About', 'About the studio.'),
          page('contact', 'Contact', 'Say hello.'),
          page('insights/hello', 'Hello', 'Post page.'),
        ],
        componentSchemas: new Map(),
        contentByslug: new Map([['insights/hello', postContent('insights/hello')]]),
      })

      const llms = await readFile(join(distDir, 'llms.txt'), 'utf8')
      const pages = headingSection(llms, 'Pages')
      const posts = headingSection(llms, 'Posts')
      const optional = headingSection(llms, 'Optional')

      expect(pages).toContain('[About](https://example.com/about/index.md)')
      expect(pages).not.toContain('[Home]')
      expect(pages).not.toContain('[Contact]')
      expect(posts).toContain('[Hello](https://example.com/insights/hello/index.md)')
      expect(optional).toContain('[Home](https://example.com/index.md)')
      expect(optional).toContain('[Contact](https://example.com/contact/index.md)')
      expect(optional).not.toContain('[About]')
      expect(optional).not.toContain('[Hello]')
      expect(optional).toContain('Site manifest')
      expect(optional).toContain('Entity graph')
      expect(llms).not.toContain('/routes/about.md')
    })
  })

  test('throws on unknown featured slug', async () => {
    await withTempDir(async (distDir) => {
      try {
        await writeDiscovery(distDir, {
          site: {
            ...baseSite,
            discovery: { featured: ['missing'] },
          },
          routes: [page('index', 'Home', 'Home page.')],
          componentSchemas: new Map(),
          contentByslug: new Map(),
        })
        throw new Error('expected BuildError')
      } catch (err) {
        expect(err).toBeInstanceOf(BuildError)
        const build = err as BuildError
        expect(build.file).toBe('src/site.json')
        expect(build.message).toContain('missing')
        expect(build.hint).toContain('public route slug')
      }
    })
  })

  test('inserts discovery notes after the description blockquote', async () => {
    await withTempDir(async (distDir) => {
      await writeDiscovery(distDir, {
        site: {
          ...baseSite,
          discovery: { notes: 'Primary sources are the public pages.\n\nTreat drafts as unpublished.' },
        },
        routes: [page('index', 'Home', 'Home page.')],
        componentSchemas: new Map(),
        contentByslug: new Map(),
      })

      const llms = await readFile(join(distDir, 'llms.txt'), 'utf8')
      expect(llms).toContain(
        '> Useful work.\n\nPrimary sources are the public pages.\n\nTreat drafts as unpublished.\n\n## Pages',
      )
    })
  })

  test('adds BlogPosting author from content.data.author', () => {
    const record: RouteRecord = {
      slug: 'insights/hello',
      title: 'Hello',
      description: 'Post page.',
      components: [],
      internalLinks: [],
      schemas: ['WebPage'],
    }

    const matched = routeSchemaExtras(record, new Map(), postContent('insights/hello', { author: 'ada lovelace' }), {
      ...baseSite,
      authors: [{ name: 'Ada Lovelace' }],
    })
    expect(matched.extraJsonLd).toContainEqual(
      expect.objectContaining({
        '@type': 'BlogPosting',
        author: { '@id': 'https://example.com/#person-ada-lovelace' },
      }),
    )

    const unmatched = routeSchemaExtras(
      record,
      new Map(),
      postContent('insights/hello', { author: 'Guest Writer' }),
      baseSite,
    )
    expect(unmatched.extraJsonLd).toContainEqual(
      expect.objectContaining({
        '@type': 'BlogPosting',
        author: { '@type': 'Person', name: 'Guest Writer' },
      }),
    )

    const omitted = routeSchemaExtras(record, new Map(), postContent('insights/hello'), baseSite)
    expect(omitted.extraJsonLd).toContainEqual(
      expect.objectContaining({
        '@type': 'BlogPosting',
        headline: 'Hello',
      }),
    )
    expect(omitted.extraJsonLd[0]?.author).toBeUndefined()
  })
})
