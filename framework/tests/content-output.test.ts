import { describe, expect, test } from 'bun:test'
import { compileContentFrom, isoDate } from '../build/content'
import { withSite, type SiteFiles } from './site'

const POST_TEMPLATE = '<article><h1>{{title}}</h1><p>{{tagsHtml}}</p>{{body}}</article>'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

function post(body: string, extra = '', date = '2026-01-02', title = 'One') {
  return `---\ntitle: ${title}\ndescription: A post.\ndate: ${date}\n${extra}---\n${body}\n`
}

function posts(files: SiteFiles) {
  return {
    'src/components/Section.html': '<section>{{slot}}</section>',
    'src/templates/post.html': POST_TEMPLATE,
    ...files,
  }
}

function boats(frontMatter: string, required = ['title']) {
  const collection = {
    name: 'boats',
    path: 'content/boats',
    template: 'boat.html',
    route: 'fleet/{slug}',
    required,
  }
  return {
    'content/collections.json': JSON.stringify({ collections: [collection] }),
    'content/boats/solo.md': `---\ntitle: Solo\n${frontMatter}---\nBody\n`,
    'src/templates/boat.html': POST_TEMPLATE,
  }
}

describe('media references', () => {
  test('page and feed publish the same optimized path', async () => {
    const body = '![A](/assets/images/pic.png)\n\n![B](/src/images/pic.png)\n\n`/src/images/pic.png`'
    await withSite(posts({ 'content/posts/one.md': post(body), 'src/images/pic.png': PNG }), async (site) => {
      await site.build()
      const page = await site.dist('insights/one/index.html')
      expect(page.match(/src="\/assets\/images\/pic\.webp"/g)).toHaveLength(2)
      const feed = await site.dist('feed.json')
      expect(feed.match(/\(\/assets\/images\/pic\.webp\)/g)).toHaveLength(2)
      expect(feed).toContain('`/src/images/pic.png`')
    })
  })

  test('absolute URLs and code samples stay as written', async () => {
    const kept = [
      '![P](https://cdn.test/assets/images/photo.jpg)',
      '![L](//cdn.test/src/images/logo.svg)',
      '![Q](https://cdn.test/resize?src=/assets/images/photo.jpg)',
      '```md\n![x](/src/images/logo.svg)\n![x](/src/images/a.png)\n```',
    ].join('\n\n')
    const files = posts({
      'content/posts/one.md': post(`${kept}\n\n![R](../../src/images/a.png)`),
    })
    await withSite(files, async ({ dir }) => {
      const [route] = await compileContentFrom({ rootDir: dir })
      expect(route?.markdown.trim()).toBe(`${kept}\n\n![R](../../assets/images/a.webp)`)
      expect(route?.body).toContain('src="https://cdn.test/assets/images/photo.jpg"')
    })
  })
})

// Only the renderer knows where a code sample ends.
test.each([
  '```js\n- ```\n```',
  '```md\n> ```\n> q\n```',
  '```md\n    ```\n```',
  '> ```\n> code',
  '- a\n\n  ```\n  code',
  '[A](/keys "Press `") ![C](/src/images/a.png) `x`',
  '|https://a.b|![C](/src/images/a.png)|\n|---|---|\n|`|`|',
])('images around a code sample are optimized: %s', async (sample) => {
  const files = posts({ 'content/posts/one.md': post(`${sample}\n\n![B](/src/images/a.png)`) })
  await withSite(files, async ({ dir }) => {
    const [route] = await compileContentFrom({ rootDir: dir })
    expect(route?.body).toContain('alt="B"')
    expect(`${route?.body}${route?.markdown}`).not.toContain('/src/images/a.png')
  })
})

