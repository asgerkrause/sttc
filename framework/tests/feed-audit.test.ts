import { expect, test } from 'bun:test'
import { chmod, link, mkdir, rm, symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { auditPublication } from '../build/discovery-audit'
import { buildForDiscovery } from '../build/index'
import { withSite } from './site'

const origin = 'https://fixture.test'
const post = (body: string, day: number, extra = '') =>
  `---\ntitle: News ${day}\ndescription: A & B\ndate: 2026-03-0${day}\ntags: [Craft]\n${extra}---\n${body}\n`
const files = {
  'src/components/Section.html': '<section>{{slot}}</section>',
  'src/components/Note.html': '<p hidden>{{slot}}</p>',
  'src/templates/post.html':
    '<head>{#if unlisted}<SEO unlisted />{:else}<SEO />{/if}</head><article>{{body}}</article>',
  'content/posts/new.md': post('`<Note>Example</Note>`\n\n<Note>SECRET</Note>', 2),
  'content/posts/old.md': post('**Earlier**', 1),
  'content/posts/draft.md': post('Draft', 3, 'draft: true\n'),
  'content/posts/unlisted.md': post('Unlisted', 4, 'unlisted: true\n'),
}

async function checked(rootDir: string) {
  const publication = await buildForDiscovery({ rootDir, logger: { log() {}, warn() {} } }, (source) => source)
  expect(auditPublication(publication)).toEqual([])
  return () => auditPublication(publication)
}

test.each([false, true])('both feeds and route copies follow the final shell, hidden=%s', async (hidden) => {
  await withSite(files, async (site) => {
    if (hidden)
      await site.write({
        'src/shell.html': (await Bun.file(join(site.dir, 'src/shell.html')).text()).replace('<main>', '<main hidden>'),
      })
    const compare = await checked(site.dir)
    const items = ['new', 'old'].map((slug, i) => {
      const url = origin + '/insights/' + slug + '/'
      return {
        id: url,
        url,
        title: 'News ' + (2 - i),
        content_text: i ? '**Earlier**\n' : hidden ? '' : '`<Note>Example</Note>`',
        summary: 'A & B',
        date_published: `2026-03-0${2 - i}T00:00:00.000Z`,
        tags: ['Craft'],
      }
    })
    const json = JSON.stringify(
      {
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Fixture',
        home_page_url: origin,
        feed_url: origin + '/feed.json',
        description: 'A small site for renderer tests.',
        language: 'en',
        items,
      },
      null,
      2,
    )
    expect(await site.dist('feed.json')).toBe(json)
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Fixture</title>
    <link>https://fixture.test</link>
    <description>A small site for renderer tests.</description>
    <language>en</language>
${items
  .map(
    ({ title, url }, i) => `    <item>
      <title>${title}</title>
      <link>${url}</link>
      <guid>${url}</guid>
      <pubDate>${i ? 'Sun, 01' : 'Mon, 02'} Mar 2026 00:00:00 GMT</pubDate>
      <description>A &amp; B</description>
    </item>`,
  )
  .join('\n')}
  </channel>
</rss>
`
    expect(await site.dist('feed.xml')).toBe(rss)
    for (const [name, bytes] of [
      ['feed.xml', rss],
      ['feed.json', json],
    ]) {
      const path = join(site.dir, 'dist', name)
      const entries = name === 'feed.xml' ? /    <item>[\s\S]*?<\/item>/g : /    \{[\s\S]*?\n    \}/g
      const matches = bytes.match(entries) ?? []
      expect(matches).toHaveLength(2)
      const reversed = bytes.replace(entries, () => matches.pop() ?? '')
      for (const value of [reversed, bytes + ' ', 'SECRET{', bytes.replace('News 2', 'SECRET')]) {
        await writeFile(path, value)
        expect(compare()).toMatchObject([{ file: 'dist/' + name, route: '/', severity: 'error' }])
      }
      await rm(path)
      expect(compare()).toHaveLength(1)
      await writeFile(path + '.copy', bytes)
      await symlink(path + '.copy', path)
      expect(compare()).toHaveLength(1)
      await rm(path)
      await link(path + '.copy', path)
      expect(compare()).toHaveLength(1)
      await rm(path)
      await writeFile(path, bytes)
    }
    const paths = ['insights/new/index.md', 'routes/insights/new.md', 'llms-full.txt', 'feed.json']
    for (const file of paths) {
      const text = await site.dist(file)
      expect(text).not.toContain('SECRET')
      await site.write({
        ['dist/' + file]:
          file === 'feed.json'
            ? text.replace('"content_text": "', '"content_text": "SECRET')
            : file === 'llms-full.txt'
              ? text.replace(
                  'URL: https://fixture.test/insights/new/',
                  'URL: https://fixture.test/insights/new/\nSECRET',
                )
              : text + 'SECRET',
      })
    }
    const findings = compare()
    expect(JSON.stringify(findings)).not.toContain('SECRET')
    expect(findings.map((f) => f.file).sort()).toEqual(paths.map((file) => 'dist/' + file).sort())
  })
})

test('no posts allow route directories but reject files, unrelated directories and dangling links', async () => {
  await withSite({ 'src/pages/feed.xml/child.html': '<p>Child</p>' }, async (site) => {
    const compare = await checked(site.dir)
    const path = join(site.dir, 'dist/feed.json')
    await mkdir(path)
    expect(compare()).toHaveLength(1)
    await rm(path, { recursive: true })
    await symlink('missing', path)
    expect(compare()).toHaveLength(1)
    await rm(path)
    await writeFile(path, '{}')
    expect(compare()).toHaveLength(1)
  })
})

test('image planning retains normalized post images in the final feed', async () => {
  await withSite(
    {
      ...files,
      'src/pages/index.html': '<Image src="pic" alt="Example" max="640" />',
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/images/pic.png': Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
      'content/posts/new.md': post('<Note>SECRET</Note>\n\n![After.](/src/images/pic.png)', 2),
    },
    async (site) => {
      await checked(site.dir)
      const feed = await site.dist('feed.json')
      expect(feed).toContain('![After.](/assets/images/pic.webp)')
      expect(feed).not.toContain('SECRET')
    },
  )
})

test('discovery rejects multiply linked publications even when the bytes match', async () => {
  await withSite({}, async (site) => {
    const compare = await checked(site.dir)
    const alias = join(site.dir, 'alias')
    for (const file of [
      'index.html',
      'index.md',
      'routes/index.md',
      'routes/index.json',
      'llms.txt',
      'llms-full.txt',
      'site.manifest.json',
      'site.jsonld',
      'sitemap.xml',
    ]) {
      await link(join(site.dir, 'dist', file), alias)
      expect(compare().map((finding) => finding.file)).toContain('dist/' + file)
      await rm(alias)
    }
    expect(compare()).toEqual([])
  })
})

const excluded = { 'src/pages/index.html': '<head><SEO unlisted /></head><h1>Hidden</h1>' }

test('an all-excluded site requires a readable empty sitemap', async () => {
  await withSite(excluded, async (site) => {
    const compare = await checked(site.dir)
    const file = 'dist/sitemap.xml'
    const path = join(site.dir, file)
    const alias = join(site.dir, 'alias')
    const empty = await site.dist('sitemap.xml')
    expect(empty).toMatch(/<urlset[^>]*>\s*<\/urlset>/)
    const invalid = () =>
      expect(compare()).toContainEqual(
        expect.objectContaining({ file, route: '/', message: 'Missing, unsafe or invalid sitemap' }),
      )
    await writeFile(path, empty.replace('</urlset>', '<url><loc>https://fixture.test/</loc></url></urlset>'))
    expect(compare()).toContainEqual(expect.objectContaining({ file, message: 'Incorrect public membership' }))
    await link(path, alias)
    invalid()
    await rm(path)
    await symlink(alias, path)
    invalid()
    await rm(path)
    invalid()
    await mkdir(path)
    invalid()
    await rm(path, { recursive: true })
    for (const text of ['', 'SECRET', empty.replace('</urlset>', '<url></url></urlset>')]) {
      await writeFile(path, text)
      invalid()
    }
    await writeFile(path, empty)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await chmod(path, 0)
      invalid()
      await chmod(path, 0o600)
    }
    expect(compare()).toEqual([])
  })
})

test('all aggregate files are required even when no routes are listed', async () => {
  await withSite(excluded, async (site) => {
    const compare = await checked(site.dir)
    const files = ['llms.txt', 'llms-full.txt', 'site.manifest.json', 'site.jsonld', 'sitemap.xml']
    for (const file of files) await rm(join(site.dir, 'dist', file))
    const reported = compare().map((finding) => finding.file)
    for (const file of files) expect(reported).toContain('dist/' + file)
  })
})
