import { expect, test } from 'bun:test'
import { createComposer, type ComposeInstance, type PostBody } from '../build/compose'
import { compileContentFrom } from '../build/content'
import { BuildError } from '../build/errors'
import { feedMarkdown } from '../build/markdown-output'
import { decodeEntities } from '../build/html'
import { render } from '../build/markdown'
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
const picture = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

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
      'src/images/pic.png': picture,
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

const offer = {
  ...files,
  'src/components/Offer.html': '<p>Annual plan</p><div hidden>OMIT</div>',
  'content/posts/story.md': post('<Offer />').replace('[Craft]', '[Offer]'),
}

test.each(['', ' hidden'])('an identical tag slug cannot replace the post in <article%s>', async (hidden) => {
  const layout = (alias: string) =>
    `{#each tags as ${alias}}<p>{{${alias} | slug}}</p>{/each}<article${hidden}>{{body}}</article>`
  await withSite({ ...offer, 'src/templates/post.html': layout('tag') }, async (site) => {
    await site.build()
    const html = await site.dist('insights/story/index.html')
    const markdown = await site.dist('insights/story/index.md')
    const feed = await site.dist('feed.json')
    expect(JSON.parse(feed)).toMatchObject({ items: [{ content_text: hidden ? '' : 'Annual plan' }] })
    await site.write({ 'src/templates/post.html': layout('body') })
    await site.build()
    expect(await site.dist('insights/story/index.html')).toBe(html)
    expect(await site.dist('insights/story/index.md')).toBe(markdown)
    expect(await site.dist('feed.json')).toBe(feed)
  })
})

test.each([
  '{#each tags as body}{#each tags as tag}{{body | slug}}{/each}{/each}',
  '{#each tags as tag}{#each tags as body}{#if body}{{body | slug}}{/if}{/each}{/each}',
  '{#each tags as body}{#each tags as body}{{body | slug}}{/each}{{body | slug}}{/each}',
])('nested aliases stay local to %s', async (loop) => {
  await withSite(
    { ...offer, 'src/templates/post.html': `<p>${loop}</p>{#each tags as tag}{{body}}{/each}` },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: 'Annual plan' }] })
    },
  )
})

test.each([
  ['<Wrapper>{{body}}</Wrapper>', 'slot'],
  ['<Wrapper text="{{body}}" />', 'text'],
])('component aliases cannot claim the escaped %s binding', async (layout, key) => {
  await withSite(
    {
      ...offer,
      'src/components/Wrapper.html':
        '<script type="application/json" data-snz>{"items":["Offer"]}</script>' +
        `<p>{#each items as ${key}}{#each items as child}{{${key} | slug}}{/each}{/each}</p>` +
        `<aside hidden>{{${key} | slug}}</aside>`,
      'src/templates/post.html': layout,
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.md')).toBe('offer\n')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: '' }] })
    },
  )
})

test.each([
  '{#each items as item, label}{#each items as child}{{label | slug}}{/each}{/each}',
  '{#each items as item}{#each items as child, label}{{label}}{/each}{/each}',
  '{#each items as label}{{label | lower}}{/each}',
])('an alias cannot count as printing a skipped attribute in %s', async (loop) => {
  await withSite(
    {
      ...files,
      'src/components/Flag.html':
        '<script type="application/json" data-snz>{"items":["0"]}</script>' +
        `<p>Public{#if yes} {{label}}{/if} ${loop}</p>`,
      'content/posts/story.md': post('<Flag label="0" />'),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: 'Public 0' }] })
    },
  )
})

test('a filtered body can print again after nested loops shadow its name', async () => {
  await withSite(
    {
      ...offer,
      'src/templates/post.html':
        '{#each tags as tag, body}{#each tags as body}{{body | slug}}{/each}{{body}}{/each}' +
        '<aside hidden>{{body}}</aside>{#each tags as tag}<pre>{{body | lower}}</pre>{/each}',
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: '<offer />' }] })
    },
  )
})

test('an empty loop skips the outer attribute without evaluating it or its components', async () => {
  await withSite(
    {
      ...files,
      'src/components/Empty.html':
        '<script type="application/json" data-snz>{"items":[]}</script>' +
        '<p>Public{#each items as item}{#if item}<Missing />{{label | unknown}}{/if}{/each}</p>',
      'content/posts/story.md': post('Before\n\n<Empty label="OMIT" />\n\nAfter'),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: 'Before\n\nPublic\n\nAfter' }],
      })
    },
  )
})

test('a skipped loop shadows only its own placeholders', async () => {
  const visible = '<Flag visible>Keep  this</Flag>'
  await withSite(
    {
      ...files,
      'src/components/Flag.html':
        '<script type="application/json" data-snz>{"items":["sample"]}</script>' +
        '<p>{#if visible}{{slot}}{:else}{#each items as visible, label}{{visible}} {{label}}{/each}{{label}}{/if}</p>',
      'content/posts/story.md': post(visible),
      'content/posts/label.md': post('<Flag visible label="OMIT">Shown</Flag>', '', '2026-02-01'),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: visible + '\n' }, { content_text: 'Shown' }],
      })
    },
  )
})

const imageSource = 'src="https://example.com/hero.jpg"'
const poster = `<img ${imageSource} alt="Poster: {{slot}}">`
const posterPost = {
  ...files,
  'src/components/Text.html': '{{slot}}',
  'src/components/Badge.html': '<span class="test">Badge</span>',
  'src/templates/post.html': '<Poster>{{body}}</Poster>',
  'content/posts/story.md': post('<Text>Annual plan</Text>'),
}

test.each([
  [poster, 'Annual plan'],
  [`<figure>${poster}<figcaption>Template caption</figcaption></figure>`, 'Annual plan'],
  [`<img title="Annual plan" ALT = '🌅 {{slot}} — 2026' ${imageSource}>`, 'Annual plan'],
  [`<img ${imageSource} title="{{slot | lower}}" alt="Annual plan {{slot}} {{slot}}">`, 'Annual plan'],
  [`<img ${imageSource} title="<Badge />" alt="Poster: {{slot}}">`, 'Annual plan'],
  [`<img ${imageSource} alt={{slot | slug}}>`, 'text-annual-plan-text'],
  [`<dialog>${poster}</dialog><aside hidden="until-found">${poster}</aside>`, 'Annual plan'],
])('the feed includes only the post text inside the image alt in %s', async (layout, expected) => {
  await withSite({ ...posterPost, 'src/components/Poster.html': layout }, async (site) => {
    await site.build()
    expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
    const markdown = await site.dist('insights/story/index.md')
    expect(markdown).toContain(expected)
    expect(markdown).toContain('https://example.com/hero.jpg')
    expect(await site.dist('routes/insights/story.md')).toBe(markdown)
    expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
  })
})

test('escaped image alternative text is decoded once after selecting the post range', async () => {
  await withSite(
    {
      ...posterPost,
      'src/templates/post.html': '<Poster text="{{body}}" />',
      'src/components/Poster.html': `<figure><img ${imageSource} alt="Plan &amp; {{text}} — 2026"></figure>`,
      'content/posts/story.md': post('<Text>A &amp;amp; B</Text>'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.md')).toContain('![Plan & <Text>A &amp; B</Text> — 2026]')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: '<Text>A &amp; B</Text>' }],
      })
    },
  )
})

test.each([
  poster.replace('<img ', '<img hidden '),
  poster.replace('<img ', '<img data-snz-no-markdown '),
  `<figure hidden>${poster}</figure>`,
  `<figure data-snz-no-markdown>${poster}</figure>`,
  `<dialog>${poster}</dialog>`,
  `<pre>${poster}</pre>`,
  `<code>${poster}</code>`,
  '<input type="hidden" value="{{slot}}">',
  '<img src="https://example.com/{{slot | slug}}.jpg" alt="Template">',
  `<img ${imageSource} title="{{slot}}" alt="Annual plan">`,
  `<img ${imageSource} data-alt="{{slot}}" alt="Annual plan">`,
  `<img ${imageSource} title='alt="{{slot}}"' alt="Annual plan">`,
  `<img ${imageSource} alt="Template" alt="{{slot}}">`,
  '<img alt="{{slot}}">',
])('undiscoverable alt and unrelated attributes stay out of the feed in %s', async (layout) => {
  await withSite({ ...posterPost, 'src/components/Poster.html': layout }, async (site) => {
    await site.build()
    expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: '' }] })
  })
})

const image = '<Image src="pic" alt="Poster: {{body}} — 2026" />'
const lowerImage = image.replace('{{body}}', '{{body | lower}}')
const articleText = '<Text>Annual plan</Text>'
const imagePost = {
  ...posterPost,
  'src/images/pic.png': picture,
  'src/components/Poster.html': image.replace('{{body}}', '{{slot}}'),
  'src/templates/post.html': image,
}

test.each([
  ['title="{{missing}}" ', '', '', 'Annual plan'],
  ['', ' class="a  b"', '', 'Annual plan'],
  [
    'class="a  b" title="{{missing}}" ',
    ' style="width:auto; color:{{missing}}"',
    '<pre>{{body | lower}}</pre>',
    'Annual plan',
  ],
  ['hidden ', ' title="{{missing}}"', '', ''],
  ['hidden title="{{missing}}" ', ' class="a  b"', '<pre>{{body | lower}}</pre>', '<copy label="annual plan" />'],
  ['data-snz-no-markdown ', ' title="{{missing}}"', '', ''],
])('image cleanup preserves quoted post ownership in <img %salt="…" %s>', async (before, after, fallback, expected) => {
  await withSite(
    {
      ...posterPost,
      'content/posts/story.md': post('<Copy label="Annual plan" />'),
      'src/components/Copy.html': '{{label}}',
      'src/components/Poster.html': `<img ${before}${imageSource} alt="Poster: {{slot}}"${after}>`,
      'src/templates/post.html': '<Poster>{{body}}</Poster>' + fallback,
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(expected)
      expect(await site.dist('insights/story/index.html')).toContain('alt="Poster: Annual plan"')
    },
  )
})

test.each([
  [
    `<Poster><img title="{{missing}}" ${imageSource} alt="Poster: {{body}}"></Poster>`,
    '{{slot}}',
    'Annual plan / Visible',
  ],
  [
    '<Poster>{{body}}</Poster>',
    '<Image sizes="{{missing}}" src="pic" alt="Poster: {{slot | lower}}" />',
    '<copy label="annual plan">visible</copy>',
  ],
])('image cleanup preserves nested and filtered inputs through %s', async (layout, frame, expected) => {
  await withSite(
    {
      ...imagePost,
      'content/posts/story.md': post('<Copy label="Annual plan">Visible</Copy>'),
      'src/components/Copy.html': '{{label}} / {{slot}}',
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/components/Poster.html': frame,
      'src/templates/post.html': layout,
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(expected)
      expect(await site.dist('insights/story/index.md')).toContain('Poster: ' + expected)
    },
  )
})

test.each(['posts/a-draft', 'posts/z-draft', 'projects/alternate'])(
  'a discarded %s sharing a slug leaves the published post intact',
  async (path) => {
    for (const [body, expected] of [
      ['Intro\n\n<Note>OMIT</Note>\n\nAfter', 'Intro\n\nAfter'],
      ['<Offer />', 'Annual plan'],
      [articleText, articleText + '\n'],
      ['<Note>OMIT</Note>', ''],
      ['Plain', 'Plain\n'],
    ]) {
      await withSite(
        {
          ...posterPost,
          'src/templates/post.html': '<article>{{body}}</article><footer>Template chrome</footer>',
          'src/components/Offer.html': '<p>Annual plan</p><div hidden>OMIT</div>',
          'content/posts/story.md': post(body),
          'content/collections.json': JSON.stringify([
            { name: 'projects', path: 'content/projects', template: 'project.html', route: 'insights/{slug}' },
          ]),
          'src/templates/project.html': '<aside>Project {{body}}</aside>',
        },
        async (site) => {
          const read = () =>
            Promise.all(
              ['feed.json', 'insights/story/index.html', 'insights/story/index.md'].map((file) => site.dist(file)),
            )
          await site.build()
          const published = await read()
          expect(JSON.parse(published[0]).items).toMatchObject([{ content_text: expected }])
          for (const draft of ['Draft', 'draft '.repeat(30)]) {
            await site.write({ ['content/' + path + '.md']: post(draft, 'slug: story\ndraft: true\n') })
            await site.build()
            expect(await read()).toEqual(published)
          }
          await expect(
            compileContentFrom({ rootDir: site.dir, includeDrafts: true, feedBodies: new Map() }),
          ).rejects.toThrow('Duplicate content route slug "/insights/story/"')
        },
      )
    }
  },
)

