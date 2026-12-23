import { describe, expect, test } from 'bun:test'
import { BuildError } from '../build/errors'
import { autoGenerateIndexes } from '../build/generated-routes'
import { normalizeContentTags, type ContentRoute } from '../build/content'
import { slugify } from '../build/markdown'
import type { RouteOwner } from '../build/route-graph'
import { components, htmlTokens, parseAttrs, readAttr } from '../build/tags'

const nextComponent = (html: string, file?: string) => components(html, file).next().value ?? null

describe('component tag parser', () => {
  test('parses attrs including boolean flags', () => {
    expect(parseAttrs(' title="Hello" disabled data-id="x"')).toEqual({
      title: 'Hello',
      disabled: '1',
      'data-id': 'x',
    })
  })

  test('finds self-closing component tags', () => {
    const match = nextComponent('<section><Image src="hero" /></section>')

    expect(match?.name).toBe('Image')
    expect(match?.attrs).toEqual({ src: 'hero' })
    expect(match?.selfClosing).toBe(true)
    expect(match?.children).toBe('')
  })

  test('finds paired tags with children', () => {
    const match = nextComponent('<Card title="One"><p>Body</p></Card>')

    expect(match?.name).toBe('Card')
    expect(match?.selfClosing).toBe(false)
    expect(match?.children).toBe('<p>Body</p>')
    expect(match?.full).toBe('<Card title="One"><p>Body</p></Card>')
  })

  test('handles nested same-name component pairs', () => {
    const match = nextComponent('<Card><Card>Inner</Card><p>Outer</p></Card>')

    expect(match?.children).toBe('<Card>Inner</Card><p>Outer</p>')
    expect(match?.full).toBe('<Card><Card>Inner</Card><p>Outer</p></Card>')
  })

  test('throws on missing close tag', () => {
    expect(() => nextComponent('<Card>Missing close')).toThrow(BuildError)
  })

  test('rejects single-quoted and unquoted attributes with file, line, and tag', () => {
    for (const tag of ["<Card title='x' />", '<Card title=y />', "<Card title='x'>Body</Card>"]) {
      let error: unknown
      try {
        nextComponent(`<p>Intro</p>\n${tag}`, 'src/pages/page.html')
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(BuildError)
      const build = error as BuildError
      expect(build.file).toBe('src/pages/page.html')
      expect(build.line).toBe(2)
      expect(build.message).toContain('<Card />')
    }
  })

  test('accepts double-quoted values, bare flags, and values containing >', () => {
    const match = nextComponent('<Card title="a > b" open data-id="x"/>')
    expect(match?.attrs).toEqual({ title: 'a > b', open: '1', 'data-id': 'x' })
    expect(match?.selfClosing).toBe(true)
    expect(nextComponent('<Card>\n<Card title="in" />\n</Card>')?.children).toBe('\n<Card title="in" />\n')
  })

  test('skips components in comments and scripts', () => {
    const inert = '<!-- <Gone /> --><script>const t = "<Gone />"</script>'
    expect(nextComponent(inert)).toBeNull()
    expect(nextComponent(`${inert}<Card>a<!-- </Card> -->b</Card>`)?.children).toBe('a<!-- </Card> -->b')
  })

  test('finds components inside attribute values and CDATA', () => {
    for (const html of [
      '<iframe srcdoc="<Card />"></iframe>',
      `<iframe srcdoc='<Card title="x" />'></iframe>`,
      '<iframe srcdoc="<Card title="x" />"></iframe>',
      '<svg><![CDATA[<Card />]]></svg>',
    ])
      expect(nextComponent(html)?.name).toBe('Card')
    expect([...components('<script src="/<Card />/a.js">"<Gone />"</script><Card />')]).toHaveLength(2)
    for (const html of [
      '<script src="/<Card>a</Card>/a.js">"<Gone />"</script><Card />',
      '<p <Card /> title="Map<K, V">m</p><Card />',
      '<script src="/<Card><slot name="lang">en</slot></Card>/a.js">"<Gone />"</script><Card />',
      '<script data-base=/<Card>a > b</Card>/>"<Gone />"</script><Card />',
      '<script data-a="<b><Card title="y" /></b>" data-b="<Card />">"<Gone />"</script>',
      `<textarea data-a='<b>' data-b="<Card title="y" /> > " data-c="<Card />"> <!-- </textarea>`,
      `<iframe srcdoc='<Card title="It's here" />'>Map<K, V></iframe><Card />`,
      `<script data-q="<Card q="?q='90s" />">"<Gone />"</script><Card />`,
      `<iframe srcdoc='<Card><!-- </Card> --><style><Card></style>a</Card>'>Map<K, V></iframe><Card />`,
      '<svg><script><![CDATA["</script><Gone />"]]></script><Card /></svg><Card />',
      '<svg><style><!-- </style><Gone /> --></style><Card /></svg><Card />',
      '<script>"<!--" + "<script></script><Gone />"</script><Card /><Card />',
      '<script>"<!-->" + "<script>"</script><Card /><Card />',
      '<textarea <Card />>Map<K, V><!-- </textarea><Card />',
      '<textarea data-base=/docs/<Card />/>Map<K, V><!-- </textarea><Card />',
      '<script data-base=/docs/<Card />/>"<Gone />"</script><Card />',
      '<head><svg <Card />><title><!-- <Gone /> --></title></svg></head><Card />',
    ]) {
      expect([...components(html)].map(({ name }) => name)).toEqual(['Card', 'Card'])
    }
    expect(nextComponent('<iframe srcdoc="<Card>a</Card>"></iframe>')?.children).toBe('a')
    for (const children of ['<sCript>"</Card>"</sCript>a', '<STYLE></Card></STYLE>a', '<Script>a</Script>'])
      expect(nextComponent(`<iframe srcdoc="<Card>${children}</Card>"></iframe>`)?.children).toBe(children)
    expect(nextComponent('<Card title="<Card>">a</Card>')?.children).toBe('a')
    expect([...htmlTokens('<svg><![CDATA[<main></main><!--]]></svg>')]).toHaveLength(2)
  })

  test('keeps its place after a component inside a text element, CDATA, or an attribute', () => {
    for (const html of [
      '<textarea><Card /> a <script> tag</textarea><Card /><script>1</script>',
      '<textarea><Card>a</Card> <!-- note</textarea><Card />',
      '<svg><![CDATA[<Card /> <!-- ]]></svg><Card />',
      '<div data-a="<Card />" data-b="<!--">x</div><Card />',
    ])
      expect([...components(html)].map((match) => match.name)).toEqual(['Card', 'Card'])
  })

  test('leaves comparison signs and generics in text alone', () => {
    for (const text of ['Map<K, V', 'x <B', 'a <B && c', 'List<String, Number>'])
      expect(
        nextComponent(`<p title="${text}" class="a">x</p><textarea>${text}</textarea><svg><![CDATA[${text}]]></svg>`),
      ).toBeNull()
    expect(nextComponent('<p title="a <B c" data-html="<Card />">x</p>')?.name).toBe('Card')
  })

  test('rejects a component whose last quote never closes', () => {
    expect(() => nextComponent('<h1>Hi</h1>\n<Note text="Hello />\n<p>After</p>', 'src/pages/a.html')).toThrow(
      '<Note /> has malformed attributes: <Note text="Hello />',
    )
    expect(() => nextComponent('<textarea><Card title="bad /></textarea><p title="x">y</p>')).toThrow(
      '<Card /> has malformed attributes',
    )
    for (const html of [
      `<iframe srcdoc='<Card title="bad />' loading=lazy hidden></iframe><p>Type " /> here</p>`,
      '<textarea><Card title="bad /></textarea><textarea>Type " /> here</textarea>',
    ]) {
      expect(() => nextComponent(html)).toThrow('<Card /> has malformed attributes')
    }
    expect(() => nextComponent('<textarea><Card title="bad /></textarea><p>Type " /> here</p>')).toThrow(
      '<Card /> has malformed attributes',
    )
    expect(() => nextComponent('<svg><![CDATA[<Card title="bad />]]></svg><p>Type " /> here</p>')).toThrow(
      '<Card /> has malformed attributes',
    )
    expect(() => nextComponent(`<iframe srcdoc='<Card title="bad />'></iframe><p>Type " /> here</p>`)).toThrow(
      '<Card /> has malformed attributes',
    )
    expect(() => nextComponent(`<iframe srcdoc='<Card open title="bad />'></iframe>`)).toThrow(
      '<Card /> has malformed attributes',
    )
    expect(() => nextComponent('<iframe srcdoc="<Card title=x />"></iframe>')).toThrow(
      '<Card /> has malformed attributes',
    )
  })

  test('closes a script in any letter case and stays fast on unfinished tags', () => {
    expect(nextComponent('<script src="/a.js"></SCRIPT ><Card />')?.name).toBe('Card')
    expect(nextComponent('<sCript>"<Gone />"</sCript><Card />')?.name).toBe('Card')
    expect(nextComponent('<Script src="/a.js" />')?.name).toBe('Script')
    const started = process.cpuUsage()
    for (const tail of [
      'x'.repeat(50_000),
      ' a'.repeat(25_000),
      ' a="b"'.repeat(8_000),
      '<a'.repeat(5_000),
      '><script>'.repeat(5_000),
    ])
      expect(nextComponent(`<a${tail}`)).toBeNull()
    // CPU time, so a busy machine does not fail it.
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(1500)
  })

  test('leaves out only plain tags that are not wanted', () => {
    const html =
      '<head><title>a</title></head><!-- c --><p><h1>b</h1><a href="/">c</a><Card /><textarea></p></textarea>'
    const names = [...htmlTokens(html, 0, /^h1$/)].map(({ kind, name }) => `${kind} ${name}`.trim())
    expect(names.join()).toBe(
      'open head,open title,close title,close head,comment,open h1,close h1,open a,open Card,open textarea,close textarea',
    )
  })

  test('reads a self-closed SVG style and literal markup in a text element', () => {
    for (const inert of [
      '<svg><style/></svg><style>a{}</style>',
      '<svg><script href="/graph.js" /></svg><script>1</script>',
      '<textarea>Paste a <script> or <!-- tag, <b title=" </textarea><script>1</script>',
      '<head><title>How <style> works</title><style>a{}</style>',
      '<script data-base=/docs/>"<Gone />"</script>',
    ])
      expect(nextComponent(`${inert}<Card />`)?.name).toBe('Card')
    expect(nextComponent('<textarea>a <!-- <Card /></textarea>')?.name).toBe('Card')
    expect(nextComponent('<title>a<!-- <Gone /> --></title><Card />')?.name).toBe('Card')
    expect(nextComponent('<svg><title>a<!-- <title>b</title> <Gone /> --></title></svg><Card />')?.name).toBe('Card')
    expect(
      nextComponent('<head><template><svg><title>a<!-- <Gone /> --></title></svg></template></head><Card />')?.name,
    ).toBe('Card')
    expect(nextComponent('<head><svg/><title>a <!-- <Card /></title></head>')?.name).toBe('Card')
    expect(nextComponent('<Title>a <!-- </Title> --></Title>')?.children).toBe('a <!-- </Title> -->')
    expect([...htmlTokens('<img src=/a/><br/><hr class="x" />')].map((token) => token.selfClosing)).toEqual([
      false,
      true,
      true,
    ])
  })

  test('reports tags in order with their attributes', () => {
    const html = `<a href='/x?a>b' data-href="/no" HREF=/two>t</a><!-- <b> --><style>a>b{}</style><br/>`
    const tokens = [...htmlTokens(html)]
    expect(tokens.map((token) => `${token.kind} ${token.name}`)).toEqual([
      'open a',
      'close a',
      'comment ',
      'raw style',
      'open br',
    ])
    expect(tokens[3]?.body).toBe('a>b{}')
    const attrs = tokens[0]?.attrs ?? ''
    expect(readAttr(attrs, 'href')).toBe('/x?a>b')
    expect(readAttr(' data-href="/no" alt', 'href')).toBeUndefined()
    expect(readAttr(' data-href="/no" alt', 'alt')).toBe('')
  })

  test('normalizes content tag labels separately from route slugs', () => {
    expect(slugify('R&D <SEO>')).toBe('r-d-seo')
    expect(normalizeContentTags([' Case Study ', 'case-study', 'R&D <SEO>', '!!!'])).toEqual([
      'Case Study',
      'R&D <SEO>',
    ])
  })

  test('generated tag routes use safe slugs and escaped display labels', async () => {
    const bodies = new Map<string, string>()
    const routeGraph = {
      async compose(owner: RouteOwner, body: string) {
        bodies.set(owner.slug, body)
        return { route: owner, html: body }
      },
    }
    const post: ContentRoute = {
      slug: 'insights/post',
      body: '',
      source: 'content/posts/post.md',
      data: { title: 'Post', date: '2026-06-18', description: 'Desc' },
      collection: 'posts',
      markdown: '',
      tags: ['R&D <SEO>'],
      draft: false,
    }

    await autoGenerateIndexes(routeGraph, [post])

    expect(bodies.has('tags/r-d-seo')).toBe(true)
    expect(bodies.get('tags/r-d-seo')).toContain('<h1>Tag: <code>R&amp;D &lt;SEO&gt;</code></h1>')
    expect(bodies.get('tags')).toContain('<a href="/tags/r-d-seo/">R&amp;D &lt;SEO&gt;</a>')
  })
})
