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

const dataPost = {
  ...files,
  'src/components/Data.html':
    '<script type="application/json" data-snz>{"value":"ONLYONPAGE"}</script><div><p>{{value}}</p><div hidden>OMIT</div></div>',
  'content/posts/story.md': post('Before\n\n<Data />\n\nAfter'),
}

test('a skipped or discarded body never runs components for the feed', async () => {
  await withSite(
    {
      ...dataPost,
      'src/components/Drop.html': '<p>Preview</p>',
      'content/posts/skipped.md': post('<Missing />', '', '2026-03-02'),
    },
    async (site) => {
      for (const layout of ['{#if full}{{body}}{:else}Preview{/if}', '<Drop>{{body}}</Drop>']) {
        await site.write({ 'src/templates/post.html': `<article>${layout}</article>` })
        await site.build()
        expect(await site.dist('insights/story/index.html')).not.toContain('ONLYONPAGE')
        expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
          items: [{ content_text: '' }, { content_text: '' }],
        })
      }
      await site.write({ 'src/templates/post.html': '<article>{{body}}</article>' })
      await expect(site.build()).rejects.toMatchObject({ file: 'content/posts/skipped.md', line: 7 })
    },
  )
})

test.each([
  '<Note>{{body}}</Note>',
  '<dialog><section>{{body}}</section></dialog>',
  '<div data-snz-no-markdown>{{body}}</div>',
  '<template>{{body}}</template>',
  '<!-- {{body}} -->',
])('the feed respects the post template around %s', async (layout) => {
  await withSite({ ...dataPost, 'src/templates/post.html': template.replace('{{body}}', layout) }, async (site) => {
    await site.build()
    expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: '' }] })
  })
})

test('a repeated body contributes one visible copy without the template or internal marks', async () => {
  await withSite(
    {
      ...dataPost,
      'src/templates/post.html': template.replace('{{body}}', '<Copies><slot name="story">{{body}}</slot></Copies>'),
      'src/components/Copies.html':
        '<dialog>{{slot:story}}</dialog><details><summary>More</summary>{{slot:story}}</details><div hidden="until-found">{{slot:story}}</div>',
    },
    async (site) => {
      await site.build()
      const page = await site.dist('insights/story/index.html')
      expect(page.match(/ONLYONPAGE/g)).toHaveLength(3)
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: 'Before\n\nONLYONPAGE\n\nAfter' }],
      })
      for await (const path of new Bun.Glob('**/*').scan(site.dir + '/dist')) {
        expect(await site.dist(path)).not.toMatch(/sttc-[\da-f-]{36}-(?:line|slot)/)
      }
    },
  )
})

test('a body in a text element stays literal and excludes adjacent template text', async () => {
  await withSite(
    {
      ...files,
      'src/templates/post.html': '<textarea>Prefix{{body}}Suffix</textarea>',
      'content/posts/story.md': post('<Note>Example</Note>'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.md')).toContain('Prefix<div hidden>Example</div>Suffix')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: '<div hidden>Example</div>' }],
      })
    },
  )
})

test('a block that implicitly closes a hidden paragraph stays visible without the hidden prefix', async () => {
  await withSite(
    {
      ...files,
      'src/components/Inline.html': '<span>{{slot}}</span>',
      'src/templates/post.html': '<article><p hidden>{{body}}</article>',
      'content/posts/story.md': post('<Inline>OMIT</Inline>\n\nVisible'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.md')).toBe('Visible\n')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: 'Visible' }] })
    },
  )
})

test('a discarded or attribute-only slot cannot return through the source Markdown', async () => {
  await withSite(
    {
      ...files,
      'src/components/Panel.html': '<aside>{{slot}}{#if full}{{slot:extra}}{/if}</aside>',
      'src/components/Field.html': '<input type="hidden" value="{{slot}}">',
      'content/posts/story.md': post('<Panel>Visible<slot name="extra"><Note>UNUSED</Note></slot></Panel>'),
      'content/posts/field.md': post('Article\n\n<Field>UNUSED</Field>', '', '2026-02-01'),
      'content/posts/replaced.md': post(
        '<Panel full><slot name="extra">UNUSED</slot><slot name="extra">Replacement</slot></Panel>',
        '',
        '2026-01-01',
      ),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: 'Visible' }, { content_text: 'Article' }, { content_text: 'Replacement' }],
      })
    },
  )
})

test('omissions outside the post leave a visible body byte-for-byte intact', async () => {
  const body = 'Two  spaces.\n\n<Visible>Unchanged</Visible>   '
  await withSite(
    {
      ...files,
      'src/components/Visible.html': '<p>{{slot}}</p>',
      'src/components/Drop.html': '<p>Chrome</p>',
      'src/templates/post.html': '<Drop>Discarded</Drop><dialog>Hidden</dialog><Section>{{body}}</Section>{{body}}',
      'content/posts/story.md': post(body),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('<p>Unchanged</p></section>')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: body + '\n' }] })
    },
  )
})