test.each([
  '<p>{{slot | lower}}</p>',
  `<img ${imageSource} alt="{{slot | lower}}">`,
  '<Image src="pic" alt="{{slot | lower}}" />',
])('mixed copies follow rendered order through %s', async (preview) => {
  const lower = '<text>annual plan</text>'
  const slug = 'text-annual-plan-text'
  await withSite(
    {
      ...imagePost,
      'src/templates/post.html': '<dialog>{{body}}</dialog><Frame text="{{body | slug}}">{{body}}</Frame>',
      'src/components/Preview.html': preview,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
    },
    async (site) => {
      for (const [first, second, expected, tail] of [
        ['{{slot}}', '{{slot | slug}}', lower, slug],
        ['{{slot | slug}}', '{{slot}}', slug, lower],
        ['{{slot}}', '{{text}}', lower, slug],
        ['{{text}}', '{{slot}}', slug, lower],
        ['{{slot}}', '{{slot}}', lower, lower],
      ]) {
        await site.write({ 'src/components/Frame.html': '<Preview>' + first + ' — ' + second + '</Preview>' })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(expected)
        expect(await site.dist('insights/story/index.md')).toContain(expected + ' — ' + tail)
      }
    },
  )
})

const framed = '<Frame text="{{body}} LABEL{{body | slug}}" />'

test.each([
  [framed, '<p>{{text | lower}}</p>'],
  ['<Frame>{{body}} LABEL{{body | slug}}</Frame>', '<pre>{{slot | lower}}</pre>'],
  [framed, `<img ${imageSource} alt="{{text | lower}}">`],
  [framed, '<Image src="pic" alt="{{text | lower}}" />'],
])('contextual casing preserves the first copy in %s through %s', async (layout, component) => {
  await withSite(
    {
      ...imagePost,
      'src/components/Frame.html': component,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
    },
    async (site) => {
      for (const label of ['ΤΙΤΛΟΣ:', 'ΤΙΤΛΟΣ: ', 'TITLE:']) {
        await site.write({ 'src/templates/post.html': layout.replace('LABEL', label) })
        await site.build()
        const expected = articleText.toLowerCase()
        expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
        expect(await site.dist('insights/story/index.md')).toContain(
          expected + ' ' + (label + 'text-annual-plan-text').toLowerCase(),
        )
      }
    },
  )
})

test.each([
  [image, articleText],
  ['<Poster>{{body}}</Poster>', articleText],
  [`<aside hidden>{{body}}</aside>${lowerImage}`, articleText.toLowerCase()],
  [`${lowerImage}<article>{{body}}</article>`, articleText.toLowerCase()],
  [`<article>{{body}}</article>${lowerImage}`, articleText + '\n'],
  [
    `<Image src="pic" sizes="${articleText}" alt="${articleText} {{body | lower}} {{body}}" />`,
    articleText.toLowerCase(),
  ],
  [`<Image src="pic" sizes="{{body}}" alt="${articleText}" />`, ''],
  [`<aside hidden>${image}</aside>`, ''],
  [`<dialog>${image}</dialog>`, ''],
  [`<figure data-snz-no-markdown>${image}</figure>`, ''],
])('the starter Image keeps only the first visible post text in %s', async (layout, expected) => {
  await withSite(
    {
      ...imagePost,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/templates/post.html': layout,
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      const page = await site.dist('insights/story/index.html')
      expect(page).toContain('<img src="/assets/images/pic.webp"')
      expect(page).not.toMatch(/sttc-[\da-f-]{36}/)
      const markdown = await site.dist('insights/story/index.md')
      expect(await site.dist('routes/insights/story.md')).toBe(markdown)
      expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
    },
  )
})

test('custom Image keeps escapes in the post separate from the template and its filters', async () => {
  await withSite(
    {
      ...imagePost,
      'src/components/Image.html': '<figure>{#if alt}{{imgMain}}{/if}<figcaption>{{alt | slug}}</figcaption></figure>',
      'content/posts/story.md': post('<Text>A &amp;amp; B &quot;©&quot;</Text>'),
    },
    async (site) => {
      await site.build()
      const html = await site.dist('insights/story/index.html')
      expect(html).toContain('alt="Poster: &lt;Text&gt;A &amp;amp; B &quot;©&quot;&lt;/Text&gt; — 2026"')
      expect(html).toContain('<figcaption>poster-text-a-amp-b-text-2026</figcaption>')
      expect(await site.dist('insights/story/index.md')).toContain('![Poster: <Text>A &amp; B "©"</Text> — 2026]')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: '<Text>A &amp; B "©"</Text>' }],
      })
    },
  )
})

test('a template entity can span a filtered copy without changing the next Image alt copy', async () => {
  await withSite(
    {
      ...imagePost,
      'src/components/Image.html': '<figure>{{imgMain}}</figure>',
      'src/components/Copy.html': 'Copy',
      'src/templates/post.html': '<Image src="pic" alt="&{{body | slug}}; {{body}}" />',
      'content/posts/story.md': post('<Copy />'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('alt="© &lt;Copy /&gt;"')
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: '<Copy />' }] })
    },
  )
})

test.each([
  [image, '<div hidden>{{imgMain}}</div><p>{{imgMain | lower}}</p>', '&lt;text&gt;annual plan&lt;/text&gt;'],
  [image, '<div hidden>{{imgMain}}</div><p>{{alt | lower}}</p>', articleText.toLowerCase()],
  ['<Image src="pic" alt="Template" imgMain="{{body}}" />', '<figure>{{imgMain}}</figure>', ''],
])('a custom Image follows the printed placeholder in %s with %s', async (layout, component, expected) => {
  await withSite(
    { ...imagePost, 'src/templates/post.html': layout, 'src/components/Image.html': component },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      expect(await site.dist('insights/story/index.html')).not.toMatch(/sttc-[\da-f-]{36}/)
    },
  )
})

test('a skipped Image cannot restore its alt through source Markdown', async () => {
  const visible = '<Image src="pic" alt="Keep" />'
  await withSite(
    {
      ...files,
      'src/images/pic.png': picture,
      'src/components/Image.html': '<figure>{#if alt}{{imgMain}}{:else}{{alt}}{/if}</figure>',
      'content/posts/story.md': post(`Before\n\n${visible}\n\nAfter`),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: `Before\n\n${visible}\n\nAfter\n` }],
      })
      await site.write({ 'src/components/Image.html': '<figure>{#if show}{{imgMain}}{:else}Preview{/if}</figure>' })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: 'Before\n\nPreview\n\nAfter' }],
      })
    },
  )
})

const article = '<article>{{body}}</article>'
const example = '<pre>{{body | lower}}</pre>'
const omittedNote = '<div><span hidden>{{slot}}</span></div>'
const noteSource = '<Note>Annual plan</Note>'
const noteExample = noteSource.toLowerCase()

test.each(['<Frame>{{body}}</Frame>{{body}}', '{{body}}<Frame>{{body}}</Frame>'])(
  'discarding an adjacent copy in %s keeps visible source intact',
  async (layout) => {
    await withSite(
      {
        ...files,
        'src/templates/post.html': layout,
        'src/components/Copy.html': '<p>Annual plan</p>',
        'src/components/Frame.html': '{#if active}{{slot}}{/if}',
        'content/posts/story.md': post('<Copy />'),
      },
      async (site) => {
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('<Copy />\n')
      },
    )
  },
)

const namedCopy = '{#if slot:copy}<article>{{slot:copy}}</article>{:else}<Unknown />{/if}'

test.each([
  ['<Frame><slot name="{{body | slug}}">{{body}}</slot></Frame>', namedCopy, 'Annual plan'],
  ['<Outer>{{body}}</Outer>', namedCopy, 'Annual plan'],
  ['<Post{{body | slug}}>{{body}}</Post{{body | slug}}>', '', 'Annual plan'],
  ['<Frame>{{body}}</Frame>', '<Post{{slot | slug}}>{{slot}}</Post{{slot | slug}}>', 'Annual plan'],
  ['<Frame {{body | slug}}="yes">{{body}}</Frame>', '{#if copy}{{slot}}{:else}<Unknown />{/if}', 'Annual plan'],
  ['<Frame>{{body}}</Frame>', '<Child style="--label:&{{slot | slug}};{{suffix}}">{{slot}}</Child>', 'Annual plan'],
  ['<Frame>{{body}}</Frame>', '<Child style="--label:&{{slot | slug}};">{{slot}}</Child>', 'Annual plan'],
  ['<Frame>{{body}}</Frame>', '<pre>{{slot | lower}}</pre>', '<copy />'],
  ['<Frame><slot name="{{body | slug}}">{{body}}</slot></Frame>', '{#if slot:copy}No preview{/if}', ''],
  ['{{body | lower}}', '', '<copy />'],
  ['<Frame copy="{{body | slug}}">{{body}}</Frame>', '{{slot}}', 'must be one of yes'],
  ['<Missing{{body | slug}}>{{body}}</Missing{{body | slug}}>', '', 'Unknown component <Missingcopy />'],
])('feed tracking preserves rendering and diagnostics for %s through %s', async (layout, frame, expected) => {
  await withSite(
    { ...files, 'src/templates/post.html': layout, 'content/posts/story.md': post('<Copy />') },
    async (site) => {
      const templates = new Map([
        ['Copy', '<p>Annual plan</p><div hidden>OMIT</div>'],
        ['Outer', '<Frame><slot name="{{slot | slug}}">{{slot}}</slot></Frame>'],
        ['Frame', frame],
        ['Postcopy', '<article>{{slot}}</article>'],
        ['Child', '<p>{{style}}</p><article>{{slot}}</article>'],
      ])
      const compose = async (feedBodies?: Map<string, PostBody>) => {
        const [route] = await compileContentFrom({ rootDir: site.dir, markLinks: true, feedBodies })
        const calls: ComposeInstance[] = []
        const composer = createComposer(
          templates,
          new Map([['Frame', { attrs: { copy: { enum: ['yes'] } } }]]),
          () => ({}),
          (call) => calls.push(call),
          undefined,
          undefined,
          { siteFile: site.dir + '/src/site.json' },
        )
        const body = feedBodies?.get(route.slug)
        try {
          const result = await composer.prepareRoute(route.body, {
            slug: route.slug,
            fileHint: route.source,
            post: body,
          })
          return { page: { input: route.body, calls, result }, feed: body && feedMarkdown(body, route.markdown) }
        } catch (error) {
          if (!(error instanceof BuildError)) throw error
          return { page: { input: route.body, calls, error: error.toPretty() }, feed: undefined }
        }
      }
      const clean = await compose()
      const tracked = await compose(new Map())
      expect(tracked.page).toEqual(clean.page)
      if (tracked.page.error) expect(tracked.page.error).toContain(expected)
      else expect(tracked.feed).toBe(expected)
    },
  )
})

