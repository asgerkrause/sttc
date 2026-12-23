import { describe, expect, test } from 'bun:test'
import { BuildError } from '../build/errors'
import { ensureHeadingIds } from '../build/heading-ids'
import { parseFrontMatter, render } from '../build/markdown'

function failure(src: string, line?: number) {
  try {
    render(src, { file: 'post.md', line })
  } catch (error) {
    if (error instanceof BuildError) return error
    throw error
  }
  throw new Error(`expected a BuildError for ${src}`)
}

describe('code in markdown', () => {
  test('a fence takes any info string', () => {
    expect(render('```c++\nint x = 1;\n```\n\nAfter **bold**')).toBe(
      '<pre><code class="lang-c++">int x = 1;</code></pre>\n<p>After <strong>bold</strong></p>',
    )
    expect(render('```ts title="a.ts"\nlet a\n```')).toBe('<pre><code class="lang-ts">let a</code></pre>')
    expect(render('````md\n```js\n```\n````')).toBe('<pre><code class="lang-md">```js\n```</code></pre>')
    expect(render('```\nopen\n\nstill')).toBe('<pre><code>open\n\nstill</code></pre>')
  })

  test('a fence indented 4 or more spaces is text, and the rest of the post still renders', () => {
    const rest = '<h2 id="next">Next</h2>\n<p>More <strong>text</strong>.</p>'
    for (const indent of ['    ', '\t', '      '])
      expect(render(`Run:\n\n${indent}\`\`\`sh\n${indent}bun i\n${indent}\`\`\`\n\n## Next\n\nMore **text**.`)).toMatch(
        new RegExp(`^<p>Run:</p>\\n<p><code>sh\\s+bun i\\s+</code></p>\\n${rest.replace('.</p>', '\\.</p>')}$`),
      )
    expect(render('- a\n\n      ```js\n      x\n      ```\n\n  **b**\n- c')).toEndWith(
      '<p><strong>b</strong></p></li><li><p>c</p></li></ul>',
    )
    // A fence of a nested list still ends the outer item's text.
    expect(render('- a\n  - b\n    - c\n      ```\n      x\nend')).toEndWith('</li></ul>\n<p>end</p>')
  })

  test('code and comparisons are not scanned for unsafe HTML or URLs', () => {
    expect(render('Stop when x < input holds.')).toBe('<p>Stop when x &lt; input holds.</p>')
    expect(render('```html\n<form action="/x"></form>\n<style>a{}</style>\n```')).toContain('&lt;form action')
    expect(render('`<script>` and `run[name](event)` and `` `<form>` ``')).toBe(
      '<p><code>&lt;script&gt;</code> and <code>run[name](event)</code> and <code>`&lt;form&gt;`</code></p>',
    )
    for (const src of [
      '<form action="/x">',
      'a <iframe src="/x"></iframe>',
      '- a\n  > <input name="x">',
      '<!-- <form> -->',
    ])
      expect(failure(src).message).toStartWith('Unsafe <')
  })
})

