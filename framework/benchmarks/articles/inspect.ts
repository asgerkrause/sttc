import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser } from 'playwright-core'
import { preview } from '../marketing/sites/run'
import { posts, revised, site, target } from './site'

export const outputs = { article: target.path + 'index.html', index: '/insights/index.html', feed: '/feed.json' }

export function check(dist: string, edited: boolean) {
  const expected = posts.map((post) => (edited && post === target ? { ...post, title: revised } : post))
  const read = (file: string) => readFileSync(join(dist, file), 'utf8')
  function page(path: string, title: string, description: string) {
    const html = read(path + 'index.html')
    assert.equal(html.match(/<title[^>]*>([^<]*)<\/title>/)?.[1], title, path + ' title')
    assert.equal(html.match(/<h1[^>]*>([^<]*)<\/h1>/)?.[1], title, path + ' heading')
    assert.ok(html.includes('name="description" content="' + description + '"'), path + ' description')
    assert.ok(html.includes('rel="canonical" href="' + site.url + path + '"'), path + ' canonical')
    return html
  }
  for (const { path, title, description, date, body } of expected) {
    const html = page(path, title, description)
    assert.ok(html.includes(`<time datetime="${date}">${date}</time>`), path + ' date')
    const paragraph = body.split('\n')[0].replace(/\*\*(.+)\*\*/, '<strong>$1</strong>')
    assert.ok(html.includes('<p>' + paragraph + '</p>'), path + ' Markdown')
    assert.ok(html.includes('<a href="/insights/">All watches</a>'), path + ' return link')
  }
  const index = page('/insights/', 'Watches', site.description)
  assert.deepEqual(
    Array.from(index.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g), (m) => [m[1], m[2]]),
    expected.map((post) => [post.path, post.title]),
    'index links',
  )
  const feed: unknown = JSON.parse(read(outputs.feed))
  assert.deepEqual(
    feed,
    {
      version: 'https://jsonfeed.org/version/1.1',
      title: site.name,
      home_page_url: site.url,
      feed_url: site.url + outputs.feed,
      description: site.description,
      language: site.locale,
      items: expected.map(({ path, title, date, body, description }) => ({
        id: site.url + path,
        url: site.url + path,
        title,
        content_text: body,
        summary: description,
        date_published: new Date(date).toISOString(),
        tags: [],
      })),
    },
    'feed items',
  )
}

export function inventory(dist: string) {
  let bytes = 0
  const hash = new Bun.CryptoHasher('sha256')
  const paths = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dist.length + 1))
    .sort()
  for (const path of paths) {
    const file = readFileSync(join(dist, path))
    bytes += file.length
    hash.update(JSON.stringify([path, file.length])).update(file)
  }
  return { files: paths.length, bytes, sha256: hash.digest('hex') }
}

export async function inspect(browser: Browser, dir: string, edited: boolean) {
  const server = preview(join(dir, 'dist'))
  const origin = server.url.origin
  const title = edited ? revised : target.title
  const captures = []
  try {
    for (const width of [390, 1440]) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        isMobile: width === 390,
        serviceWorkers: 'block',
      })
      page.setDefaultTimeout(5000)
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      )
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      page.on('requestfailed', (request) => errors.push(request.url()))
      page.on('response', (response) => {
        if (!response.ok()) errors.push(response.url())
      })
      await page.goto(origin + '/insights/')
      for (const view of ['index', 'article']) {
        const heading = page.getByRole('heading', { level: 1 })
        assert.equal(await heading.innerText(), view === 'index' ? 'Watches' : title)
        assert.ok(await heading.isVisible())
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        const link = page.getByRole('link', { name: view === 'index' ? title : 'All watches', exact: true })
        await link.scrollIntoViewIfNeeded()
        const image = [edited ? 'edited' : 'initial', width, view].join('-') + '.png'
        await page.screenshot({ path: join(dir, image) })
        const bytes = await page.evaluate(() =>
          ['navigation', 'resource'].flatMap((type) =>
            performance
              .getEntriesByType(type)
              .filter((entry) => entry instanceof PerformanceResourceTiming)
              .map((entry) => ({ url: new URL(entry.name).pathname, bytes: entry.encodedBodySize })),
          ),
        )
        captures.push({ image, bytes })
        if (view === 'index') {
          assert.equal(await page.locator('ol a').count(), posts.length)
          await link.click()
          await page.waitForURL(origin + target.path)
        } else {
          assert.equal(await page.title(), title)
          assert.ok(await page.locator('article strong').isVisible())
          await link.click()
          await page.waitForURL(origin + '/insights/')
        }
      }
      assert.deepEqual(errors, [])
      await page.close()
    }
    return captures
  } finally {
    await server.stop(true)
  }
}