test('an unlisted post with a computed SEO value has no tag link or feed item', async () => {
  await withSite(
    {
      ...files,
      'src/templates/post.html':
        '<head><SEO unlisted="{{body | slug}}" /></head><article>{{body}}{{tagsHtml}}</article>',
      'src/components/True.html': '<p>Annual plan</p>',
      'content/posts/story.md': post('<True />'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('<article><p>Annual plan</p>Craft</article>')
      expect(await Bun.file(site.dir + '/dist/feed.json').exists()).toBe(false)
    },
  )
})

test.each([
  ['Class', '  a    b  ', 'a b'],
  ['Style', '  top:0;left:1;  ', 'top:0; left:1'],
])('cleanup recognizes a generated %s attribute on native and component tags', async (name, value, expected) => {
  const attr = '{{slot | slug}}="' + value + '"'
  await withSite(
    {
      ...files,
      'src/templates/post.html': '<Frame>{{body}}</Frame>',
      ['src/components/' + name + '.html']: '<p>Annual plan</p><div hidden>OMIT</div>',
      'src/components/Frame.html': '<span ' + attr + '>Label</span><Child ' + attr + '>{{slot}}</Child>',
      'src/components/Child.html': '<b>{{' + name.toLowerCase() + '}}</b>{{slot}}',
      'content/posts/story.md': post('<' + name + ' />'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(
        '<span ' + name.toLowerCase() + '="' + expected + '">Label</span><b>' + expected + '</b><p>Annual plan</p>',
      )
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('Annual plan')
    },
  )
})

test.each([
  ['<Frame>{{body}}</Frame>', '{{slot | slug}}'],
  ['<Frame text="{{body | slug}}">{{body}}</Frame>', '{{text}}'],
])('style cleanup sees whole character references in %s', async (layout, input) => {
  const page = '<p>Annual plan</p><div hidden>OMIT</div>'
  await withSite(
    {
      ...files,
      'src/templates/post.html': layout,
      'src/components/Copy.html': page,
      'content/posts/story.md': post('<Copy />'),
      'src/components/Frame.html': '<Child style="--label:&' + input + ';{{suffix}}">{{slot}}</Child>',
      'src/components/Child.html': '{#if style}<aside>Early access</aside>{:else}<article>{{slot}}</article>{/if}',
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('<article>' + page + '</article>')
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('Annual plan')
    },
  )
})

test.each([
  ['--label:&{{slot | slug}};', '--label:☆', 'Annual plan'],
  ['--label:&{{slot | slug}};{{suffix}};color:red', 'color:red', 'Annual plan'],
  ['--label:&{{slot | slug}};;--other:&#42;;--name:{{slot | slug}}', '--label:☆; --other:*; --name:star', 'star'],
  ['--label:&{{slot | slug}};&amp;&{{slot | slug}};', '--label:☆&amp;☆', 'Annual plan'],
])('forwarding style "%s" retains only the post text outside shared references', async (style, printed, expected) => {
  await withSite(
    {
      ...files,
      'src/templates/post.html': '<Frame>{{body}}</Frame>',
      'src/components/Star.html': '<p>Annual plan</p><div hidden>OMIT</div>',
      'src/components/Frame.html': '<Child style="' + style + '">{{slot}}</Child>',
      'src/components/Child.html': '<p>{{style}}</p><article>{{slot}}</article>',
      'content/posts/story.md': post('<Star />'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(
        '<p>' + printed + '</p><article><p>Annual plan</p>',
      )
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(expected)
    },
  )
})

test.each([
  ['<Frame text="{{body}}" />', '{{text}}'],
  ['<Frame text="{{body | lower}}" />', '{{text}}'],
  ['<Frame>{{body}}</Frame>', '{{slot | lower}}'],
])('partial attribute cleanup keeps each post copy separate in %s', async (frame, input) => {
  const component = 'src/components/Frame.html'
  const visible = '<Copy>Annual plan</Copy>'
  await withSite(
    {
      ...files,
      'src/templates/post.html': frame + article,
      'src/components/Copy.html': '{{slot}}',
      'content/posts/story.md': post(visible),
      'content/posts/mixed.md': post('Intro\n\n' + visible + '\n\n' + noteSource, '', '2026-02-01'),
      'content/posts/hidden.md': post(noteSource, '', '2026-01-01'),
    },
    async (site) => {
      for (const attr of [
        'class="{{missing}}-' + input + '"',
        'class="' + input + '-{{missing}}"',
        'class="{{missing}} ' + input + '"',
        'style="--label:{{missing}}' + input + '"',
      ]) {
        const first = '<aside ' + attr + '>Promo</aside>'
        for (const markup of [first, first + '<aside ' + attr + '>Footer</aside>']) {
          await site.write({ [component]: markup })
          await site.build()
          expect(
            JSON.parse(await site.dist('feed.json')).items.map((item: { content_text: string }) => item.content_text),
          ).toEqual([visible + '\n', 'Intro\n\nAnnual plan', ''])
          expect(await site.dist('insights/story/index.html')).toContain('<article>Annual plan</article>')
        }
      }
    },
  )
})

test.each([
  ['class', 'Pre {{missing}}-{{text}} End', 'plan;Next offer</Copy>'],
  ['style', 'top:0;{{missing}}-{{text}};left:1', 'Next offer</Copy>'],
  ['style', '{{text}}-{{missing}};color:red;{{missing}}-{{text}}', '<Copy>Annual plan'],
])('forwarding a partially cleaned %s excludes template separators from %s', async (attr, value, expected) => {
  await withSite(
    {
      ...files,
      'src/templates/post.html': '<Frame text="{{body}}" />' + article,
      'src/components/Copy.html': '{{slot}}',
      'src/components/Frame.html': '<Child ' + attr + '="' + value + '" />',
      'src/components/Child.html': '<pre>{{' + attr + '}}</pre>',
      'content/posts/story.md': post('<Copy>Annual plan;Next offer</Copy>'),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(expected)
    },
  )
})

test('shell exclusions follow the route main for component posts and leave ordinary Markdown intact', async () => {
  const story = '<Data />'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article,
      'src/components/Data.html':
        '<script type="application/json" data-snz>{"value":"ONLYONPAGE"}</script><p>{{value}}</p><div hidden>OMIT</div>',
      'content/posts/story.md': post(story),
      'content/posts/plain.md': post(ordinary, '', '2026-02-01'),
    },
    async (site) => {
      const file = 'src/shell.html'
      const shell = await Bun.file(site.dir + '/' + file).text()
      const main = '<main></main>'
      for (const [markup, expected] of [
        ['<main hidden></main>', ''],
        ['<main data-snz-no-markdown></main>', ''],
        ['<div hidden><div>' + main + '</div></div>', ''],
        ['<div data-snz-no-markdown>' + main + '</div>', ''],
        ['<dialog>' + main + '</dialog>', ''],
        ['<main hidden>Preload</main>' + main, 'ONLYONPAGE'],
        ['<div hidden="until-found">' + main + '</div>', 'ONLYONPAGE'],
        ['<dialog open>' + main + '</dialog>', 'ONLYONPAGE'],
        ['<details>' + main + '</details>', 'ONLYONPAGE'],
        ['<div inert aria-hidden="true">' + main + '</div>', 'ONLYONPAGE'],
        ['<template><main hidden></main></template><!-- <div hidden> -->' + main, 'ONLYONPAGE'],
      ]) {
        await site.write({ [file]: shell.replace(main, markup) })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
          items: [{ content_text: expected }, { content_text: ordinary + '\n' }],
        })
        expect(await site.dist('insights/story/index.html')).toContain('<article><p>ONLYONPAGE</p>')
      }
    },
  )
})

test.each(['Link', 'a'])('raw slot gaps cannot supply an unset URL to %s', async (tag) => {
  const skip = '{#if active}{{slot}}{/if}'
  const loop = '<script type="application/json" data-snz>{"items":[]}</script>'
  const inner = 'src/components/Inner.html'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article,
      'content/posts/story.md': post('<Note>#plans</Note>'),
      'src/components/Link.html': '{#if url}<strong>Early access</strong>{:else}<span>Waitlist</span>{/if}',
    },
    async (site) => {
      for (const [outer, slot] of [
        ['<Inner>' + skip + '</Inner>', '{{slot}}'],
        ['<Inner><slot name="anchor">' + skip + '</slot></Inner>', '{{slot:anchor}}'],
        [loop + '<Inner>{#each items as item}{{slot}}{/each}</Inner>', '{{slot}}'],
        ['<Inner>' + skip + '</Inner>', '{{slot | lower}}'],
        ['<Inner></Inner>', '{{slot}}'],
      ]) {
        const url = '{{url}}' + slot
        const link = tag === 'Link' ? '<Link url="' + url + '" />' : '<a href="' + url + '">Annual plan</a>'
        await site.write({ [note]: outer, [inner]: link })
        await site.build()
        const expected = tag === 'Link' ? '<span>Waitlist</span>' : '<a>Annual plan</a>'
        expect(await site.dist('insights/story/index.html')).toContain('<article>' + expected + '</article>')
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(
          tag === 'Link' ? 'Waitlist' : 'Annual plan',
        )
      }
      await site.write({ [note]: '<Inner url="/">{{slot}}</Inner>' })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(
        tag === 'Link' ? '<strong>Early access</strong>' : '<a href="/#plans">Annual plan</a>',
      )
    },
  )
})

test('raw slot gaps preserve class and style cleanup and surviving component values', async () => {
  const inner = 'src/components/Inner.html'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article + example,
      'content/posts/story.md': post(noteSource),
      [note]: '<Inner>{#if active}{{slot}}{/if}</Inner>',
      [inner]:
        '<span class="{{slot}}" style="{{slot}}">A</span><span class="K {{slot}} Z" style="color:red;{{slot}}">B</span>',
      'src/components/Child.html': '<!--\n @attr text Content\n-->\n<pre>  {{text}}</pre>',
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(
        '<span>A</span><span class="K Z" style="color:red">B</span>',
      )
      await site.write({ [inner]: '<Child class="{{slot}}" style="{{slot}}" text="{{slot}}" />' })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(noteExample)
      await site.write({ [inner]: '<span cl{{slot}}ass=" a  b " sty{{slot}}le="top:0;left:0;">Visible</span>' })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(
        '<span class="a b" style="top:0; left:0">Visible</span>',
      )
    },
  )
})

test.each([article, article + example])('nested omissions survive filters and guards in %s', async (layout) => {
  const skip = '{#if active}{{slot}}{/if}'
  const loop = '<script type="application/json" data-snz>{"items":[]}</script>'
  const inner = 'src/components/Inner.html'
  await withSite(
    { ...files, 'src/templates/post.html': layout, 'content/posts/story.md': post(noteSource) },
    async (site) => {
      for (const [outer, content] of [
        ['<Inner>' + skip + '</Inner>', '{{slot}}'],
        ['<Inner>' + skip + '</Inner>', '{{slot | lower}}'],
        [loop + '<Inner>{#each items as item}{{slot}}{/each}</Inner>', '{{slot | slug}}'],
        ['<Inner>' + skip + '</Inner>', '{#if slot}unexpected {{slot}}{/if}'],
        ['<Inner><slot name="title">' + skip + '</slot></Inner>', '{#if slot:title}unexpected {{slot:title}}{/if}'],
        ['<Inner text="' + skip + '" />', '{{text}}'],
        ['<Inner text="' + skip + '" />', '{#if text}unexpected {{text}}{/if}'],
      ]) {
        const empty = outer.replace('{{slot}}', '') + '<i hidden>{{slot}}</i>'
        const preview = layout === article ? '' : noteExample
        // Both inputs produce identical code. Only the deliberately empty one demonstrates whitespace.
        for (const [component, expected] of [
          [outer, preview],
          [empty, '```\n  \n```'],
        ]) {
          await site.write({ [note]: component, [inner]: '<pre>\n  ' + content + '\n</pre>' })
          await site.build()
          expect(await site.dist('insights/story/index.html')).toContain('<article><pre>\n  \n</pre>')
          expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(expected)
        }
      }
    },
  )
})

test('skipping an attribute preserves tag parsing, slot trimming and independent code', async () => {
  const panel = 'src/components/Panel.html'
  const skip = '{#if yes}{{label}}{/if}'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article + example,
      'src/components/Inner.html': '<pre>{{slot}}</pre>',
      [panel]: '<Inner{#if yes} label="{{label}}"{/if}>' + skip + '  Keep  ' + skip + '</Inner>',
      'content/posts/story.md': post('<Panel label="Annual plan" />'),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('<article><pre>Keep</pre></article>')
      await site.write({
        [panel]: '<Inner class="A ' + skip + ' B" style="' + skip + '" text="{{missing}}' + skip + '" />',
        'src/components/Inner.html': '<pre>{{class}}{#if style}style{/if}{#if text}text{/if}</pre>',
      })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('<article><pre>A B</pre></article>')
      await site.write({
        [panel]: '<Inner>' + skip + '</Inner>',
        'src/components/Inner.html': '<code title="{{slot}}">  </code>',
      })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('`  `')
      await site.write({ [panel]: '<code title="' + skip + '">  </code>' })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('`  `')
      await site.write({ [panel]: '<code>  ' + skip + '</code><span hidden>{{label}}</span>' })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('<panel label="annual plan" />')
    },
  )
})

test.each(['code', 'pre'])('skipped component inputs let a later copy win over indented %s', async (tag) => {
  const panel = 'src/components/Panel.html'
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article + example,
      [note]: '<span>{#if active}{{slot}}{/if}</span>',
    },
    async (site) => {
      for (const [part, source] of [
        ['<Note>{{slot}}</Note>', '<Panel>Annual plan</Panel>'],
        ['{#if active}{{label}}{/if}', '<Panel label="Annual plan" />'],
        ['{#if active}{{slot:title}}{/if}', '<Panel><slot name="title">Annual plan</slot></Panel>'],
        ['{#each items as item}{{slot}}{/each}', '<Panel>Annual plan</Panel>'],
      ]) {
        const data = '<script type="application/json" data-snz>{"items":[]}</script>'
        await site.write({ [panel]: data + '<' + tag + '>\n  ' + part + '\n</' + tag + '>', [story]: post(source) })
        await site.build()
        const feed = JSON.parse(await site.dist('feed.json'))
        expect(feed.items[0].content_text).toBe(source.toLowerCase())
        expect(await site.dist('insights/story/index.html')).not.toMatch(/sttc-[\da-f-]{36}-(?:line|slot)/)
      }
    },
  )
})