describe('inline markdown', () => {
  test('emphasis follows the CommonMark delimiter rules', () => {
    expect(render('Set DATABASE_URL and API_KEY.')).toBe('<p>Set DATABASE_URL and API_KEY.</p>')
    expect(render('The box is 5 * 3 * 2 cm.')).toBe('<p>The box is 5 * 3 * 2 cm.</p>')
    expect(render('_my_name_ __a_b__ ***x*** **a *b* c**')).toBe(
      '<p><em>my_name</em> <strong>a_b</strong> <em><strong>x</strong></em> <strong>a <em>b</em> c</strong></p>',
    )
  })

  test('a backslash escapes punctuation outside code', () => {
    expect(render('\\*a\\* snake\\_case \\[x](/y) \\<br> \\d `\\*`')).toBe(
      '<p>*a* snake_case [x](/y) &lt;br&gt; \\d <code>\\*</code></p>',
    )
    expect(render('| a | b |\n| --- | --- |\n| x \\| y | z |')).toContain('<td>x | y</td><td>z</td>')
  })

  test('URLs keep balanced parentheses', () => {
    expect(render('[w](https://en.wikipedia.org/wiki/Foo_(bar)) ![p](/p(2).jpg "t")')).toBe(
      '<p><a href="https://en.wikipedia.org/wiki/Foo_(bar)">w</a> <img src="/p(2).jpg" alt="p" title="t" loading="lazy"></p>',
    )
  })

  test('a bracket closes the nearest one still open', () => {
    expect(render('[a [b] *c*](/d) [e [f](/g) h](/i)')).toBe(
      '<p><a href="/d">a [b] <em>c</em></a> [e <a href="/g">f</a> h](/i)</p>',
    )
    expect(render('[a](/b\\)c "say \\"hi\\"") ![`x` \\*](/d)')).toBe(
      '<p><a href="/b)c" title="say &quot;hi&quot;">a</a> <img src="/d" alt="`x` *" loading="lazy"></p>',
    )
  })

  test('a title ends at its own quote', () => {
    expect(render('![a](/b "[" ) ![c](/d "e)")')).toBe(
      '<p><img src="/b" alt="a" title="[" loading="lazy"> <img src="/d" alt="c" title="e)" loading="lazy"></p>',
    )
    expect(render('[a](/b "c" x) [d](/e "f "g" h")')).toBe(
      '<p>[a](/b &quot;c&quot; x) <a href="/e" title="f &quot;g&quot; h">d</a></p>',
    )
  })

  test('bare allowlisted tags render inline when they pair up', () => {
    expect(render('E = mc<sup>2</sup>, <kbd>K</kbd>, one<br>two')).toBe(
      '<p>E = mc<sup>2</sup>, <kbd>K</kbd>, one<br>two</p>',
    )
    expect(render('a <small> b and <sup onclick="x()">c</sup>')).toBe(
      '<p>a &lt;small&gt; b and &lt;sup onclick=&quot;x()&quot;&gt;c&lt;/sup&gt;</p>',
    )
    expect(render('![m<sup>2</sup>](/a.png)')).toContain('alt="m2"')
  })
})

describe('lists', () => {
  test('simple lists keep their output', () => {
    expect(render('- a\n- **b**\n* c')).toBe('<ul><li>a</li><li><strong>b</strong></li><li>c</li></ul>')
    expect(render('1. a\n2. b')).toBe('<ol><li>a</li><li>b</li></ol>')
    expect(render('- # a\n- 2019. b\n- > 5')).toBe('<ul><li># a</li><li>2019. b</li><li>&gt; 5</li></ul>')
    expect(render('- a\n---')).toBe('<ul><li>a</li></ul>\n<hr>')
  })

  test('numbers survive', () => {
    expect(render('1. Install\n\n2. Build')).toBe('<ol><li><p>Install</p></li><li><p>Build</p></li></ol>')
    expect(render('3. c\n4. d')).toBe('<ol start="3"><li>c</li><li>d</li></ol>')
    expect(render('founded in\n1984. It moved')).toBe('<p>founded in 1984. It moved</p>')
    expect(render('steps\n1. a')).toBe('<p>steps</p>\n<ol><li>a</li></ol>')
  })

  test('items hold nested lists, wrapped lines, and code', () => {
    expect(render('- Fruit\n  - Apple\n  - Pear\n- Bread')).toBe(
      '<ul><li>Fruit\n<ul><li>Apple</li><li>Pear</li></ul></li><li>Bread</li></ul>',
    )
    expect(render('- a long item that\n  wraps\nand wraps\n- next')).toBe(
      '<ul><li>a long item that wraps and wraps</li><li>next</li></ul>',
    )
    expect(render('1. a\n\t- tab\n2. b')).toBe('<ol><li>a\n<ul><li>tab</li></ul></li><li>b</li></ol>')
    expect(render('1. a\n\n   ```sh\n   bun i\n\n   ls\n   ```\n2. b\n\nend')).toBe(
      '<ol><li><p>a</p>\n<pre><code class="lang-sh">bun i\n\nls</code></pre></li><li><p>b</p></li></ol>\n<p>end</p>',
    )
  })
})

