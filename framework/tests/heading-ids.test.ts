import { describe, expect, test } from 'bun:test'
import { BuildError } from '../build/errors'
import { ensureHeadingIds } from '../build/heading-ids'

describe('ensureHeadingIds', () => {
  test('adds ids to bare h1/h2', () => {
    expect(ensureHeadingIds('<h1>Hello</h1><h2>World</h2>', 'src/pages/index.html')).toBe(
      '<h1 id="hello">Hello</h1><h2 id="world">World</h2>',
    )
  })

  test('keeps existing ids', () => {
    const html = '<h1 id="top">Hello</h1><h2 class="x" id="section-two">World</h2>'
    expect(ensureHeadingIds(html, 'src/pages/index.html')).toBe(html)
  })

  test('slugifies inner tags', () => {
    expect(ensureHeadingIds('<h2>Hello <code>API</code></h2>', 'src/pages/index.html')).toBe(
      '<h2 id="hello-api">Hello <code>API</code></h2>',
    )
  })

  test('terminates when a page holds several scripts', () => {
    const html = '<script>1</script><script>2</script>'
    expect(ensureHeadingIds(`${html}<h2>Hello</h2>`, 'src/pages/index.html')).toBe(`${html}<h2 id="hello">Hello</h2>`)
  })

  test('throws BuildError on collision', () => {
    try {
      ensureHeadingIds('<h2>Hello</h2><h2>Hello</h2>', 'src/pages/about.html')
      throw new Error('expected BuildError')
    } catch (err) {
      expect(err).toBeInstanceOf(BuildError)
      const build = err as BuildError
      expect(build.message).toBe('Duplicate heading id "hello"')
      expect(build.file).toBe('src/pages/about.html')
      expect(build.hint).toBe('Set an explicit unique id on one of the colliding headings.')
    }

    expect(() => ensureHeadingIds('<h2 id="hello">Intro</h2><h2>Hello</h2>', 'src/pages/about.html')).toThrow(
      BuildError,
    )
  })

  test('leaves empty/unslugable headings unchanged', () => {
    const html = '<h2></h2><h3>!!!</h3><h4>&amp;</h4>'
    expect(ensureHeadingIds(html, 'src/pages/index.html')).toBe(html)
  })

  test('ignores commented headings and comment text', () => {
    const html = '<!-- <h2>Team</h2> --><h2>Team<!-- <b>x</b> --></h2>'
    expect(ensureHeadingIds(html, 'src/pages/index.html')).toBe(html.replace('--><h2>', '--><h2 id="team">'))
  })

  test('leaves script and style text out of a heading id', () => {
    expect(
      ensureHeadingIds('<h2>Hi<script>track()</script><style>h2{top:0}</style> there</h2>', 'test.html'),
    ).toContain('<h2 id="hi-there">')
  })

  test('leaves attribute values out of a heading id', () => {
    for (const html of [
      '<h2><span title="a > b">Hello</span></h2>',
      `<h2><img alt='x > y' src=/a.png>Hello</h2>`,
      '<h2><a href="/x" title="</h2> > <b>">Hel<b>lo</b></a></h2>',
      '<h2><a title="<H2>x</H2> > y">Hello</a></h2>',
    ]) {
      expect(ensureHeadingIds(html, 'test.html')).toBe(html.replace('<h2>', '<h2 id="hello">'))
    }
    expect(ensureHeadingIds('<h2>a < b > c</h2>', 'test.html')).toBe('<h2 id="a-c">a < b > c</h2>')
  })

  test('reads an id only from the id attribute', () => {
    const page = 'src/pages/index.html'
    expect(ensureHeadingIds('<h2 title="Your id=42">Team</h2>', page)).toBe(
      '<h2 title="Your id=42" id="team">Team</h2>',
    )
    expect(ensureHeadingIds('<h2 title="a > b">Team</h2>', page)).toBe('<h2 title="a > b" id="team">Team</h2>')
    const kept = `<h2 id='one'>Team</h2><h2 id=two>Team</h2><h2 id="">A</h2><h2 id="">B</h2>`
    expect(ensureHeadingIds(kept, page)).toBe(kept)
  })

  test('does not rewrite headings inside svg/script', () => {
    const html = '<svg><h2>Chart</h2></svg><script>const html = "<h2>Nope</h2>"</script><h2>Visible</h2>'
    expect(ensureHeadingIds(html, 'src/pages/index.html')).toBe(
      '<svg><h2>Chart</h2></svg><script>const html = "<h2>Nope</h2>"</script><h2 id="visible">Visible</h2>',
    )
  })
})