test.each([
  [article, '<table><tr><td>Run</td>{{slot}}</tr></table>'],
  ['<table><tr>{{body}}</tr></table>', '<td>Run</td>{{slot}}'],
])('multi-column code keeps authored backslashes in %s', async (layout, wrapper) => {
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/templates/post.html': layout,
      'src/components/Snippet.html': wrapper.replace('{{slot}}', '<td><code>{{slot}}</code><i hidden>OMIT</i></td>'),
    },
    async (site) => {
      for (const program of ['const yes = /a|b/.test("a")', 'echo hello | wc -c']) {
        const outputs = new Set<string>()
        for (const escaped of [false, true]) {
          const source = escaped ? program.replace('|', '\\|') : program
          await site.write({ [story]: post('<Snippet>' + source + '</Snippet>') })
          await site.build()
          const feed: string = JSON.parse(await site.dist('feed.json')).items[0].content_text
          outputs.add(feed)
          expect(feed).toBe('| Run | `' + source.replace('|', '\\|') + '` |\n| --- | --- |')
          expect(await site.dist('insights/story/index.md')).toBe(feed + '\n')
          const code = decodeEntities(render(feed).match(/<code>(.*?)<\/code>/)?.[1] ?? '')
          expect(code).toBe(source)
          if (program.startsWith('const')) {
            const result = Bun.spawnSync([process.execPath, '-e', code + '\nconsole.log(yes)'])
            expect(result.exitCode).toBe(0)
            expect(result.stdout.toString()).toBe(escaped ? 'false\n' : 'true\n')
          } else {
            expect((await Bun.$`${{ raw: code }}`.quiet().text()).trim()).toBe(escaped ? 'hello | wc -c' : '6')
          }
        }
        expect(outputs.size).toBe(2)
      }
    },
  )
})

test.each([
  [omittedNote, article + example, noteExample],
  ['<code>\n  {#if active}{{slot}}{/if}\n</code>', article + example, noteExample],
  ['<pre>\n  {#if active}{{slot}}{/if}\n</pre>', article, ''],
  ['<pre><code>  {#if active}{{slot}}{/if}</code></pre>', article + example, noteExample],
  ['<code>  {#if active}{{slot}}{/if}</code><pre>  </pre>', article + example, '`  `\n```\n  \n```'],
  ['<code>\n  <span hidden>{{slot}}</span>\n</code>', article + example, noteExample],
  ['<pre>\n  <span hidden>{{slot}}</span>\n</pre>', article + example, noteExample],
  ['<pre><code>&emsp;<i hidden>{{slot}}</i></code></pre>', article + example, noteExample],
  ['<code>\t<span><dialog>{{slot}}</dialog></span></code>', article, ''],
  ['<pre>  <i data-snz-no-markdown>{{slot}}</i></pre>', article, ''],
  ['<code>  </code><span hidden>{{slot}}</span>', article + example, '`  `'],
  ['<pre><code>&#32;&#32;</code></pre><span hidden>{{slot}}</span>', article + example, '```\n  \n```'],
  ['<code>  {{slot}}<i hidden>OMIT</i></code>', article + example, '`  Annual plan`'],
  ['<pre>  {{slot}}<i hidden>OMIT</i></pre>', article + example, '```\n  Annual plan\n```'],
  ['<div>{#if active}{{slot}}{/if}</div>', article + example, noteExample],
  ['<aside><dialog>{{slot}}</dialog></aside>', article + example, noteExample],
  ['<div><p data-snz-no-markdown>{{slot}}</p></div>', article + example, noteExample],
  [omittedNote, article + lowerImage, noteExample],
  [omittedNote, article + `<img ${imageSource} alt="Poster: {{body | lower}}">`, noteExample],
  [omittedNote, '{{body}}{{body}}{{body | lower}}{{body | slug}}', noteExample],
  ['&emsp;&#x3000;<i hidden>{{slot}}</i>', '<pre>{{body}}</pre>' + example, noteExample],
  ['&Tab;<i hidden>{{slot}}</i>', '<code>{{body}}</code>' + example, noteExample],
  ['&nbsp;', '{{body}}{{body | lower}}{{body | slug}}', noteExample],
  [omittedNote, article + article + '<dialog>{{body | lower}}</dialog>', ''],
  ['<div></div>', article, ''],
  ['<div>{{slot}}</div>', '<ul>{{body}}</ul>' + example, noteExample],
  ['<div>{{slot}}</div>', '<table>{{body}}</table>' + example, noteExample],
  ['<span>&nbsp;</span>', article + example, noteExample],
  ['<strong><span hidden>{{slot}}</span></strong>', article + example, noteExample],
  [`<div>Keep${omittedNote}</div>`, article + example, 'Keep'],
  [`${omittedNote}<p>Keep</p>`, article + example, 'Keep'],
  ['<p>{{slot}}</p>', article + example, noteSource + '\n'],
  ['{{slot}}', '{{body}}{{body | lower}}', noteSource + '\n'],
  [omittedNote, example + article, noteExample],
  [omittedNote, '<aside hidden>{{body}}</aside>' + example, noteExample],
])('the first copy with discoverable content wins for %s in %s', async (component, layout, expected) => {
  await withSite(
    {
      ...files,
      [note]: component,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/images/pic.png': picture,
      'src/templates/post.html': layout,
      'content/posts/story.md': post(noteSource),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      const markdown = await site.dist('insights/story/index.md')
      if (expected === noteExample) expect(markdown).toContain(noteExample)
      expect(await site.dist('routes/insights/story.md')).toBe(markdown)
      expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
    },
  )
})

test('an image contributes only where Markdown actually renders it', async () => {
  const body = '<Image src="pic" alt="Annual plan" />'
  await withSite(
    {
      ...files,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/images/pic.png': picture,
      'src/templates/post.html': '<pre>{{body}}</pre>' + example,
      'content/posts/story.md': post(body),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: body.toLowerCase() }] })
      await site.write({ 'src/templates/post.html': article + example })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: body + '\n' }] })
    },
  )
})

test.each([
  ['<ol start="4">{{body}}</ol>', '4. First\n5. Second'],
  ['<ol start="4"><li>Chrome</li>{{body}}</ol>', '5. First\n6. Second'],
  ['<ul>{{body}}</ul>', '- First\n- Second'],
  ['<menu>{{body}}</menu>', '- First\n- Second'],
])('post whitespace keeps list markers in %s', async (layout, expected) => {
  await withSite(
    {
      ...files,
      'src/components/Entry.html': '<li>{{slot}}</li>',
      [note]: '<li hidden>{{slot}}</li>',
      'src/templates/post.html': layout,
    },
    async (site) => {
      for (const gap of ['', '\n', '\n\n']) {
        const body = ['<Entry>First</Entry>', '<Entry>Second</Entry>', '<Note>OMIT</Note>'].join(gap)
        await site.write({ 'content/posts/story.md': post(body) })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(expected)
        expect(await site.dist('insights/story/index.md')).toContain(expected)
      }
    },
  )
})

test('feed lists decode blank separators once and keep literal references', async () => {
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/components/Entry.html': '<li>{{slot}}</li>&Tab;',
      'src/templates/post.html': '<ol start="4"><li>Chrome</li>{{body}}</ol>',
    },
    async (site) => {
      const feed = async (body: string) => {
        await site.write({ [story]: post(body + '<Note>OMIT</Note>') })
        await site.build()
        return JSON.parse(await site.dist('feed.json')).items[0].content_text
      }
      const list = (gap: string) => `<Copy><li>First</li>${gap}<li>Second</li></Copy>`
      expect(await feed(list('&Tab;&#32;&NewLine;'))).toBe('5. First\n6. Second')
      expect(await feed('<Entry>First</Entry>\n<Entry>Second</Entry>')).toBe('5. First\n6. Second')
      expect(await feed(list('&amp;Tab;'))).toContain('&Tab;')
    },
  )
})

test.each(['ul', 'ol'])('post whitespace cannot turn a wrapper into loose text under %s', async (tag) => {
  const layout = `<${tag}>{{body}}</${tag}>`
  await withSite(
    {
      ...files,
      'src/components/Data.html': '<div>Only on page</div>',
      'src/components/Copy.html': '{{slot}}',
    },
    async (site) => {
      for (const gap of ['', '\n\n']) {
        const body = '<Data />' + gap + '<Note>Hidden</Note>'
        await site.write({ 'content/posts/story.md': post(body), 'src/templates/post.html': layout })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('')
        await site.write({ 'src/templates/post.html': layout + example })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(
          body.toLowerCase().replace('\n\n', '\n'),
        )
        await site.write({ 'content/posts/story.md': post('<Copy>Loose text</Copy>' + gap + '<Note>Hidden</Note>') })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('Loose text')
      }
    },
  )
})

test.each([
  ['<table><tr><td>Standard</td>{{body}}</tr></table>', '<td>{{slot}}</td>', 'standalone'],
  [article, '<table><tr><td>{{slot}}</td></tr></table>', 'single'],
  [article, '<table><tr><td>Standard</td><td>{{slot}}</td></tr></table>', 'multiple'],
])('pipes in code survive %s with %s', async (layout, wrapper, kind) => {
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/templates/post.html': layout,
      'src/components/Snippet.html': wrapper.replace('{{slot}}', '<code>{{slot}}</code><span hidden>OMIT</span>'),
    },
    async (site) => {
      for (const program of ['const mask = 1 | 2', 'echo hello | wc -c']) {
        await site.write({ [story]: post('<Snippet>' + program + '</Snippet>') })
        await site.build()
        const feed: string = JSON.parse(await site.dist('feed.json')).items[0].content_text
        const span = '`' + program + '`'
        const table = '| Standard | ' + span.replace('|', '\\|') + ' |\n| --- | --- |'
        const single = '| ' + span + ' |\n| --- |'
        expect(feed).toBe(kind === 'standalone' ? span : kind === 'single' ? single : table)
        expect(await site.dist('insights/story/index.md')).toBe((kind === 'single' ? single : table) + '\n')
        const code = render(feed).match(/<code>(.*?)<\/code>/)?.[1] ?? ''
        expect(code).toBe(program)
        if (program === 'const mask = 1 | 2') {
          const result = Bun.spawnSync([process.execPath, '-e', code + '\nconsole.log(mask)'])
          expect(result.exitCode).toBe(0)
          expect(result.stdout.toString()).toBe('3\n')
        } else {
          expect((await Bun.$`${{ raw: code }}`.quiet().text()).trim()).toBe('6')
        }
      }
    },
  )
})

const cells = '<td>12</td><td>34</td><td hidden>OMIT</td>'
const items = '<li>12</li><li>34</li><li hidden>OMIT</li>'
const totals = '| 12 | 34 |\n| --- | --- |'
const grid = '<table><thead><tr><th>Chrome</th><th>Total</th></tr></thead><tbody>{{body}}</tbody></table>'

test.each([
  [grid, '<tr>{{slot}}</tr>', cells, totals],
  [grid, '<tr><td>12</td><td hidden>{{slot}}</td></tr>', 'OMIT', '12'],
  ['<table><tr><th>Chrome</th>{{body}}<td>Footer</td></tr></table>', '{{slot}}', cells, totals],
  [article, '<table><tr>{{slot}}</tr></table>', cells, totals],
  [
    '<table>{{body}}</table>',
    '<caption>Plans</caption><tbody><tr>{{slot}}</tr><tr><td><strong>56</strong></td><td>A&#124;B</td></tr></tbody>',
    cells,
    'Plans\n\n' + totals + '\n| **56** | A\\|B |',
  ],
  [grid.replace('{{body}}', '{{body}}{{body}}'), '<tr>{{slot}}</tr>', cells, totals],
  ['<ul><li>Chrome</li>{{body}}<li>Footer</li></ul>', '{{slot}}', items, '- 12\n- 34'],
  ['<menu><li>Chrome</li>{{body}}<li>Footer</li></menu>', '{{slot}}', items, '- 12\n- 34'],
  [article, '<menu>{{slot}}</menu>', items, '- 12\n- 34'],
  ['<li>{{body}}</li>', '{{slot}}', 'Keep<span hidden>OMIT</span>', 'Keep'],
  ['<menu>{{body}}</menu>', '{{slot}}', '<li>12<li hidden>OMIT<li>34', '- 12\n- 34'],
  ['<menu>{{body}}</menu>', '<p>{{slot}}</p>', 'Keep<span hidden>OMIT</span>', 'Keep'],
  ['<menu><li>Chrome</li>{{body}}</menu>', '{{slot}}', 'Keep<span hidden>OMIT</span>', 'Keep'],
  ['<ul><li>Chrome<menu>{{body}}</menu></li></ul>', '{{slot}}', items, '12  34'],
  ['<ol start="5"><li>Chrome</li>{{body}}</ol>', '{{slot}}', items, '6. 12\n7. 34'],
  [article, '<ul>{{slot}}</ul>', items, '- 12\n- 34'],
  ['<ul>{{body}}</ul>', '<li>Keep<span hidden>{{slot}}</span></li>', 'OMIT', 'Keep'],
  [
    '<ul><li>Chrome<ul>{{body}}</ul></li></ul>',
    '{{slot}}',
    '<li><strong>12</strong><ul><li>Nested</li></ul></li><li>34</li><li hidden>OMIT</li>',
    '- **12**\n  - Nested\n- 34',
  ],
])('post cells and items retain their separators in %s with %s', async (layout, component, body, expected) => {
  await withSite(
    {
      ...files,
      'src/components/Totals.html': component,
      'src/templates/post.html': layout,
      'content/posts/story.md': post(`<Totals>${body}</Totals>`),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      const markdown = await site.dist('insights/story/index.md')
      expect(markdown).not.toContain('OMIT')
      expect(await site.dist('routes/insights/story.md')).toBe(markdown)
      expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
    },
  )
})