describe('components in markdown', () => {
  test('pass through on adjacent lines, before text, and with > in a value', () => {
    expect(render('<Chip />\n<Chip />')).toBe('<Chip />\n<Chip />')
    expect(render('<Chip text="3 > 2" />')).toBe('<Chip text="3 > 2" />')
    expect(render('<Chip />\nA **caption**\n<Chip />\nMore')).toBe(
      '<Chip />\n<p>A <strong>caption</strong></p>\n<Chip />\n<p>More</p>',
    )
    expect(render('<Section id="a">\nText\n\n</Section>')).toBe('<Section id="a">\n<p>Text</p>\n</Section>')
    expect(render('<A>x</A> and **raw** <B>y</B>')).toBe('<A>x</A> and **raw** <B>y</B>')
  })

  test('a component name in prose stays text', () => {
    expect(render('<Button> is a component')).toBe('<p>&lt;Button&gt; is a component</p>')
    expect(render('Use\n<Button>\nhere')).toBe('<p>Use &lt;Button&gt; here</p>')
  })

  test.each([
    ['<a href="javascript:alert(1)">x</a>', 'URL'],
    ['<a href=" &#74;ava&#x09;script&colon;alert(1)">x</a>', 'URL'],
    ["<a href='JaVaScRiPt:alert(1)'>x</a>", 'URL'],
    ['<a/href=javascript:alert(1)>x</a>', 'URL'],
    ['<a href="data:text/html,x">x</a>', 'URL'],
    ['<img alt="" srcset="/a.png 1x, data:text/html,x 2x">', 'URL'],
    ['<svg><a xlink:href="vbscript:x"><animate to="javascript:x"/></a></svg>', 'URL'],
    ['<Button\n  label="a"\n  href="javascript:alert(1)" />', 'URL'],
    ['<img src="x" onerror="alert(1)">', 'onerror'],
    ['<img src=x OnError=alert(1)>', 'onerror'],
    ['<p srcdoc="x">y</p>', 'srcdoc'],
    ['<svg><animate attributeName="href" values="/x; javascript:alert(1)"/></svg>', 'URL'],
    ['<blockquote cite="javascript:alert(1)">x</blockquote>', 'URL'],
    ['<Button note="\tjavascript:alert(1)" />', 'URL'],
    ['<!-- <a title="--><input x>">', 'input'],
    ['<!--<![CDATA[--><select/>]]>', 'select'],
    ['<base href="https://other.test/">', 'base'],
    ['<iframe src="/x"></iframe>', 'iframe'],
    ['<IFRAME src="/x"></IFRAME>', 'iframe'],
  ])('rejects unsafe markup inside a component: %s', (unsafe, message) => {
    for (const src of [`<Section id="a">${unsafe}</Section>`, `<Card>\n<Card title="b">${unsafe}</Card>\n</Card>`])
      expect(failure(src).message).toMatch(new RegExp(`^Unsafe .*${message}`))
  })

  // Each one hides a live tag from a plain tag scan, in the browser or once slots and empty attributes are removed.
  test.each([
    '<a x=a="><img src=x onerror=alert(1)>">y</a>',
    '<a ="><img src=x onerror=alert(1)>">y</a>',
    '<img src="x"onerror="alert(1)">',
    '<img src=x onerror="alert(1)//',
    '<!-- a --!><b>b</b>',
    '<!x <a title="><img src=x onerror=alert(1)>">y</a>',
    '<xmp><a title="</xmp><img src=x onerror=alert(1)>">y</a></xmp>',
    '<noscript><!--</noscript><img src=x onerror=alert(1)>--></noscript>',
    '<<slot name="top"></slot>img src=x onerror=alert(1)>',
    '<a href="java<slot name=\'top\'></slot>script:alert(1)">y</a>',
    '<!-- <slot name="top"><img src=x onerror=alert(1)></slot> -->',
    '<a href=\'java class=""script:alert(1)\'>y</a>',
    '< class=""img src=x onerror=alert(1)>',
    // A component inside an attribute value prints markup there.
    '<a title="<Card/>" x="><img src=x onerror=alert(1)>">y</a>',
    '<a title="<Card><img src=x onerror=alert(1)></Card>">y</a>',
    "<a href='<Empty/>javascript:alert(1)'>y</a>",
    '<a hr{{x}}ef="javascript:alert(1)">y</a>',
    '<svg><title><img src=x onerror=alert(1)></title></svg>',
  ])('rejects malformed markup inside a component: %s', (html) => {
    expect(failure(`<Card>${html}</Card>`).message).toBe('Malformed HTML in markdown')
  })

  test('keeps safe markup inside a component', () => {
    const html = `<Card title="a < b" once data="mon:3">
  <!-- <b class="x">note</b> -->
  <a href=/x?a=b target='_blank'>x</a> 1 < 2, a <3
  <img src="data:image/png;base64,AA==" srcset="/a.png 1x, https://b.test/b.png 2x" alt="a<b">
  <a href="mailto:a@b.test">m</a> <a href="tel:+45">t</a> <a href="#top">u</a> <br/>
</Card>`
    expect(render(html)).toBe(html)
  })

  test('text that looks like a script URL or a handler passes', () => {
    for (const html of [
      '<Image src="book" alt="JavaScript: The Good Parts" />',
      '<Card title="JavaScript: a" note="Week 2: HTML; JavaScript: basics" />',
      '<Card note="Java Script: a" onsale="true" online="yes" />',
      '<Card><img src="/a.png" alt="JavaScript: a" title="VBScript: b"></Card>',
    ])
      expect(render(html)).toBe(html)
  })

  test('large blocks without complete tags render quickly', () => {
    const started = process.cpuUsage()
    render('if a <b '.repeat(4400))
    render('<Card a="\n'.repeat(4000))
    render('<Card>\n'.repeat(5000))
    render('<Card a="b" />\nCaption *text* here\n'.repeat(1000))
    // CPU time, so a busy machine does not fail it.
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(1500)
  })
})