test('code keeps its image paths in the page and the feed', async () => {
  const code = '`` ![x](/src/images/a.png) ` ``, `a\n/src/images/b.svg`'
  const files = posts({ 'content/posts/one.md': post(`${code} ![A](/src/images/a.png)`) })
  await withSite(files, async ({ dir }) => {
    const [route] = await compileContentFrom({ rootDir: dir })
    expect(route?.body).toContain('<code>![x](/src/images/a.png) `</code>, <code>a /src/images/b.svg</code> <img')
    expect(route?.markdown.trim()).toBe(`${code} ![A](/assets/images/a.webp)`)
  })
})

describe('absolute image URLs', () => {
  test('are optimized on the own host', async () => {
    const files = posts({
      'src/templates/post.html': '<article><img alt="" src="{{image}}">{{body}}</article>',
      'content/posts/one.md': post(
        '![A](https://fixture.test/src/images/pic.png) ![B](//fixture.test/assets/images/pic.png)',
        'image: https://fixture.test/assets/images/pic.png\n',
      ),
      'src/images/pic.png': PNG,
    })
    await withSite(files, async (site) => {
      await site.build()
      const page = await site.dist('insights/one/index.html')
      expect(page.match(/src="(?:https:)?\/\/fixture\.test\/assets\/images\/pic\.webp"/g)).toHaveLength(3)
    })
  })

  test.each([
    ['https://bådleje.test', 'https://bådleje.test'],
    ['https://bådleje.test', 'https://xn--bdleje-iua.test'],
    ['https://bådleje.test', '//BÅDLEJE.test:443'],
    ['https://fix.test', 'https://fix.test:443'],
    ['https://fix.test', 'http://FIX.test:80'],
    ['https://fix.test:8443', 'https://fix.test:8443'],
  ])('are optimized on %s when written as %s', async (siteUrl, host) => {
    const written = (path: string) => `![A](${host}${path}) https://cdn.test/a.png,${host}${path}`
    const files = posts({
      'src/site.json': JSON.stringify({
        name: 'Fixture',
        url: siteUrl,
        description: 'A small site.',
      }),
      'src/templates/post.html': '<img alt="" src="{{image}}">{{body}}',
      'content/posts/one.md': post(written('/src/images/a.png'), `image: ${host}/src/images/a.png\n`),
      'src/images/a.png': PNG,
    })
    await withSite(files, async (site) => {
      await site.build()
      const page = await site.dist('insights/one/index.html')
      expect(page.split(`src="${host}/assets/images/a.webp"`)).toHaveLength(3)
      expect(page).toContain(`https://cdn.test/a.png,${host}/assets/images/a.webp`)
      expect(page).not.toContain('/src/images/')
    })
  })

  test('stay as written on another port or a host that only looks the same', async () => {
    const body =
      '![C](https://fixture.test:8443/src/images/a.png) ![D](http://fixture.test:443/src/images/a.png) ![E](https://fíxture.test/src/images/a.png)'
    await withSite(posts({ 'content/posts/one.md': post(body) }), async ({ dir }) => {
      const [route] = await compileContentFrom({ rootDir: dir, siteUrl: 'https://fixture.test' })
      expect(route?.markdown.trim()).toBe(body)
    })
  })

  test('stay as written on other hosts', async () => {
    const body = [
      '![C](https://fixture.test.example/assets/images/pic.png)',
      '![D](https://cdn.test/?u=https://fixture.test/assets/images/pic.png)',
    ].join('\n\n')
    await withSite(posts({ 'content/posts/one.md': post(body) }), async ({ dir }) => {
      const [route] = await compileContentFrom({ rootDir: dir, siteUrl: 'https://fixture.test' })
      expect(route?.markdown.trim()).toBe(body)
    })
  })
})

test('an unsupported image outside code fails with its line', async () => {
  const files = posts({
    'content/posts/one.md': post('`/src/images/a.svg`\n\n![x](/src/images/a.svg)'),
  })
  await withSite(files, async ({ dir }) => {
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
      message: 'Unsupported CMS media reference "/src/images/a.svg"',
      line: 8,
    })
  })
})