test.each(['blockquote', 'dialog open', 'search', 'hgroup', 'div', 'p'])(
  'adjacent %s blocks stay separate in slots and component output',
  async (tag) => {
    const block = (value: string) => `<${tag}>${value}</${tag.split(' ')[0]}>`
    const source = `<Copy>${block('12')}${block('34')}</Copy>`
    await withSite(
      {
        ...files,
        'src/templates/post.html': article,
        'src/components/Copy.html': '{{slot}}',
        'src/components/Quotes.html': block('{{first}}') + block('{{second}}'),
        'content/posts/story.md': post(source.replace('</Copy>', '<span hidden>OMIT</span></Copy>')),
        'content/posts/plain.md': post(source, '', '2026-02-01'),
        'content/posts/quotes.md': post(
          '<Quotes first="Annual plan" second="Monthly plan" />\n\n<Note>OMIT</Note>',
          '',
          '2026-01-01',
        ),
      },
      async (site) => {
        await site.build()
        expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
          items: [
            { content_text: '12\n\n34' },
            { content_text: source + '\n' },
            { content_text: 'Annual plan\n\nMonthly plan' },
          ],
        })
        expect(await site.dist('insights/story/index.md')).toBe('12\n\n34\n')
        expect(await site.dist('routes/insights/quotes.md')).toBe('Annual plan\n\nMonthly plan\n')
        expect(await site.dist('llms-full.txt')).toContain('Annual plan\n\nMonthly plan')
      },
    )
  },
)

const replacement = 'str.replaceAll("&#32;&#32;", "&#32;")'
const literal = 'str.replaceAll("  ", " ")'
const planLink = '<a aria-label="Plans" href="/">&nbsp;</a>'

test.each([
  ['<fieldset><legend>12</legend>34</fieldset>', '12\n34'],
  ['<p hidden><legend>OMIT</legend></p>Keep', 'Keep'],
  ['<ul><li><menu>12</menu><menu>34</menu></li></ul>', '- 12 34'],
  ['<menu>12</menu><menu>34</menu>', '12\n\n34'],
  ['<ol><li>12</li>34</ol><ul>56<li>78</li></ul>', '1. 12\n34\n\n56\n- 78'],
  ['<ol start="5"><li>12</li>Between<li>34</li></ol>', '5. 12\nBetween\n6. 34'],
  ['<menu><li>12</li>34</menu><menu><li>56</li>78</menu>', '- 12\n34\n\n- 56\n78'],
  ['<ol><li><search>12</search><dialog open>34</dialog></li></ol>', '1. 12 34'],
  ['<table><tr><td><blockquote>12</blockquote><hgroup>34</hgroup></td></tr></table>', '| 12 34 |\n| --- |'],
  ['<a href="/"><dialog open>12</dialog><search>34</search></a>', '[12 34](/)'],
  ['<pre>12<dialog open>34</dialog></pre>', '```\n12\n34\n```'],
  ['<span>12</span><dialog>OMIT</dialog><span>34</span>', '1234'],
  [planLink, '[ ](/)'],
  [`12${planLink}34`, '12[ ](/)34'],
  ['12<a href="/"><span>&nbsp;</span></a>34', '12[ ](/)34'],
  ['12<a href="/">&nbsp;34</a>', '12[ 34](/)'],
  ['12<strong>&nbsp;34</strong>', '12** 34**'],
  ['<em>12&#32;</em>34', '*12 *34'],
  [`<code>${replacement}</code>`, '`' + literal + '`'],
  [`<pre><code>${replacement}</code></pre>`, '```\n' + literal + '\n```'],
  ['<code>&Tab;&amp;#32;&#x20;&#32;</code>', '`\t&#32;  `'],
  ['<code>&#32;&#32;</code>', '`  `'],
  ['<code>12<br>34</code>', '`12\n34`'],
  ['<code><span>12<br>34</span></code>', '`12\n34`'],
  ['<code>12&#13;<span>&#10;34</span></code>', '`12\n34`'],
  ['<code>12&amp;#13;34</code>', '`12&#13;34`'],
  ['<pre><code>12&#13;34</code></pre>', '```\n12\n34\n```'],
  ['<pre>12&#13;<span>&NewLine;34</span></pre>', '```\n12\n34\n```'],
  ['<code>&emsp;echo&#x3000;</code>', '`\u2003echo\u3000`'],
  ['<code>&#96;<span hidden>OMIT</span>&grave;plan&#96;</code>', '``` ``plan` ```'],
  ['<code>a`b&#32;</code>', '``a`b ``'],
  ['<pre><code>&#96;`<span hidden>OMIT</span>`\n&amp;#96;</code></pre>', '````\n```\n&#96;\n````'],
  ['<pre><code>&#32;&#32;</code></pre>', '```\n  \n```'],
  ['<table><tr><td>&nbsp;12&#32;&#32;34&#124;</td></tr></table>', '|  12  34\\| |\n| --- |'],
  ['&copy<span hidden>OMIT</span>cat', '©cat'],
  ['&#65<span hidden>OMIT</span>9;', 'A9;'],
  ['&#<span hidden>OMIT</span>169;', '&#169;'],
  ['&<span hidden>OMIT</span>copy;', '&copy;'],
  ['&#x<dialog>OMIT</dialog>A9;', '&#xA9;'],
  ['&co<span data-snz-no-markdown>OMIT</span>py;', '&copy;'],
  ['&amp;<span hidden>OMIT</span>copy;', '&copy;'],
  ['&amp;<span hidden>OMIT</span>#169;', '&#169;'],
  ['&#169;<span hidden>OMIT</span>&copy;', '©©'],
  ['<pre>&#<span hidden>OMIT</span>169; &amp;copy;</pre>', '```\n&#169; &copy;\n```'],
  ['<table><tr><td>&#<span hidden>OMIT</span>124;</td><td>&#124;</td></tr></table>', '| &#124; | \\| |\n| --- | --- |'],
  ['<a href="/?a=1&amp;b=2">&<span hidden>OMIT</span>copy;</a>', '[&copy;](/?a=1&b=2)'],
])('converted feed and route Markdown preserve boundaries and references in %s', async (body, expected) => {
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/templates/post.html': article,
      'content/posts/story.md': post(`<Copy>${body}<span hidden>OMIT</span></Copy>`),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      expect(await site.dist('insights/story/index.md')).toBe(expected + '\n')
      expect(await site.dist('routes/insights/story.md')).toBe(expected + '\n')
      expect(await site.dist('llms-full.txt')).toContain(expected)
    },
  )
})

const searchCode = '`str.replaceAll("  ", " ")`'

test.each([
  searchCode,
  '`str.split("\t")`',
  '`  `',
  '`  padded  `',
  '## **' + searchCode + '**',
  '[' + searchCode + '](/)',
  '*' + searchCode + '*',
  '- ' + searchCode,
  '| `a  \\| b` | `c\td` |\n| --- | --- |',
  'Use ``const plan = `basic`;`` here.',
  '`` `plan` ``',
  '`` ` ``',
  '```  a``b  ```',
  '````\n```js\n  const a = 1\n```\n````',
  '`````\n````\n\t<Note>Example</Note>  \n````\n`````',
])('converted code round trips through Markdown for %s', async (source) => {
  await withSite(
    {
      ...files,
      'src/templates/post.html': article,
      'content/posts/story.md': post(source + '\n\n<Note>OMIT</Note>'),
    },
    async (site) => {
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).toBe(source)
      expect(render(feed)).toBe(render(source))
      expect(await site.dist('insights/story/index.md')).toBe(source + '\n')
      expect(await site.dist('routes/insights/story.md')).toBe(source + '\n')
      expect(await site.dist('llms-full.txt')).toContain(source)
    },
  )
})

test.each([
  ['<pre>{{body}}</pre>', '    ', '    '],
  ['<pre><code>{{body}}</code></pre>', '\t', '\t'],
  ['<pre>Before\n{{body}}\nAfter</pre>', '&#32;&#32;&#32;&#32;', '    '],
  ['<pre><code>{{body}}</code></pre>', '&Tab;', '\t'],
])('template code keeps post indentation in %s with %s', async (layout, indent, expected) => {
  const code = (space: string) => `if active:\n${space}print(1)\n\n\nprint(2)`
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/templates/post.html': layout,
      'content/posts/story.md': post(
        `<Copy>${code(indent).replace('\n\n\n', '&NewLine;'.repeat(3))}<span hidden>OMIT</span></Copy>`,
      ),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: code(expected) }] })
      const markdown = await site.dist('insights/story/index.md')
      expect(markdown).toContain(code(expected))
      expect(markdown).not.toContain('OMIT')
      expect(await site.dist('routes/insights/story.md')).toBe(markdown)
      expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
    },
  )
})

const nonbreaking = 'str.replaceAll("\u00a0", " ")'

test.each([
  '- ```\n  <Note>Example</Note>\n  ```',
  '1. ```\n   if ready:\n       print(1)\n   ```',
  '10. ````\n    ```\n    <Note>Example</Note>\n    ```\n    ````',
  '10. Steps\n    - ```\n      <Note>Example</Note>\n      ```\n    - Next',
  '- Run\n\n  ```\n  if ready:\n      print(1)\n  ```',
  '- Run\n  ```\n  if ready:\n      print(1)\n  ```\n  Still in the list.',
  '10. Run\n\n    ```\n    step()\n    ```\n\n    Still in the list.',
  '`' + nonbreaking + '`',
  '```\n' + nonbreaking + '\n```',
  '## [`' + nonbreaking + '`](/)',
  '| `' + nonbreaking + '` | value |\n| --- | --- |',
  '\\<Note>Example</Note>',
  '\\<Note>Example\\</Note>',
  '\\<Note />',
  '\\<br>',
  '\\<kbd>Enter\\</kbd>',
  '\\<Note>Example</Note>\n\n`<Note>Example</Note>`',
  '- \\<Note>Example</Note>',
  'Use \\`op\\` here.',
  'Use \\\\`op` here.',
])('reading converted examples keeps literal text and structure for %s', async (example) => {
  const source = example + '\n\nAfter.'
  const story = 'content/posts/story.md'
  await withSite(
    { ...files, 'src/templates/post.html': article, [story]: post(source + '\n\n<Note>OMIT</Note>') },
    async (site) => {
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).not.toContain('OMIT')
      expect(feed).toBe(source)
      expect(render(feed)).toBe(render(source))
      await site.write({ [story]: post(feed) })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(`<article>${render(source)}</article>`)
    },
  )
})