test('visible captions survive conversion beside hidden content, including tables with no visible rows', async () => {
  await withSite(
    {
      ...files,
      'src/components/Prices.html': '<table><caption>{{slot}}</caption><tr><td>€5</td></tr></table>',
      'src/components/Empty.html': '<table><caption>More plans</caption><tr hidden><td>OLD</td></tr></table>',
      'content/posts/story.md': post('<Prices>Annual plan</Prices>\n\n<Note>OMIT</Note>\n\n<Empty />'),
    },
    async (site) => {
      await site.build()
      const feed = await site.dist('feed.json')
      for (const output of [feed, await site.dist('insights/story/index.md')]) {
        expect(output).toContain('Annual plan')
        expect(output).toContain('| €5 |')
        expect(output).toContain('More plans')
        expect(output).not.toMatch(/OMIT|OLD/)
      }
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

const examples = {
  ...files,
  'src/components/Label.html': '<span>{{slot}}</span>',
  'src/components/Frame.html': '<p>Chrome{{text}}Footer</p>',
  'src/components/Lower.html': '<pre>{{slot | lower}}</pre>',
  'content/posts/story.md': post('Intro\n\n<Label>Example</Label>\n\nOutro'),
}

test.each(['title', 'description'])('body bindings in SEO %s publish clean, repeatable output', async (field) => {
  const layout = `<head><SEO ${field}="{{body}}" /></head><article>{{body}}</article>`
  await withSite({ ...examples, 'src/templates/post.html': layout }, async (site) => {
    const build = async () => {
      await site.build()
      const tree = new Map<string, string>()
      for await (const path of new Bun.Glob('**/*').scan(site.dir + '/dist')) {
        const output = await site.dist(path)
        expect(output).not.toMatch(/sttc-[\da-f-]{36}-(?:line|slot)/)
        tree.set(path, output)
      }
      return tree
    }
    const before = await build()
    expect(before.get('insights/story/index.html')).toContain('&lt;Label&gt;Example&lt;/Label&gt;')
    expect(await build()).toEqual(before)
    await site.write({ 'src/templates/post.html': layout.replace('<article>{{body}}</article>', 'Preview') })
    const after = await build()
    expect(JSON.parse(after.get('feed.json') ?? '')).toMatchObject({ items: [{ content_text: '' }] })
  })
})

const escaped = '<p>Intro</p>\n<Label>Example</Label>\n<p>Outro</p>'

test.each([
  ['<Frame text="{{body}}" />', escaped],
  ['<Lower>{{body}}</Lower>', escaped.toLowerCase()],
  ['<Lower>Before{{body}}After</Lower>', escaped.toLowerCase()],
  ['<Frame text="Before{{body}}After" />', escaped],
  ['<Frame text="{{body}} and {{body}}" />', escaped],
  ['<Relay text="{{body}}" />', escaped.toLowerCase()],
  ['<Slug>{{body}}</Slug>', 'p-intro-p-label-example-label-p-outro-p'],
  ['<Slug>Before {{body}} After</Slug>', 'p-intro-p-label-example-label-p-outro-p'],
  ['<aside hidden>{{body}}</aside>{{body | lower}}', escaped.toLowerCase()],
  ['<Discard text="{{body}}" /><Lower>{{body}}</Lower><Frame text="{{body}}" />', escaped.toLowerCase()],
  ['<input type="hidden" value="{{body}}">', ''],
  ['<Hidden text="{{body}}" />', ''],
  ['<dialog><Lower>{{body}}</Lower></dialog>', ''],
  ['<Discard text="{{body}}" />', ''],
  ['<aside hidden><Lower>{{body}}</Lower></aside><Hidden text="{{body}}" />', ''],
])('the feed follows visible escaped text through %s', async (layout, expected) => {
  await withSite(
    {
      ...examples,
      'src/components/Relay.html': '<Frame text="{{text | lower}}" />',
      'src/components/Slug.html': '<p>{{slot | slug}}</p>',
      'src/components/Hidden.html': '<input type="hidden" value="{{text}}">',
      'src/components/Discard.html': '<div>Chrome</div>',
      'src/templates/post.html': layout,
    },
    async (site) => {
      await site.build()
      const feed = await site.dist('feed.json')
      expect(JSON.parse(feed)).toMatchObject({ items: [{ content_text: expected }] })
      expect(await site.dist('insights/story/index.html')).not.toMatch(/sttc-[\da-f-]{36}/)
    },
  )
})

test('a conditional component attribute only contributes when the page prints it', async () => {
  const visible = '<Flag yes label="Visible" />'
  await withSite(
    {
      ...files,
      'src/components/Flag.html': '<p>Public{#if yes} {{label}}{/if}</p>',
      'src/components/Proxy.html': '<Flag label="{{value}}" />',
      'content/posts/story.md': post('Before\n\n<Flag label="OMIT" />\n\nAfter'),
      'content/posts/shown.md': post(visible, '', '2026-02-01'),
      'content/posts/forwarded.md': post('<Proxy value="OMIT" />', '', '2026-01-01'),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [
          { content_text: 'Before\n\nPublic\n\nAfter' },
          { content_text: visible + '\n' },
          { content_text: 'Public' },
        ],
      })
    },
  )
})

test('filters never receive internal link marks and each aliases are template text', async () => {
  await withSite(
    {
      ...examples,
      'content/posts/story.md': post('[Foo](/)\n\n<Label>Hello</Label>'),
      'src/templates/post.html':
        '<head><SEO title="{{body | slug}}" /></head>' +
        '{#each tags as body}<p>{{body | lower}}</p>{/each}<aside hidden>{{body}}</aside>{{body | slug}}',
    },
    async (site) => {
      await site.build()
      const slug = 'p-a-href-foo-a-p-label-hello-label'
      expect(await site.dist('insights/story/index.html')).toContain(`<title data-snz-head>${slug}</title>`)
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: slug }] })
      for await (const path of new Bun.Glob('**/*').scan(site.dir + '/dist')) {
        expect(await site.dist(path)).not.toMatch(/sttc-[\da-f-]{36}-(?:line|slot)/)
      }
    },
  )
})