test.each([
  ['https://a.test/a.png,/src/images/b.png', 'https://a.test/a.png,/assets/images/b.webp'],
  ['https://a.test/a.png;../src/images/b.png', 'https://a.test/a.png;../assets/images/b.webp'],
  ['//a.test/a.png,https://own.test/src/images/b.png', '//a.test/a.png,https://own.test/assets/images/b.webp'],
  ['https://a.test/f_auto,q_1/assets/images/b.png', 'https://a.test/f_auto,q_1/assets/images/b.png'],
])('a site image after an absolute URL and a separator is optimized: %s', async (written, published) => {
  const files = posts({
    'src/templates/post.html': '<article data-image="{{image}}">{{body}}</article>',
    'content/posts/one.md': post(written, `image: ${written}\n`),
  })
  await withSite(files, async ({ dir }) => {
    const [route] = await compileContentFrom({ rootDir: dir, siteUrl: 'https://own.test' })
    expect(route?.body).toBe(`<article data-image="${published}"><p>${published}</p></article>`)
  })
})

test('an image path in angle brackets is optimized', async () => {
  const files = posts({
    'content/posts/one.md': post('![A](</src/images/a.png>) ![B](</src/images/b.png> "x") /src/images/c-<size>.png'),
  })
  await withSite(files, async ({ dir }) => {
    const [route] = await compileContentFrom({ rootDir: dir })
    expect(route?.body).toContain('<img src="/assets/images/a.webp" alt="A"')
    expect(route?.body).toContain('<img src="/assets/images/b.webp" alt="B" title="x"')
    expect(route?.body).toContain('/assets/images/c-&lt;size&gt;.webp')
  })
})

test('an image name may hold parentheses', async () => {
  const files = posts({
    'content/posts/one.md': post('![A](</src/images/a(1).png>) ![B](/src/images/b(2).png) (see /src/images/c.png)'),
    'src/images/a(1).png': PNG,
    'src/images/b(2).png': PNG,
    'src/images/c.png': PNG,
  })
  await withSite(files, async (site) => {
    await site.build()
    const page = await site.dist('insights/one/index.html')
    expect(page).toContain('<img src="/assets/images/a(1).webp" alt="A"')
    expect(page).toContain('<img src="/assets/images/b(2).webp" alt="B"')
    expect(page).toContain('(see /assets/images/c.webp)')
  })
})

test('an unsafe URL error shows the image path as written', async () => {
  for (const [url, body] of [
    ['@/src/images/a.png', '![x](@/src/images/a.png)'],
    ['blob:/src/images/a.png', '<Card href="blob:/src/images/a.png" />'],
    ['@/src/images/b.svg', '/src/images/a.png![x](@/src/images/b.svg)'],
  ]) {
    await withSite(posts({ 'content/posts/one.md': post(body ?? '') }), async ({ dir }) => {
      await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
        message: `Unsafe markdown URL "${url}"`,
        line: 6,
      })
    })
  }
})

test('unsafe content errors count the front matter lines', async () => {
  const files = posts({ 'content/posts/one.md': post('one\n\nsee [x](javascript:alert)') })
  await withSite(files, async ({ dir }) => {
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
      file: 'content/posts/one.md',
      line: 8,
    })
  })
})

test('a post with Windows line endings and a byte order mark builds', async () => {
  const source = `\ufeff${post('Body').replaceAll('\n', '\r\n')}`
  await withSite(posts({ 'content/posts/one.md': source }), async ({ dir }) => {
    const [route] = await compileContentFrom({ rootDir: dir })
    expect(route?.data.title).toBe('One')
    expect(route?.body).toContain('<p>Body</p>')
  })
})