test.each([
  ['<code><span>{{body}}</span></code>', '<span>\u2003</span>', '\u2003'],
  ['<pre>{{body}}</pre>', '<span>\u3000</span>', '\u3000'],
  ['<code>{{body}}</code>', '&emsp;', '\u2003'],
  ['<code><span>{{body}}</span></code>', '&#x3000;', '\u3000'],
  ['<pre>{{body}}</pre>', '&#x3000;', '\u3000'],
  ['<pre><code>{{body}}</code></pre>', '&emsp;', '\u2003'],
  ['<code>{{body}}</code>', '&Tab;', '\t'],
  ['<code><span>{{body}}</span></code>', '&#32;'.repeat(4), '    '],
  ['<code>{{body}}</code>', '&nbsp;', '\u00a0'],
  ['<pre>{{body}}</pre>', '&#32;'.repeat(4), '    '],
  ['<pre><code>{{body}}</code></pre>', '&Tab;', '\t'],
  ['<pre>Prefix{{body}}Suffix</pre>', '&nbsp;', '\u00a0'],
  ['<pre><span>{{body}}</span></pre>', '&Tab;&#32;', '\t '],
])('preformatted text keeps leading whitespace before markup in %s', async (layout, indent, expected) => {
  const body = `<Copy>${indent}<span>print(1)</span><span hidden>OMIT</span></Copy>`
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/templates/post.html': layout,
      'content/posts/story.md': post(body),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({
        items: [{ content_text: expected + 'print(1)' }],
      })
      expect(await site.dist('insights/story/index.md')).toContain(expected + 'print(1)')
      await site.write({ 'src/components/Copy.html': indent + '<span hidden>{{slot}}</span>' })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: '' }] })
    },
  )
})

test.each([
  [article, '<code>{{slot}}</code>', '`', '`'],
  [article, '<pre><code>{{slot}}</code></pre>', '```\n', '\n```'],
  ['<code><span>{{body}}</span></code>', '{{slot}}', '', '\n'],
  ['<pre>{{body}}</pre>', '{{slot}}', '', '\n'],
])('published code keeps line separators in %s with %s', async (layout, component, start, end) => {
  await withSite(
    {
      ...files,
      'src/components/Snippet.html': component,
      'src/templates/post.html': layout,
    },
    async (site) => {
      for (const gap of ['<br>', '&#13;', '&#13;<span>&#10;</span>', '\n', '\r', '\r\n', '&#10;']) {
        const body = '<Snippet>const low = 12' + gap + 'const high = 34</Snippet>\n\n<Note>OMIT</Note>'
        await site.write({ 'content/posts/story.md': post(body) })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(
          start + 'const low = 12\nconst high = 34' + end,
        )
      }
    },
  )
})

test.each([
  ['const low = 12<br><br>const high = 34', 'const low = 12\n\nconst high = 34'],
  ['const low = 12&#13;&#13;const high = 34', 'const low = 12\n\nconst high = 34'],
  ['const low = 12<br>// upper bound<br><br>const high = 34', 'const low = 12\n// upper bound\n\nconst high = 34'],
  ['echo one<br># second line<br>echo two', 'echo one\n# second line\necho two'],
])('published code retains paragraph breaks in %s', async (input, expected) => {
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article,
      'src/components/Snippet.html': '<code><span>{{slot}}</span></code>',
      [story]: post('<Snippet>' + input + '</Snippet>\n\n<Note>OMIT</Note>'),
    },
    async (site) => {
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).toBe('```\n' + expected + '\n```')
      expect(render(feed)).toBe('<pre><code>' + expected + '</code></pre>')
      await site.write({ [story]: post(feed) })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain('<article>' + render(feed) + '</article>')
    },
  )
})

test.each([
  ['<h3>Run {{slot}}</h3>', '<h3 id="run">Run</h3>'],
  ['<a href="/">Run {{slot}}</a>', '<a href="/">/</a>'],
  ['<ol start="10"><li>Run {{slot}}</li><li>Next</li></ol>', '<li>Next</li>'],
  [
    '<table><tr><th>Plan</th><th>Steps</th></tr><tr><td>Run</td><td>{{slot}}</td></tr></table>',
    '<td>Run</td><td>Code 1</td>',
  ],
])('published code survives single-line formatting in %s', async (layout, label) => {
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article,
      'src/components/Snippet.html': layout.replace('{{slot}}', '<code>{{slot}}</code>'),
    },
    async (site) => {
      for (const gap of ['<br>', '&#10;&#10;']) {
        const input = 'echo one' + gap + 'echo &#96;&#96;&#96; | more'
        const expected = 'echo one' + (gap === '<br>' ? '\n' : '\n\n') + 'echo ``` | more'
        await site.write({ [story]: post('<Snippet>' + input + '</Snippet>\n\n<Note>OMIT</Note>') })
        await site.build()
        const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
        expect(feed).not.toContain('OMIT')
        expect(feed).toContain('````')
        expect(await site.dist('insights/story/index.md')).toBe(feed + '\n')
        const html = render(feed)
        expect(html).toContain('Run')
        expect(html).toContain(label)
        expect(html).toContain('<pre><code>' + expected + '</code></pre>')
      }
    },
  )
})

test('prose and literal code normalize nonbreaking spaces independently', async () => {
  const body = '<Copy>One&nbsp;two <code>one&#160;two</code><span hidden>OMIT</span></Copy>'
  await withSite(
    {
      ...files,
      'src/templates/post.html': article,
      'src/components/Copy.html': '{{slot}}',
      'content/posts/story.md': post(body),
    },
    async (site) => {
      await site.build()
      const expected = 'One two `one\u00a0two`'
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      expect(await site.dist('insights/story/index.md')).toBe(expected + '\n')
    },
  )
})

const publicQuote = '> __Same__'
const secret = '<Note>OMIT</Note>'
const sourceBlocks = [
  '## __Title__\n> __Quoted__ text\n> and [a link](/ "Link title")',
  'A **bold**\nnew line and \\*literal\\*',
  '```ts\n\nlet a = 1\n\n```',
  '3. First\n9. Last',
  '| A | B |\n| :--- | ---: |\n| 1 | 2 |',
  '***',
  '![Art](/src/images/pic.png "Photo") and `/src/images/pic.png`',
].join('\n\n\n')

test('mixed posts preserve complete Markdown blocks and separators with normalized media', async () => {
  const expected = sourceBlocks.replace('](/src/images/pic.png', '](/assets/images/pic.webp')
  await withSite(
    {
      ...files,
      'src/images/pic.png': picture,
      'content/posts/story.md': post(`${secret}\n\n${sourceBlocks}\n\n${secret}`),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      expect(await site.dist('insights/story/index.html')).not.toMatch(/sttc-[\da-f-]{36}-(?:line|slot)/)
    },
  )
})

const mixedSource = publicQuote + '\n\n' + secret
test('feed interpretation keeps the displayed HTML of a standalone escaped preview', async () => {
  await withSite(
    {
      ...examples,
      'src/templates/post.html': '<Frame text="{{body}}" />',
      'content/posts/story.md': post(mixedSource),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe(render(mixedSource))
    },
  )
})

const literalNote = '&lt;Note&gt;Example&lt;/Note&gt;'
const quotedNote = '\\<Note>Example</Note>'

test.each([
  ['> Use \\` before `<input>`\n> ' + secret, 'Use ` before <code>&lt;input&gt;</code>'],
  ['- C:\\\\`foo()`\n- ' + secret, 'C:\\<code>foo()</code>'],
  ['<Copy>&grave; and &bsol;<code>&lt;button&gt;</code></Copy>\n\n' + secret, '` and \\<code>&lt;button&gt;</code>'],
  ['<Copy>handlers[0](event) <code>a\\b</code></Copy>\n\n' + secret, 'handlers[0](event) <code>a\\b</code>'],
  ['> A \\*literal\\*\n> ' + secret, '<p>A *literal*</p>'],
  [
    '<Copy>[sample](/) and *word* beside <a href="/">Go</a>.</Copy>\n\n' + secret,
    '[sample](/) and *word* beside <a href="/">Go</a>.',
  ],
  ['<kbd>\n' + secret, '<p>&lt;kbd&gt;</p>'],
  ['<span>\n' + secret + '\n\nNext.', '<p>&lt;span&gt;</p>\n<p>Next.</p>'],
  ['Earlier.\n\n</mark>\n' + secret, '<p>Earlier.</p>\n<p>&lt;/mark&gt;</p>'],
  ['\\<cite>\n' + secret, '<p>&lt;cite&gt;</p>'],
])('feed interpretation preserves literal prose in %s', async (input, expected) => {
  const story = 'content/posts/story.md'
  await withSite(
    { ...files, 'src/components/Copy.html': '{{slot}}', 'src/templates/post.html': article, [story]: post(input) },
    async (site) => {
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).not.toContain('OMIT')
      expect(render(feed)).toContain(expected)
      await site.write({ [story]: post(feed) })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(`<article>${render(feed)}</article>`)
    },
  )
})

test.each([
  ['<Your name>\n' + secret, '\\<Your name>'],
  ['<Note>\n' + secret + '\n\nVisible\n\n<Copy>&lt;/Note&gt;</Copy>', '\\<Note>\n\nVisible\n\n</Note>'],
  ['  <Missing>\n' + secret + '\n\nVisible\n\n<Copy>&lt;/Missing&gt;</Copy>', '  \\<Missing>\n\nVisible\n\n</Missing>'],
  ['<Missing> is a placeholder\n' + secret, '<Missing> is a placeholder'],
  ['- <Note>\n' + secret + '\n\nVisible\n\n<Copy>&lt;/Note&gt;</Copy>', '- <Note>\n\nVisible\n\n</Note>'],
])('assembled feed keeps source examples literal after omissions for %s', async (body, expected) => {
  const story = 'content/posts/story.md'
  await withSite(
    { ...files, 'src/templates/post.html': article, 'src/components/Copy.html': '{{slot}}', [story]: post(body) },
    async (site) => {
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).toBe(expected)
      expect(render(feed)).not.toMatch(/<(Note|Missing|Your)\b/)
      await site.write({ [story]: post(feed) })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(`<article>${render(feed)}</article>`)
    },
  )
})

for (const layout of ['<Frame text="{{body}}" />', '<Image src="pic" alt="{{body}}" />']) {
  test.each(
    [
      [literalNote, literalNote],
      ['&lt;Missing /&gt;', '&lt;Missing /&gt;'],
      ['<Note>First&lt;/Note&gt;Example</Note>Last', '<div hidden>First&lt;/Note&gt;Example</div>Last'],
      ['&lt;span hidden&gt;Example&lt;/span&gt;', '&lt;span hidden&gt;Example&lt;/span&gt;'],
      ['&#60;dialog&#62;Example&#60;/dialog&#62;', '&#60;dialog&#62;Example&#60;/dialog&#62;'],
      ['&lt;input type=&quot;text&quot;&gt;', '&lt;input type=&quot;text&quot;&gt;'],
    ]
      .map(([input, expected]) => [`<Copy>${input}</Copy>`, expected])
      .concat(
        ['`handlers[0](event)`', '`foo()`', '```\nitems[0](arg)\n```', '> __Visible__', '- First\n- Second'].map(
          (example) => ['<Copy>Foo</Copy>\n\n' + example, 'Foo\n' + render(example)],
        ),
      ),
  )(`feed interpretation through ${layout} keeps %s in the same article`, async (input, expected) => {
    const story = 'content/posts/story.md'
    await withSite(
      {
        ...files,
        'src/components/Copy.html': '{{slot}}',
        'src/components/Frame.html': '<p>{{text}}</p>',
        'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
        'src/images/pic.png': picture,
        'src/templates/post.html': layout + article,
        [story]: post(input),
      },
      async (site) => {
        await site.build()
        const original = `<article>${expected}</article>`
        expect(await site.dist('insights/story/index.html')).toContain(original)
        const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
        expect(feed).toBe(input)
        await site.write({ [story]: post(feed) })
        await site.build()
        expect(await site.dist('insights/story/index.html')).toContain(original)
      },
    )
  })
}

test.each([
  ['&gt; <code>Preview&#10;&lt;input&gt;</code>', '<code>Preview\n&lt;input&gt;</code>'],
  ['# <code>Preview&#10;foo()</code>', '<code>Preview\nfoo()</code>'],
  ['<code>A&NewLine;&NewLine;B</code>', '<code>A\n\nB</code>'],
  ['<code>Preview&#10;&lt;button&gt;</code>', '<code>Preview &lt;button&gt;</code>'],
  ['&lt;button&gt;Save&lt;/button&gt;', '&lt;button&gt;Save&lt;/button&gt;'],
  ['&lt;input type=&quot;text&quot;&gt;', '&lt;input type=&quot;text&quot;&gt;'],
  ['\\&lt;input value=&quot;&lt;&quot;&gt;', '\\&lt;input value=&quot;&lt;&quot;&gt;'],
  ['&lt;kbd&gt;Example&lt;/kbd&gt;', '&lt;kbd&gt;Example&lt;/kbd&gt;'],
  ['&lt;br&gt;', '&lt;br&gt;'],
])('feed readback keeps generated %s literal', async (input, expected) => {
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/templates/post.html': article,
      [story]: post(`<Copy>${input}</Copy>\n\n${secret}`),
    },
    async (site) => {
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).not.toContain('OMIT')
      if (input.includes('button') && input.includes('<code>')) expect(feed).toContain('Preview\n<button>')
      if (input.includes('&NewLine;')) {
        for (const path of ['insights/story/index.md', 'routes/insights/story.md', 'llms-full.txt'])
          expect(await site.dist(path)).toContain('`A\n\nB`')
      }
      await site.write({ [story]: post(feed) })
      await site.build()
      expect((await site.dist('insights/story/index.html')).split('<article>')[1].split('</article>')[0]).toContain(
        expected,
      )
    },
  )
})