describe('source lines', () => {
  test('errors name the line of the file', () => {
    expect(failure('one\n\ntwo\n\nsee\n[x](javascript:alert)', 6).line).toBe(11)
    expect(failure('`a\nb` ![x](data:text/html)').line).toBe(2)
    expect(failure('- a\n- b\n  > c\n  > [x](javascript:a)').line).toBe(4)
    expect(failure('| a | b |\n| --- | --- |\n| c | [x](javascript:a) |').line).toBe(3)
    expect(failure('a\n\nb <form>').line).toBe(3)
    expect(failure('<Card>\n<a\n  title="x"\n  href="javascript:a">x</a>\n</Card>', 5).line).toBe(8)
    expect(failure('<Chip />\ntext [x](javascript:a)').line).toBe(2)
  })
})

describe('headings', () => {
  test('a heading with no slug gets no id', () => {
    expect(render('## 概要\n\n## 詳細\n\n## Über 2')).toBe('<h2>概要</h2>\n<h2>詳細</h2>\n<h2 id="uber-2">Über 2</h2>')
  })

  test('a collision in a markdown file gets a hint the author can follow', () => {
    try {
      ensureHeadingIds(render('## Rates\n\n## Rates'), 'content/posts/a.md')
      throw new Error('expected BuildError')
    } catch (error) {
      expect(error).toBeInstanceOf(BuildError)
      if (error instanceof BuildError) expect(error.hint).toStartWith('Reword one of the colliding headings.')
    }
  })
})

test('front matter reads Windows line endings and a byte order mark', () => {
  const parsed = { data: { title: 'Hi' }, body: 'a\nb\n' }
  expect(parseFrontMatter('---\r\ntitle: Hi\r\n---\r\na\r\nb\r\n')).toEqual(parsed)
  expect(parseFrontMatter('\ufeff---\ntitle: Hi\n---\na\nb\n')).toEqual(parsed)
})