test('required fields accept lists and objects, not empty ones', async () => {
  for (const seats of ['[Bow, Stern]', '{count: 6}', 'false']) {
    await withSite(boats(`seats: ${seats}\n`, ['title', 'seats']), async ({ dir }) => {
      expect(await compileContentFrom({ rootDir: dir })).toHaveLength(1)
    })
  }
  for (const [frontMatter, field] of [
    ['seats: []\n', 'seats'],
    ['seats: ""\n', 'seats'],
    ['description: [a]\n', 'description'],
  ]) {
    await withSite(boats(frontMatter ?? '', ['title', field ?? '']), async ({ dir }) => {
      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow(`missing "${field}"`)
    })
  }
})

describe('dates', () => {
  test.each([
    ['2026-05-26', '2026-05-26T00:00:00.000Z'],
    ['2026-05-26T00:30:00+02:00', '2026-05-25T22:30:00.000Z'],
    ['2026-05-26 23:30:00 -0300', '2026-05-27T02:30:00.000Z'],
    ['2026-05-26T00:30:00+02', '2026-05-25T22:30:00.000Z'],
    ['Tue, 26 May 2026 10:00:00 GMT', '2026-05-26T10:00:00.000Z'],
    ['May 26 2026 10:00 +0200', '2026-05-26T08:00:00.000Z'],
    ['2026-05-06 10:00 PM +0200', '2026-05-06T20:00:00.000Z'],
    ['5/6/2026 9:05 AM -0500', '2026-05-06T14:05:00.000Z'],
    ['2026-05T10:00', '2026-05-01T10:00:00.000Z'],
    ['2026T10:00', '2026-01-01T10:00:00.000Z'],
    ['0001-01-01', '0001-01-01T00:00:00.000Z'],
    ['0099-12', '0099-12-01T00:00:00.000Z'],
    ['0001', '0001-01-01T00:00:00.000Z'],
    ['2026-02-31', undefined],
    ['2026-05-26T10:20+01:', undefined],
    ['2026-02-31T10:00:00+02:00', undefined],
    ['soon', undefined],
  ])('%s', (written, iso) => {
    expect(isoDate(written)).toBe(iso)
  })

  test('the posts index writes 24:00 as the next day', async () => {
    const files = { 'content/posts/one.md': post('Body', '', '2025-01-02T24:00') }
    await withSite(posts(files), async (site) => {
      await site.build()
      expect(await site.dist('insights/index.html')).toContain('datetime="2025-01-03">2025-01-02T24:00<')
    })
  })

  test('a date without a zone is UTC on every build machine', async () => {
    const script = `import { isoDate } from '${import.meta.dir}/../build/content'
console.log(['2026-05-26 00:30', '2026-05-26T00:30:00', 'May 26, 2026', '2026/05/26', 'May 26, 2026 (UTC)'].map((d) => isoDate(d)).join())`
    for (const TZ of ['UTC', 'Europe/Copenhagen', 'America/New_York']) {
      const run = Bun.spawn(['bun', '-e', script], { env: { ...process.env, TZ } })
      expect((await new Response(run.stdout).text()).trim()).toBe(
        '2026-05-26T00:30:00.000Z,2026-05-26T00:30:00.000Z,2026-05-26T00:00:00.000Z,2026-05-26T00:00:00.000Z,2026-05-26T00:00:00.000Z',
      )
    }
  })

  test.each(['dateModified', 'modified', 'updated'])('%s is the modified date in every output', async (key) => {
    const files = posts({ 'content/posts/one.md': post('Body', `${key}: 2026-02-03\n`) })
    await withSite(files, async (site) => {
      await site.build()
      expect(await site.dist('insights/one/index.html')).toContain('modified_time" content="2026-02-03T00:00:00.000Z"')
      expect(await site.dist('sitemap.xml')).toContain('<lastmod>2026-02-03T00:00:00.000Z</lastmod>')
    })
  })

  test('the posts index sorts by date and emits a valid datetime', async () => {
    const files = posts({
      'content/posts/old.md': post('Body', '', 'May 5, 2020', 'Old'),
      'content/posts/new.md': post('Body', '', '2026-01-02', 'New'),
    })
    await withSite(files, async (site) => {
      await site.build()
      const index = await site.dist('insights/index.html')
      expect(index.indexOf('>New<')).toBeLessThan(index.indexOf('>Old<'))
      expect(index).toContain('<time datetime="2020-05-05">May 5, 2020</time>')
      expect(index).toContain('<time datetime="2026-01-02">2026-01-02</time>')
    })
  })
})