for (const [encoded, literal] of [
  [literalNote, '<Note>Example</Note>'],
  ['&lt;Missing /&gt;', '<Missing />'],
]) {
  const escapedTag = '\\' + literal
  const block = '```\n' + literal + '\n```'
  const preview = '```\nPreview\n' + literal + '\n```'
  const linked = '<a href="/"><pre><code>' + encoded + '</code></pre></a>'
  test.each([
    ['&gt; <code>Preview&#10;' + encoded + '</code>', '>\n' + preview],
    ['# <code>Preview&#10;' + encoded + '</code>', '#\n' + preview],
    ['&gt; - <code>Preview&#10;' + encoded + '</code>', '> -\n' + preview],
    [linked, block + '\n[/](/)'],
    ['<ul><li>' + linked + '</li></ul>', '- ' + (block + '\n[/](/)').replaceAll('\n', '\n  ')],
    ['<strong><pre><code>' + encoded + '</code></pre></strong>', block],
  ])('assembled feed keeps code intact in %s', async (input, expected) => {
    const story = 'content/posts/story.md'
    await withSite(
      {
        ...files,
        'src/templates/post.html': article,
        'src/components/Copy.html': '{{slot}}',
        [story]: post(`<Copy>${input}</Copy>\n\n${secret}`),
      },
      async (site) => {
        await site.build()
        const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
        expect(feed).toBe(expected)
        const html = render(feed)
        expect(html).toContain((input.includes('Preview') ? '<code>Preview\n' : '<code>') + encoded + '</code>')
        expect(html).not.toMatch(/<(Note|Missing)\b/)
        if (input.includes('href')) expect(html).toContain('<a href="/">/</a>')
        await site.write({ [story]: post(feed) })
        await site.build()
        expect(await site.dist('insights/story/index.html')).toContain(`<article>${html}</article>`)
      },
    )
  })
  test.each([
    ['-&emsp;' + encoded, '-\u2003' + escapedTag],
    ['1.&thinsp;' + encoded, '1.\u2009' + escapedTag],
    ['&gt;&emsp;' + encoded, '>\u2003' + escapedTag],
    ['&gt;&thinsp;&gt;&emsp;+&ensp;' + encoded, '>\u2009>\u2003+\u2002' + escapedTag],
    ['<ul><li>Outer<ul><li>&gt;&emsp;' + encoded + '</li></ul></li></ul>', '- Outer\n  - >\u2003' + literal],
    ['<code>Preview\n' + encoded + '\nAfter</code>', '```\nPreview\n' + literal + '\nAfter\n```'],
    ['<code>Preview&#10;&#10;' + encoded + '&#10;&#10;After</code>', '```\nPreview\n\n' + literal + '\n\nAfter\n```'],
    ['<code>Preview&#10;' + encoded + '&#10;&#96;After</code>', '```\nPreview\n' + literal + '\n`After\n```'],
    ['<code>Preview&#13;' + encoded + '&#13;&#96;&#96;After</code>', '```\nPreview\n' + literal + '\n``After\n```'],
    ['<code>Preview\n-&thinsp;' + encoded + '\nAfter</code>', '```\nPreview\n-\u2009' + literal + '\nAfter\n```'],
    ['<code>Preview\n&gt;&emsp;' + encoded + '\nAfter</code>', '```\nPreview\n>\u2003' + literal + '\nAfter\n```'],
    [
      '<ul><li><code>Preview\n    ' + encoded + '\nAfter</code></li></ul>',
      '- ```\n  Preview\n      ' + literal + '\n  After\n  ```',
    ],
    ['<code>Preview\n' + encoded + '</code>', '`Preview\n' + literal + '`'],
    ['<pre><code>Preview\n' + encoded + '\nAfter</code></pre>', '```\nPreview\n' + literal + '\nAfter\n```'],
  ])('generated feed examples survive Markdown and composition for %s', async (input, expected) => {
    const story = 'content/posts/story.md'
    await withSite(
      {
        ...files,
        'src/components/Copy.html': '{{slot}}',
        'src/templates/post.html': article,
        [story]: post(`<Copy>${input}</Copy>\n\n${secret}`),
      },
      async (site) => {
        await site.build()
        const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
        expect(feed).toBe(expected)
        const html = render(feed)
        expect(html).toContain(encoded)
        if (input.includes('<code>')) expect(html).toContain('<code>Preview')
        expect(html).not.toMatch(/<(Note|Missing)\b/)
        await site.write({ [story]: post(feed) })
        await site.build()
        expect(await site.dist('insights/story/index.html')).toContain(`<article>${html}</article>`)
      },
    )
  })
}

test.each(['<pre>{{body}}</pre>', '<code>{{body}}</code>', '<pre><code>{{body}}</code></pre>'])(
  'template code keeps the executable characters of generated and authored programs in %s',
  async (layout) => {
    const story = 'content/posts/story.md'
    await withSite(
      {
        ...files,
        [note]: '<span hidden>{{slot}}</span>',
        'src/templates/post.html': layout,
        'src/components/Copy.html': '{{slot}}',
        'src/components/Snippet.html': '<span>{{slot}}</span>',
      },
      async (site) => {
        for (const [language, program] of [
          ['js', 'const tag = String.raw`<input>`\nconst high = tag.length'],
          ['sh', "echo '<input>'\necho '<span>OK</span>'"],
        ]) {
          const encoded = program.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
          for (const body of [
            '<Snippet>' + encoded.replaceAll('\n', '<br>') + '</Snippet>',
            '<Copy>' + encoded.replaceAll('\n', '<br>') + '</Copy>',
            '```' + language + '\n' + program + '\n```',
          ]) {
            await site.write({ [story]: post(body + '\n\n' + secret) })
            await site.build()
            const feed: string = JSON.parse(await site.dist('feed.json')).items[0].content_text
            expect(feed).toBe('```\n' + program + '\n```')
            expect(render(feed)).toBe('<pre><code>' + encoded + '</code></pre>')
            // Only execute the fixed fixture after checking every published character.
            const code = feed.slice(4, -4)
            if (language === 'js') {
              const result = Bun.spawnSync([process.execPath, '-e', code + '\nconsole.log(high)'])
              expect(result.exitCode).toBe(0)
              expect(result.stdout.toString()).toBe('7\n')
            } else {
              expect(await Bun.$`${{ raw: code }}`.quiet().text()).toBe('<input>\n<span>OK</span>\n')
            }
          }
        }
      },
    )
  },
)

test('template code protects embedded fences and authored breaks without fencing ordinary comparisons', async () => {
  const story = 'content/posts/story.md'
  await withSite(
    {
      ...files,
      'src/templates/post.html': '<code><span>{{body}}</span></code>',
      'src/components/Snippet.html': '<span>{{slot}}<i hidden>OMIT</i></span>',
    },
    async (site) => {
      const code = 'print(1)<br>```<br>&lt;input&gt;<br>&lt;Missing /&gt;<br>'
      await site.write({ [story]: post('<Snippet>' + code + '</Snippet>') })
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).toBe('````\nprint(1)\n```\n<input>\n<Missing />\n\n````')
      expect(render(feed)).toBe('<pre><code>' + code.replaceAll('<br>', '\n') + '</code></pre>')
      await site.write({ [story]: post('<Snippet>if (low &lt; high) return high</Snippet>') })
      await site.build()
      expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('if (low < high) return high')
    },
  )
})

test.each(['<pre>{{body}}</pre>', '<code>{{body}}</code>', '<pre><code>{{body}}</code></pre>'])(
  'template code in %s keeps component examples literal on readback',
  async (layout) => {
    const story = 'content/posts/story.md'
    await withSite(
      {
        ...files,
        'src/templates/post.html': layout,
        'src/components/Copy.html': '{{slot}}',
        [story]: post('<Copy><div>Preview<br>&lt;Missing /&gt;<span hidden>OMIT</span></div></Copy>'),
      },
      async (site) => {
        await site.build()
        const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
        expect(feed).toBe('```\nPreview\n<Missing />\n```')
        expect(render(feed)).toBe('<pre><code>Preview\n&lt;Missing /&gt;</code></pre>')
        await site.write({ [story]: post(feed) })
        await site.build()
        expect(await site.dist('insights/story/index.html')).toContain(layout.replace('{{body}}', render(feed)))
      },
    )
  },
)

test.each([
  ['> Preview<br>' + quotedNote + '\n> ' + secret, 'Preview\n' + quotedNote],
  ['> Preview\n> <br>\n> \\<Missing />\n> ' + secret, 'Preview\n\\<Missing />'],
  ['<Copy>' + literalNote + '</Copy>', quotedNote],
  ['<Drop>OMIT</Drop>\n\n<Copy>' + literalNote + '</Copy>', quotedNote],
  ['<Copy><span>' + literalNote + '</span></Copy>', quotedNote],
  ['<Copy><blockquote>' + literalNote + '</blockquote></Copy>', quotedNote],
  ['<Copy><div>&#60;Note&gt;Example&lt;/Note&gt;</div></Copy>', quotedNote],
  ['<Caption label="' + literalNote + '" />', quotedNote],
  ['<Caption label="&lt;Missing value=&quot;hello&quot; /&gt;" />', '\\<Missing value="hello" />'],
  ['<Copy>' + literalNote + '<br>&lt;Missing /&gt;</Copy>', quotedNote + '\n\\<Missing />'],
  ['<Copy>Preview&#10;&#x3c;Missing /&gt;</Copy>', 'Preview\n\\<Missing />'],
  ['<Copy>-&emsp;&lt;Missing<br>/&gt;</Copy>', '-\u2003\\<Missing\n/>'],
  ['<Copy>&lt;No<span hidden>OMIT</span>te&gt;Example&lt;/Note&gt;</Copy>', quotedNote],
  ['<Copy>Preview<br><span hidden>OMIT</span>&lt;Missing /&gt;</Copy>', 'Preview\n\\<Missing />'],
  ['<Copy><ul><li>' + literalNote + '</li></ul></Copy>', '- ' + quotedNote],
  [
    '<Copy><ol start="10"><li>Outer<ul><li>&lt;Missing /&gt;</li></ul></li></ol></Copy>',
    '10. Outer\n    - \\<Missing />',
  ],
  ['<Copy>&gt; - &lt;Missing /&gt;</Copy>', '> - \\<Missing />'],
  ['<Copy>Preview ' + literalNote + '</Copy>', 'Preview <Note>Example</Note>'],
  ['<Copy>Preview<br><code>' + literalNote + '</code></Copy>', 'Preview\n`<Note>Example</Note>`'],
  ['<Copy><code>Preview&#10;' + literalNote + '</code></Copy>', '`Preview\n<Note>Example</Note>`'],
  ['<Copy><pre><code>' + literalNote + '</code></pre></Copy>', '```\n<Note>Example</Note>\n```'],
  ['<Copy>&amp;lt;Missing /&amp;gt;</Copy>', '&lt;Missing /&gt;'],
  ['<Copy>&lt;A+B and &lt;Some-thing&gt;</Copy>', '<A+B and <Some-thing>'],
])('converted feed boundaries keep examples literal on readback for %s', async (input, expected) => {
  const story = 'content/posts/story.md'
  // Exercise converted text on each side of an unchanged Markdown block.
  const surround = (value: string) => [value, publicQuote, value].join('\n\n')
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/components/Caption.html': '<div>{{label}}</div>',
      'src/components/Drop.html': '<span></span>',
      'src/templates/post.html': article,
      [story]: post(surround(input) + '\n\n' + secret),
    },
    async (site) => {
      await site.build()
      const feed = JSON.parse(await site.dist('feed.json')).items[0].content_text
      expect(feed).toBe(surround(expected))
      expect(await site.dist('insights/story/index.md')).not.toContain('\\<')
      const html = render(feed)
      expect(html).not.toMatch(/<(Note|Missing)\b/)
      await site.write({ [story]: post(feed) })
      await site.build()
      expect(await site.dist('insights/story/index.html')).toContain(`<article>${html}</article>`)
    },
  )
})

const discardedCells = '| A | B |\n| --- | --- |\n| 1 | 2 | OMIT |'
const visibleCells = '| A | B |\n| --- | --- |\n| 1 | 2 |'

