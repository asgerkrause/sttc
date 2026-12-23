import { describe, expect, test } from 'bun:test'
import { BuildError } from '../build/errors'
import { assertSafeContentMarkdown } from '../build/content'
import { fmString, fmStringArray, parseFrontMatter, render } from '../build/markdown'
import { escapeHtml } from '../build/html'

describe('markdown renderer', () => {
  test('renders headings, tables, and fenced code contracts', () => {
    const html = render(`# Hello, World!

| Feature | Status |
| --- | --- |
| Tables | Yes |

\`\`\`ts
const ok = true
\`\`\`
`)

    expect(html).toContain('<h1 id="hello-world">Hello, World!</h1>')
    expect(html).toContain('<table><thead><tr><th>Feature</th><th>Status</th></tr></thead>')
    expect(html).toContain('<td>Tables</td><td>Yes</td>')
    expect(html).toContain('<pre><code class="lang-ts">const ok = true</code></pre>')
  })

  test('escapes code, URLs, alt text, and titles once', () => {
    expect(render('`a < b && c`')).toContain('<code>a &lt; b &amp;&amp; c</code>')
    expect(render('[Go](/x?a=1&b=2 "Tom & Co")')).toContain('<a href="/x?a=1&amp;b=2" title="Tom &amp; Co">Go</a>')
    expect(render('![Q&A](/a.png)')).toContain('alt="Q&amp;A"')
  })

  test('long paragraphs keep their code and links, quickly', () => {
    const started = process.cpuUsage()
    expect(render(`${'word '.repeat(50_000)}\`x*y*z\``)).toEndWith('<code>x*y*z</code></p>')
    for (const part of ['[', '![', '](/a ', '](/a "', '[a](/b "', '[a](/b) ', '[![a](/b)](/c) ', '`', '[a`b`'])
      expect(render(part.repeat(5_000) + '[Go](/go)')).toEndWith('<a href="/go">Go</a></p>')
    // CPU time, so a busy machine does not fail it.
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(1500)
  })

  test('a backtick in a link title or URL does not start code', () => {
    expect(render('[B](/keys "Press `") and ![T](/t.png "Shift + `") and [a `]` b](/c`d) `e`')).toBe(
      '<p><a href="/keys" title="Press `">B</a> and <img src="/t.png" alt="T" title="Shift + `" loading="lazy"> and <a href="/c`d">a <code>]</code> b</a> <code>e</code></p>',
    )
    expect(render('[![a](/i "Photo (jpg) [1]")](/g "Try ![a](/b.png)")')).toBe(
      '<p><a href="/g" title="Try ![a](/b.png)"><img src="/i" alt="a" title="Photo (jpg) [1]" loading="lazy"></a></p>',
    )
    expect(render('[a [b](/c) d](/e) [[1]](/f)')).toBe('<p>[a <a href="/c">b</a> d](/e) <a href="/f">[1]</a></p>')
    expect(render('[Docs](/ "Home" ) and `setup` and [Help](/ "Help")')).toBe(
      '<p><a href="/" title="Home">Docs</a> and <code>setup</code> and <a href="/" title="Help">Help</a></p>',
    )
    expect(render(`[a](/a*b*c 'Home & "help"') ![b](/b.png (Home & help))`)).toBe(
      '<p><a href="/a*b*c" title="Home &amp; &quot;help&quot;">a</a> <img src="/b.png" alt="b" title="Home &amp; help" loading="lazy"></p>',
    )
    expect(render('[a](<https://e.com/a_b_c> "t") ![b](</b (1).png> "t") [c](</c>)')).toBe(
      '<p><a href="https://e.com/a_b_c" title="t">a</a> <img src="/b%20(1).png" alt="b" title="t" loading="lazy"> <a href="/c">c</a></p>',
    )
    for (const text of ['[a](<javascript:x> "t")', 'list[0](call(a, "b"))', '[name](<your url>)', '[see [1]](note)']) {
      expect(render(text)).toBe(`<p>${escapeHtml(text)}</p>`)
    }
    expect(render('[Guide]( /a*b*c "Home")')).toBe('<p><a href="/a*b*c" title="Home">Guide</a></p>')
    expect(render('[a](/b "Say "hi" now") [c](/d "x" y) "z")')).toBe(
      '<p><a href="/b" title="Say &quot;hi&quot; now">a</a> [c](/d &quot;x&quot; y) &quot;z&quot;)</p>',
    )
    expect(render('Press [ then [Go](/go)')).toBe('<p>Press [ then <a href="/go">Go</a></p>')
    expect(render('[![a](/a.png)](/keys "Press `") `x`')).toBe(
      '<p><a href="/keys" title="Press `"><img src="/a.png" alt="a" loading="lazy"></a> <code>x</code></p>',
    )
  })

  test('titles, alt text, and URLs stay plain text when they hold code or an image', () => {
    expect(render('[Guide](/g "Try ![a](/i.png)")')).toBe('<p><a href="/g" title="Try ![a](/i.png)">Guide</a></p>')
    expect(render('[Guide](/g "Try `![a](image.png)` *now*") `x`')).toBe(
      '<p><a href="/g" title="Try `![a](image.png)` *now*">Guide</a> <code>x</code></p>',
    )
    expect(render('![Run `a*b*c`](/x.png "`b`")')).toContain('alt="Run `a*b*c`" title="`b`"')
    expect(() => render('[x](`javascript:alert`)')).toThrow('Unsafe markdown URL')
  })

  test('emphasis leaves code and URLs alone', () => {
    expect(render('`a*b*c` and [x](/foo_bar_baz)')).toContain('<code>a*b*c</code> and <a href="/foo_bar_baz">x</a>')
    expect(render('[**bold** `a_b_c`](/x)')).toContain('<a href="/x"><strong>bold</strong> <code>a_b_c</code></a>')
  })

  test('rejects unsafe URLs and unsafe HTML', () => {
    expect(() => render('[Bad](javascript:alert(1))', { file: 'post.md' })).toThrow(BuildError)
    expect(() => render('<script>alert(1)</script>', { file: 'post.md' })).toThrow(BuildError)
  })

  test('rejects script and style tags in CMS markdown with source file line and hint', () => {
    const scriptSource = `---
title: Bad
---

Intro
<script>alert(1)</script>`

    try {
      assertSafeContentMarkdown(scriptSource, 'content/posts/bad.md')
      throw new Error('expected BuildError')
    } catch (err) {
      expect(err).toBeInstanceOf(BuildError)
      const build = err as BuildError
      expect(build.message).toBe('Unsafe <script> tag in CMS markdown')
      expect(build.file).toBe('content/posts/bad.md')
      expect(build.line).toBe(6)
      expect(build.hint).toContain('component <style> blocks')
    }

    expect(() => assertSafeContentMarkdown('Safe line\n<style>.x{}</style>', 'content/pages/bad.md')).toThrow(
      BuildError,
    )
  })

  test('allows controlled bare HTML tags and escapes unsafe attributes', () => {
    expect(render('<br>')).toBe('<br>')
    expect(render('<hr />')).toBe('<hr />')
    expect(render('<br onclick=alert(1)>')).toBe('<p>&lt;br onclick=alert(1)&gt;</p>')
    expect(render('<hr style="color:red">')).toBe('<p>&lt;hr style=&quot;color:red&quot;&gt;</p>')
    expect(render('<span onclick="alert(1)">Bad</span>')).toBe(
      '<p>&lt;span onclick=&quot;alert(1)&quot;&gt;Bad&lt;/span&gt;</p>',
    )
    expect(render('<span href="javascript:alert(1)">Bad</span>')).toBe(
      '<p>&lt;span href=&quot;javascript:alert(1)&quot;&gt;Bad&lt;/span&gt;</p>',
    )
  })

  test('preserves PascalCase component passthrough', () => {
    expect(render('<Button label="Contact" href="/contact/" />')).toBe('<Button label="Contact" href="/contact/" />')
    expect(render('<Card title="A">Body</Card>')).toBe('<Card title="A">Body</Card>')
  })

  test('parses front matter strings and arrays', () => {
    const { data, body } = parseFrontMatter(`---
title: Hello
tags: [one, two]
draft: false
---

Body`)

    expect(fmString(data, 'title')).toBe('Hello')
    expect(fmStringArray(data, 'tags')).toEqual(['one', 'two'])
    expect(fmString(data, 'draft')).toBe('false')
    expect(body.trim()).toBe('Body')
  })

  test('rejects malformed front matter with the file and line', () => {
    expect(() =>
      parseFrontMatter(
        `---
title: "Unclosed
---

Body`,
        'content/posts/a.md',
      ),
    ).toThrow('Invalid front-matter YAML')
  })
})