test('the RSS feed drops characters XML forbids', async () => {
  const files = posts({
    'content/posts/one.md': post('Body', '', '2026-01-02', '"Line\\vone\\u0000 \\U0001F600"'),
  })
  await withSite(files, async (site) => {
    await site.build()
    expect(await site.dist('feed.xml')).toContain('<title>Lineone \u{1f600}</title>')
  })
})

describe('tag links', () => {
  test('only tags with a page become links', async () => {
    const files = {
      ...posts({
        'content/posts/one.md': post('Body', 'tags: [Shared]\n'),
        'content/posts/wip.md': post('Body', 'draft: true\ntags: [Shared, Launch]\n', '2026-01-02', 'Wip'),
      }),
      ...boats('tags: [Shared, "R&D", Own]\n'),
      'src/pages/tags/own.html': '<h1>Own</h1>',
    }
    await withSite(files, async (site) => {
      await site.build()
      const shared = '<a href="/tags/shared/">Shared</a>'
      expect(await site.dist('fleet/solo/index.html')).toContain(
        `<p>${shared} R&amp;D <a href="/tags/own/">Own</a></p>`,
      )
      const routes = await compileContentFrom({ rootDir: site.dir, includeDrafts: true })
      expect(routes.find((route) => route.draft)?.body).toContain(`<p>${shared} Launch</p>`)
    })
  })

  test('an unlisted post does not count', async () => {
    const files = posts({
      'src/templates/post.html': `<head><SEO title="{{title}}" unlisted /></head>${POST_TEMPLATE}`,
      'content/posts/one.md': post('Body', 'tags: [Snow]\n'),
    })
    await withSite(files, async (site) => {
      await site.build()
      expect(await site.dist('insights/one/index.html')).toContain('<p>Snow</p>')
    })
  })
})

describe('a component error in a post', () => {
  const template = '<article>\n\n\n\n\n\n<h1>{{title}}</h1>\n{{body}}\n</article>'
  const frontMatter = post('').split('\n').length - 2

  test.each([
    ['Text\n\n- a\n- b\n\n<Nope />', 6, undefined],
    ['Text `<Nope />`\n\n```\n<Nope />\n```\n<Nope />', 6, undefined],
    ['<Tip title="a" />\n\n\n\n<Tip\n  title="b"\n  size="1" />', 5, undefined],
    ['Text\n\n<Tip title="a">\n<Nope />\n</Tip>', 4, 3],
  ])('names the line of the post: %s', async (body, line, frame) => {
    const files = posts({
      'src/templates/post.html': template,
      'src/components/Tip.html': '<!-- @attr title Title -->\n<b title="{{title}}">{{slot}}</b>',
      'content/posts/one.md': post(body),
    })
    await withSite(files, async (site) => {
      const error = await site.build().catch((err: unknown) => err)
      expect(error).toMatchObject({ file: 'content/posts/one.md', line: frontMatter + line })
      const frames = frame ? [{ file: 'content/posts/one.md', line: frontMatter + frame, label: '<Tip />' }] : []
      expect(error).toMatchObject({ frames })
    })
  })

  test('names no line when the template holds the component', async () => {
    for (const body of ['Text', 'Text `<Nope />`']) {
      const files = posts({
        'src/templates/post.html': `${template}<Nope />`,
        'content/posts/one.md': post(body),
      })
      await withSite(files, async (site) => {
        const error = await site.build().catch((err: unknown) => err)
        expect(error).toMatchObject({
          message: 'Unknown component <Nope />',
          file: 'content/posts/one.md',
        })
        expect(error).toHaveProperty('line', undefined)
      })
    }
  })
})