test.each(['', article])(
  'feed interpretation excludes discarded cells after an escaped preview and %s',
  async (after) => {
    const story = 'content/posts/story.md'
    const example = '<Copy>&lt;Missing /&gt;</Copy>'
    const code = '`handlers[0](event)`'
    const layout = '<Frame text="{{body}}" />' + after
    await withSite(
      {
        ...files,
        'src/components/Copy.html': '{{slot}}',
        'src/components/Frame.html': '<p>{{text}}</p>',
        'src/templates/post.html': layout,
        [story]: post(example + '\n\n' + discardedCells),
      },
      async (site) => {
        for (const prefix of [example, example + '\n\n\n' + code]) {
          await site.write({ [story]: post(prefix + '\n\n' + discardedCells) })
          await site.build()
          const published = await site.dist('feed.json')
          expect(published).not.toContain('OMIT')
          expect(await site.dist('insights/story/index.html')).not.toContain('OMIT')
          const feed = JSON.parse(published).items[0].content_text
          expect(feed).toBe(prefix + '\n\n' + render(visibleCells))
          await site.write({ [story]: post(feed) })
          await site.build()
          const rebuilt = await site.dist('insights/story/index.html')
          expect(rebuilt).toContain('&lt;Missing /&gt;')
          if (after && prefix.includes(code)) expect(rebuilt).toContain('<code>handlers[0](event)</code>')
        }
      },
    )
  },
)

test.each([
  [article, publicQuote + '\n\n' + secret + '\n\n> **Same**', publicQuote + '\n\n> **Same**'],
  [article, '<Open />\n\n> **Same**\n\n<Close />\n\n' + publicQuote, publicQuote],
  [article, '<Note>\n\n> __OMIT__\n\n</Note>\n\n' + publicQuote, publicQuote],
  [article, '<Panel>Keep<slot name="extra">OMIT</slot></Panel>\n\n' + publicQuote, 'Keep\n\n' + publicQuote],
  [article, '> __Intro__\n> ' + secret + '\n\n' + publicQuote, '**Intro**\n\n' + publicQuote],
  [article, '> \\<Note>Example</Note>\n> ' + secret, '\\<Note>Example</Note>'],
  [article, '- \\<Note>Example</Note>\n- ' + secret, '- \\<Note>Example</Note>\n-'],
  [
    article,
    '<Copy><ol start="10"><li>Top<ul><li><p>Run</p>\n<pre><code>step()</code></pre></li></ul></li></ol></Copy>\n\n' +
      secret,
    '10. Top\n    - Run\n\n      ```\n      step()\n      ```',
  ],
  [article, secret + ' **Keep**\n\n' + publicQuote, '**Keep**\n\n' + publicQuote],
  [article, discardedCells + '\n\n' + secret, visibleCells],
  [article, '> ' + discardedCells.replaceAll('\n', '\n> ') + '\n\n' + secret, visibleCells],
  ['<aside hidden>{{body}}</aside>' + article + article, mixedSource, publicQuote],
  ['<dialog>{{body}}</dialog>', mixedSource, ''],
  ['<Drop>{{body}}</Drop>', mixedSource, ''],
  ['<pre>{{body | lower}}</pre><dialog>{{body}}</dialog>', mixedSource, render(mixedSource).toLowerCase()],
])('mixed post ownership in %s with %s', async (layout, body, expected) => {
  await withSite(
    {
      ...files,
      'src/components/Open.html': '<div hidden>',
      'src/components/Copy.html': '{{slot}}',
      'src/components/Close.html': '</div>',
      'src/components/Panel.html': '<aside>{{slot}}{#if full}{{slot:extra}}{/if}</aside>',
      'src/components/Drop.html': '<p>Chrome</p>',
      'src/templates/post.html': layout,
      'content/posts/story.md': post(body),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
    },
  )
})

const copyright = '&{{body | slug}};'

test.each([
  [`<Frame text="${copyright} {{body}}" />`, '<Copy />', '© <Copy />'],
  [`<Frame text="{{body}} ${copyright}" />`, '<Copy />', '<Copy /> ©'],
  [`<Poster text="${copyright} {{body}}" />`, '<Copy />', '![© <Copy />]'],
  [`<Relay text="${copyright}{{body}}${copyright}" />`, '<copy />', '©<copy />©'],
  [`<Frame text="${copyright}{{body | lower}}{{body}}" />`, '<copy />', '©<copy /><Copy />'],
  [`<Frame text="${copyright}{{body | slug}}" />`, 'copy', '©copy'],
  [`<Frame text="${copyright}&{{body | slug}}{{body | slug}}; {{body}}" />`, 'copy', '©&copycopy; <Copy />'],
  ['<Frame text="&{{body | slug}} {{body}}" />', '<Copy />', '© <Copy />'],
  [`<Frame text="${copyright}" />`, '', '©'],
  [`<p>${copyright}{{body | lower}}</p>`, '<copy />', '©<copy />'],
  [`<img ${imageSource} alt="${copyright} {{body}}">`, 'Annual plan', '![© Annual plan]'],
  [`<dialog><Frame text="${copyright} {{body}}" /></dialog>`, '', ''],
  ['<Frame text="&copy; {{body}}" />', '<Copy />', '© <Copy />'],
  ['<Frame text="&amp;{{body | slug}}; {{body}}" />', 'copy', '&copy; <Copy />'],
])('a shared entity leaves independent post copies intact in %s', async (layout, expected, visible) => {
  await withSite(
    {
      ...files,
      'src/components/Copy.html': 'Annual plan',
      'src/components/Frame.html': '<p>{{text}}</p>',
      'src/components/Poster.html': `<img ${imageSource} alt="{{text}}">`,
      'src/components/Relay.html': '<Frame text="{{text | lower}}" />',
      'src/templates/post.html': layout + '<dialog>{{body}}</dialog>',
      'content/posts/story.md': post('<Copy />'),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      const markdown = await site.dist('insights/story/index.md')
      if (visible) expect(markdown).toContain(visible)
      else expect(markdown.trim()).toBe('')
      expect(await site.dist('routes/insights/story.md')).toBe(markdown)
      expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
    },
  )
})

const partial = '<Copy>copy; Annual plan</Copy>'
const longer = partial + '\n\nVisible prose.\n\n<Note>OMIT</Note>'
const ampArticle = '<article>&{{body}}</article>'

test.each([
  [partial, ampArticle, '© Annual plan', 'Annual plan'],
  [longer, ampArticle + example, '© Annual plan\n\nVisible prose.', 'Annual plan\n\nVisible prose.'],
  [longer, '<div hidden>&{{body}}</div>', '', ''],
  ['<Copy>Annual plan &cop</Copy>', '{{body}}y;', 'Annual plan ©', 'Annual plan'],
  ['<Copy>copy; <em>Annual</em> plan &cop</Copy>', '&{{body}}y;', '© *Annual* plan ©', '*Annual* plan'],
  ['<Copy>69; Plan &#1</Copy>', '&#1{{body}}69;', '© Plan ©', 'Plan'],
  ['<Copy>F600; Plan &#x1F</Copy>', '&#x1{{body}}600;', '😀 Plan 😀', 'Plan'],
  ['<Copy>128 Plan</Copy>', '&#{{body}}', '€ Plan', 'Plan'],
  ['<Copy>copy Plan &copy</Copy>', '&{{body}};', '© Plan ©', 'Plan'],
  ['<Copy>copy; Plan &copy</Copy>', '&{{body}}=', '© Plan &copy=', 'Plan &copy'],
  ['<Copy>copy; Plan &copy</Copy>', '&{{body}}cat', '© Plan &copycat', 'Plan &copy'],
  ['<Copy>copy; Plan &copy</Copy>', '&{{body}}.', '© Plan ©.', 'Plan ©'],
  ['<Copy>copy; Plan &</Copy>', '&{{body}}{{body}}copy;', '© Plan © Plan ©', 'Plan'],
  ['<Copy>6</Copy>', '&#{{body}}{{body}}{{body}};' + example, 'ʚ', '<copy>6</copy>'],
  ['<Copy>copy; Plan &cop</Copy>', `<img ${imageSource} alt="&{{body}}y;">`, '![© Plan ©]', 'Plan'],
  ['<Copy>Plan &copy</Copy>', `<img ${imageSource} alt="{{body}}=">`, '![Plan &copy=]', 'Plan &copy'],
  ['<Copy>copycat; Plan</Copy>', '&{{body}}', '&copycat; Plan', '<Copy>copycat; Plan</Copy>\n'],
  ['<Copy>copy=1 Plan</Copy>', '&{{body}}', '&copy=1 Plan', '<Copy>copy=1 Plan</Copy>\n'],
  ['<Copy>bogus; Plan</Copy>', '&{{body}}', '&bogus; Plan', '<Copy>bogus; Plan</Copy>\n'],
  ['<Copy>z; Plan</Copy>', '&#x{{body}}', '&#xz; Plan', '<Copy>z; Plan</Copy>\n'],
  ['<Copy>Plan</Copy>', '&#{{body}}', '&#Plan', '<Copy>Plan</Copy>\n'],
  [longer, '<article>&amp;{{body}}</article>', '&copy; Annual plan', 'copy; Annual plan\n\nVisible prose.'],
])('only the shared reference is removed from %s in %s', async (body, layout, visible, expected) => {
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/templates/post.html': layout,
      'content/posts/story.md': post(body),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      const markdown = await site.dist('insights/story/index.md')
      if (visible) expect(markdown).toContain(visible)
      else expect(markdown.trim()).toBe('')
      expect(await site.dist('routes/insights/story.md')).toBe(markdown)
      expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
    },
  )
})

const clippedSlug = '-annual-plan-copy'
const withEntities = `&#x1f600;&NotEqualTilde; ${copyright} {{body}}`

test.each([
  [`<p>${copyright}</p>`, clippedSlug],
  [`<Frame text="${copyright}" />`, clippedSlug],
  [`<Frame text="${withEntities}" />`, clippedSlug],
  [`<Lower text="${withEntities}" />`, clippedSlug],
  [`<Slug text="${copyright}" />`, 'annual-plan-copy'],
  [`<Poster text="${withEntities}" />`, clippedSlug],
  [`<Image src="pic" alt="${withEntities}" />`, clippedSlug],
  [`<img ${imageSource} alt="${copyright}">`, clippedSlug],
])('the first copy retains text after the shared reference in %s', async (layout, expected) => {
  await withSite(
    {
      ...files,
      'src/components/Copy.html': '{{slot}}',
      'src/components/Frame.html': '<p>{{text}}</p>',
      'src/components/Lower.html': '<Frame text="{{text | lower}}" />',
      'src/components/Slug.html': '<p>{{text | slug}}</p>',
      'src/components/Poster.html': `<img ${imageSource} alt="Poster: {{text}}">`,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/images/pic.png': picture,
      'src/templates/post.html': layout + '<dialog>{{body}}</dialog>',
      'content/posts/story.md': post('<Copy>Annual plan</Copy>'),
    },
    async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('feed.json'))).toMatchObject({ items: [{ content_text: expected }] })
      const markdown = await site.dist('insights/story/index.md')
      expect(markdown).toContain(expected)
      expect(await site.dist('routes/insights/story.md')).toBe(markdown)
      expect(await site.dist('llms-full.txt')).toContain(markdown.trim())
    },
  )
})

test.each(['<code>{{body}}</code>', '<code><span>{{body}}</span></code>', '<Snippet>{{body}}</Snippet>'])(
  'the feed preserves significant whitespace inside template code in %s',
  async (layout) => {
    const story = 'content/posts/story.md'
    await withSite(
      {
        ...files,
        'src/templates/post.html': layout,
        'src/components/Copy.html': '{{slot}}',
        'src/components/Snippet.html': '<code>{{slot}}</code>',
        [story]: post('<Copy>str.replaceAll("&nbsp;", " ")<span hidden>OMIT</span></Copy>'),
      },
      async (site) => {
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('str.replaceAll("\u00a0", " ")')
        await site.write({ [story]: post('<Copy>&Tab;<i hidden>OMIT</i>echo hello</Copy>') })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('\techo hello')
        await site.write({ [story]: post('<Copy><br>print(1)<br><i hidden>OMIT</i></Copy>') })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('print(1)')
        await site.write({ [story]: post('<Copy>if active:\n    print(1)<span hidden>OMIT</span></Copy>') })
        await site.build()
        expect(JSON.parse(await site.dist('feed.json')).items[0].content_text).toBe('if active:\n    print(1)')
      },
    )
  },
)
