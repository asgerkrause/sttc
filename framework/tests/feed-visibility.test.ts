import { expect, test } from 'bun:test'
import { withSite } from './site'

const note = 'src/components/Note.html'
const hidden = '<div hidden>{{slot}}</div>'
const template =
  '<head>{#if unlisted}<SEO unlisted />{:else}<SEO />{/if}</head><article><h1>Template chrome</h1>{{body}}</article>'
const files = {
  'src/components/Section.html': '<section>{{slot}}</section>',
  'src/templates/post.html': template,
  [note]: hidden,
}

function post(body: string, extra = '', date = '2026-03-01') {
  return `---\ntitle: Story ${date}\ndescription: News\ndate: ${date}\ntags: [Craft]\n${extra}---\n${body}\n`
}

const ordinary =
  'A  **bold** word.\n\n<p hidden>Literal markup</p>\n\n`<Note>Inline</Note>`\n\n```html\n<Note>Example</Note>\n```'

test('ordinary Markdown and escaped examples keep their bytes, dates and public inventory', async () => {
  await withSite(
    {
      ...files,
      'content/posts/story.md': post(ordinary),
      'content/posts/older.md': post('Earlier', '', '2026-02-01'),
      'content/posts/draft.md': post('Draft', 'draft: true\n'),
      'content/posts/private.md': post('Unlisted', 'unlisted: true\n'),
    },
    async (site) => {
      await site.build()
      const feed = await site.dist('feed.json')
      expect(feed).toContain(JSON.stringify(ordinary + '\n'))
      expect(JSON.parse(feed)).toMatchObject({
        version: 'https://jsonfeed.org/version/1.1',
        items: [
          {
            id: 'https://fixture.test/insights/story/',
            url: 'https://fixture.test/insights/story/',
            date_published: '2026-03-01T00:00:00.000Z',
            tags: ['Craft'],
            summary: 'News',
          },
          { url: 'https://fixture.test/insights/older/' },
        ],
      })
      for (const output of [feed, await site.dist('feed.xml')]) expect(output).not.toMatch(/insights\/(draft|private)/)
    },
  )
})

test('only rendered omissions disappear from the post body, including nested slots', async () => {
  const body = `${ordinary}

<Note>COMPHIDDEN</Note>

<Panel><Note>NESTED</Note><span hidden><b>DESCENDANT</b></span><dialog>CLOSED</dialog><div data-snz-no-markdown>OPTEDOUT</div></Panel>

![After.](/src/images/pic.png)`
  await withSite(
    {
      ...files,
      'src/components/Panel.html':
        '<aside>{{slot}}<details><summary>More</summary>Answer</details><p hidden="until-found">Searchable</p><dialog open>Open</dialog><p aria-hidden="true" inert>Visible</p></aside>',
      'content/posts/story.md': post(body),
      'src/images/pic.png': Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    },
    async (site) => {
      await site.build()
      const page = await site.dist('insights/story/index.html')
      expect(page).toContain('&lt;p hidden&gt;Literal markup&lt;/p&gt;')
      expect(page).toContain('<div hidden>COMPHIDDEN</div>')
      const feed = await site.dist('feed.json')
      expect(feed).not.toMatch(/COMPHIDDEN|NESTED|DESCENDANT|CLOSED|OPTEDOUT|Template chrome/)
      for (const visible of [
        'bold',
        'Literal markup',
        '<Note>Inline</Note>',
        '<Note>Example</Note>',
        'Answer',
        'Searchable',
        'Open',
        'Visible',
        '![After.](/assets/images/pic.webp)',
      ])
        expect(feed).toContain(visible)
    },
  )
})

test('component edits and recovery match a clean feed and leave RSS unchanged', async () => {
  const initial = { ...files, 'content/posts/story.md': post('Before.\n\n<Note>Changed</Note>') }
  await withSite(initial, async (site) => {
    await site.build()
    const clean = await site.dist('feed.json')
    const rss = await site.dist('feed.xml')
    expect(clean).not.toContain('Changed')
    const visible = { [note]: '<div>{{slot}}</div>' }
    await site.write(visible)
    await site.build()
    const edited = await site.dist('feed.json')
    expect(edited).toContain(JSON.stringify('Before.\n\n<Note>Changed</Note>\n'))
    await withSite({ ...initial, ...visible }, async (fresh) => {
      await fresh.build()
      expect(edited).toBe(await fresh.dist('feed.json'))
    })
    await site.write({ [note]: '<Missing />' })
    await expect(site.build()).rejects.toThrow()
    expect(await site.dist('feed.json')).toBe(edited)
    await site.write({ [note]: hidden })
    await site.build()
    expect(await site.dist('feed.json')).toBe(clean)
    expect(await site.dist('feed.xml')).toBe(rss)
  })
})
