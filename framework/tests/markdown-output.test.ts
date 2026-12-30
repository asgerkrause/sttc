import { describe, expect, test } from 'bun:test'
import { render } from '../build/markdown'
import { htmlToMarkdown } from '../build/markdown-output'
import { withSite } from './site'

describe('agent-readable Markdown output', () => {
  test('excludes a marked subtree without changing adjacent visible or runtime-only states', () => {
    const html = `<span inert>Before</span><div data-snz-no-markdown><div><b>Confirmed</b></div>
<dialog open>Receipt</dialog></div><span aria-hidden="true">After</span><button data-snz-ignore>Help</button>`
    expect(htmlToMarkdown(html)).toBe('BeforeAfterHelp')
  })

  test('keeps visible and discoverable copy around inactive states', () => {
    const markdown = htmlToMarkdown(`<div inert>Prices</div><span aria-hidden="true">€50</span>
<div HIDDEN="false"><div>Inactive</div><dialog open>Still inactive</dialog></div>
<dialog data-open="true"><p>Closed</p></dialog><dialog OPEN="">Booking form</dialog>
<p data-hidden="true" title="hidden">Available</p><p hidden="until-found">Searchable answer</p>`)
    for (const copy of ['Prices', '€50', 'Booking form', 'Available', 'Searchable answer'])
      expect(markdown).toContain(copy)
    expect(markdown).not.toMatch(/inactive|closed/i)
  })

  test('omits inactive items, rows, cells, and preformatted descendants before formatting', () => {
    expect(htmlToMarkdown('<ol><li hidden>Old<li>First</ol>')).toBe('1. First')
    expect(htmlToMarkdown('<table><tr hidden><td>Old<tr><td hidden>Old<td>Live</table>')).toBe('| Live |\n| --- |')
    expect(htmlToMarkdown('<pre>A<br hidden><span hidden>Old</span>B</pre>')).toBe('```\nAB\n```')
    expect(htmlToMarkdown('<div><p hidden>Old<p>Live</div>')).toBe('Live')
  })

  test('a section after a direct row starts a new row and leaves nested tables in their cell', () => {
    for (const section of ['tbody', 'tfoot']) {
      const short = `<table><tr><th>Plan<th>Price<${section}><tr><td>Basic<td>€10<tr><td>Pro<td>€20</table>`
      const full = `<table><tr><th>Plan</th><th>Price</th></tr><${section}><tr><td>Basic</td><td>€10</td></tr><tr><td>Pro</td><td>€20</td></tr></${section}></table>`
      expect(htmlToMarkdown(short)).toBe('| Plan | Price |\n| --- | --- |\n| Basic | €10 |\n| Pro | €20 |')
      expect(htmlToMarkdown(short)).toBe(htmlToMarkdown(full))
    }
    const nested = '<table><tr><td>A<table><tbody><tr><td>B</table><td>C</table>'
    expect(htmlToMarkdown(nested)).toBe('| A B | C |\n| --- | --- |')
    expect(htmlToMarkdown('<table><tr hidden><td><table><tbody><tr><td>OLD</table><tr><td>LIVE</table>')).toBe(
      '| LIVE |\n| --- |',
    )
  })

  test('table rows survive omitted ends on hidden rows, captions and column groups', () => {
    for (const [short, full] of [
      ['<tr hidden><td>OLD<tbody>', '<tr hidden><td>OLD</td></tr>'],
      ['<caption hidden>Prices', '<caption hidden>Prices</caption>'],
      ['<colgroup hidden><col>', '<colgroup hidden><col></colgroup>'],
    ]) {
      const row = htmlToMarkdown(`<table>${short}<tr><td>LIVE</table>`)
      expect(row).toBe('| LIVE |\n| --- |')
      expect(row).toBe(htmlToMarkdown(`<table>${full}<tbody><tr><td>LIVE</td></tr></tbody></table>`))
    }
  })

  test('ruby annotations and select separators end hidden siblings', () => {
    const ruby = htmlToMarkdown('<ruby>K<rp hidden>(<rt>kan<rp hidden>)</ruby>')
    expect(ruby).toBe('Kkan')
    expect(ruby).toBe(htmlToMarkdown('<ruby>K<rp hidden>(</rp><rt>kan</rt><rp hidden>)</rp></ruby>'))
    const select = htmlToMarkdown('<select><optgroup hidden><option>OLD<hr><option>LIVE</select>')
    expect(select).toBe('---\nLIVE')
    expect(select).toBe(
      htmlToMarkdown('<select><optgroup hidden><option>OLD</option></optgroup><hr><option>LIVE</option></select>'),
    )
  })

  test('omitted table section end tags keep hidden rows separate from visible siblings', () => {
    expect(htmlToMarkdown('<table><tbody hidden><tr><td>OLD<tbody><tr><td>LIVE</table>')).toBe('| LIVE |\n| --- |')
    const table = '<table><thead><tr><th>Plan<tbody hidden><tr><td>OLD<tbody><tr><td>LIVE</table>'
    expect(htmlToMarkdown(table)).toBe('| Plan |\n| --- |\n| LIVE |')
    expect(htmlToMarkdown(table.replace(' hidden', ''))).toBe('| Plan |\n| --- |\n| OLD |\n| LIVE |')
    expect(htmlToMarkdown('<table><tbody hidden><tr><td>OLD<tfoot><tr><td>Total</table>')).toBe('| Total |\n| --- |')
  })

  test('omitted option and optgroup end tags keep visible choices after hidden ones', () => {
    const select = '<select><option value="" hidden>Choose<option>09:00<option>10:00</select>'
    expect(htmlToMarkdown(select)).toBe('09:0010:00')
    expect(htmlToMarkdown(select.replace(' hidden', ''))).toBe('Choose09:0010:00')
    expect(htmlToMarkdown('<datalist><option hidden>OLD<option>LIVE</datalist>')).toBe('LIVE')
    expect(htmlToMarkdown('<select><option hidden>OLD<optgroup label="A"><option>LIVE</select>')).toBe('LIVE')
    const groups =
      '<select><optgroup label="A" hidden><option>OLD<option>STILL OLD<optgroup label="B"><option>LIVE</select>'
    expect(htmlToMarkdown(groups)).toBe('LIVE')
    expect(htmlToMarkdown(groups.replace(' hidden', ''))).toBe('OLDSTILL OLDLIVE')
  })

  test('preserves headings, ordered lists, fenced code, tables, and definitions', () => {
    const markdown = htmlToMarkdown(`<head><title>Hidden</title></head>
<h1>Guide</h1>
<ol><li>First</li><li>Second</li></ol>
<pre><code>const x = 1\nconsole.log(x)</code></pre>
<table><tr><th>Name</th><th>Price</th></tr><tr><td>Pro</td><td>49</td></tr></table>
<dl><dt>Static</dt><dd>No hydration.</dd></dl>`)

    expect(markdown).toContain('# Guide')
    expect(markdown).toContain('1. First\n2. Second')
    expect(markdown).toContain('```\nconst x = 1\nconsole.log(x)\n```')
    expect(markdown).toContain('| Name | Price |\n| --- | --- |\n| Pro | 49 |')
    expect(markdown).toContain('**Static**\nNo hydration.')
    expect(markdown).not.toContain('Hidden')
  })

  test('keeps links, code, images, and emphasis inside list items and table cells', () => {
    const markdown =
      htmlToMarkdown(`<ul><li><a href="/docs/">Docs</a> with <code>bun run build</code></li><li><strong>Bold</strong> and <em>soft</em></li></ul>
<table><tr><th>Name</th><th>Link</th></tr><tr><td><img src="/assets/images/a.webp" alt="A"></td><td><a href="https://example.com/">Site</a></td></tr></table>
<h2>Use <code>&lt;Image&gt;</code></h2>`)

    expect(markdown).toContain('- [Docs](/docs/) with `bun run build`')
    expect(markdown).toContain('- **Bold** and *soft*')
    expect(markdown).toContain('| ![A](/assets/images/a.webp) | [Site](https://example.com/) |')
    expect(markdown).toContain('## Use `<Image>`')
  })

  test('keeps a linked image alone and inside a list item', () => {
    const markdown = htmlToMarkdown(`<p><a href="/full/"><img src="/thumb.webp" alt="Preview"></a></p>
<ul><li><a href="/full/"><img src="/thumb.webp" alt="Preview"></a> caption</li></ul>`)

    expect(markdown).toContain('[![Preview](/thumb.webp)](/full/)')
    expect(markdown).toContain('- [![Preview](/thumb.webp)](/full/) caption')
  })

  test('keeps code exactly, in the page and in a list', () => {
    const code = '    def f(x):\n        if x:\n\n\n            return a  &lt;b&gt;\n\treturn 1'
    const plain = code.replace('&lt;b&gt;', '<b>')
    expect(htmlToMarkdown(`<p>Run</p><pre><code>\n${code}\n</code></pre><p>Then</p>`)).toBe(
      `Run\n\n\`\`\`\n${plain}\n\`\`\`\n\nThen`,
    )
    expect(htmlToMarkdown(`<ul><li>Run<pre>${code}</pre></li></ul>`)).toBe(`- Run\n\`\`\`\n${plain}\n\`\`\``)
  })

  test('breaks words at br and block children', () => {
    expect(htmlToMarkdown('<h1>Ship<br>faster</h1>')).toBe('# Ship faster')
    expect(htmlToMarkdown('<ul><li><p>A</p><p>B</p></li></ul>')).toBe('- A B')
    expect(htmlToMarkdown('<a href="/x/"><h3>Title</h3><p>Text</p></a>')).toBe('[Title Text](/x/)')
  })

  test('indents nested lists under their item', () => {
    const html = `<ul>
  <li>Fruit
    <ol>
      <li>Apple<ul><li>Red</li><li>Green</li></ul></li>
      <li>Pear</li>
    </ol>
  </li>
  <li>Bread</li>
</ul>`
    expect(htmlToMarkdown(html)).toBe('- Fruit\n  1. Apple\n     - Red\n     - Green\n  2. Pear\n- Bread')
  })

  test('leaves templates out of lists, tables, and code', () => {
    expect(htmlToMarkdown('<ul><template><li>Prototype</li></template><li>Live</li></ul>')).toBe('- Live')
    const row = (cell: string) => `<tr><td>${cell}</td></tr>`
    const table = htmlToMarkdown(`<table><template>${row('Prototype')}</template>${row('Live')}</table>`)
    expect(table).toContain('| Live |')
    expect(table).not.toContain('Prototype')
    expect(htmlToMarkdown('<pre>a<template>b</template></pre>')).toBe('```\na\n```')
  })

  test('keeps the number an ordered list starts at', () => {
    const html = render('9. nine\n10. ten\n    - nested\n')
    expect(htmlToMarkdown(html)).toBe('9. nine\n10. ten\n    - nested')
    expect(htmlToMarkdown('<ol start="0"><li>a</li></ol><ol start="x"><li>b</li></ol>')).toBe('0. a\n\n1. b')
  })

  test('reads attributes by name and to their own closing quote', () => {
    expect(htmlToMarkdown(`<img src="/a.webp" alt="Asger's photo">`)).toBe("![Asger's photo](/a.webp)")
    expect(htmlToMarkdown(`<a data-href="/no/" href="/o'neil/">x</a>`)).toBe("[x](/o'neil/)")
    expect(htmlToMarkdown('<img data-src="/lazy.png" src="/a.png" alt="x">')).toBe('![x](/a.png)')
  })

  test('writes a heading or a table row on one line and escapes pipes in cells', () => {
    expect(htmlToMarkdown('<h2>A heading long enough\n    to wrap</h2>')).toBe('## A heading long enough to wrap')
    expect(
      htmlToMarkdown('<table><tr><th>A\n  b</th><th>c | d</th></tr><tr><td>1 &#124; 2</td><td>3</td></tr></table>'),
    ).toBe('| A b | c \\| d |\n| --- | --- |\n| 1 \\| 2 | 3 |')
    const cell = (html: string) => htmlToMarkdown(`<table><tr><td>${html}</td><td>x</td></tr></table>`).split('\n')[0]
    for (const length of [0, 1, 2, 3, 4, 17]) {
      const slashes = '\\'.repeat(length)
      for (const pipe of ['|', '&#124;', '&vert;']) {
        const row = cell('<code>grep "a' + slashes + pipe + 'b"</code>')
        expect(row).toBe('| `grep "a' + slashes + '\\|b"` | x |')
        expect(render(row + '\n| --- | --- |')).toContain('<code>grep &quot;a' + slashes + '|b&quot;</code>')
      }
    }
    expect(cell('a\\\\|b &amp;lt; &#92;| &copy;')).toBe('| a\\\\\\|b &lt; \\| © | x |')
  })

  test('a self-closed or unclosed tag formats nothing', () => {
    const rest = '<p>Rest.</p><h2>Two</h2><ul><li>x</li><li>y</li></ul>'
    for (const tag of ['<a id="faq"/>', '<i class="icon" />', '<h2/>', '<code/>', '<pre/>', '<table/>'])
      expect(htmlToMarkdown(`<h1>A</h1>${tag}${rest}`)).toBe('# A\n\nRest.\n\n## Two\n\n- x\n- y')
    expect(htmlToMarkdown(`<div><strong>Note${rest}</div>`)).toBe('Note\nRest.\n\n## Two\n\n- x\n- y')
    expect(htmlToMarkdown('<ul><li>a <i class="icon"/>b</li><li>c</li></ul>')).toBe('- a b\n- c')
  })

  test('list items, cells, and paragraphs may omit their end tags', () => {
    expect(htmlToMarkdown('<ul><li>a<li>b<ul><li>c<li>d</ul><li>e</ul>')).toBe('- a\n- b\n  - c\n  - d\n- e')
    expect(htmlToMarkdown('<table><tr><th>a<th>b<tr><td>1<td><p>2</table>')).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |')
    expect(htmlToMarkdown('<dl><dt>a<dd>b<dt>c<dd>d</dl>')).toBe('**a**\nb\n\n**c**\nd')
    expect(htmlToMarkdown('<ul><li>a<menu><li>b</li></menu></li><li>c<template><li>x</li></template></li></ul>')).toBe(
      '- a b\n- c',
    )
    expect(htmlToMarkdown('<p>word\n'.repeat(20_000)).split('\n\n')).toHaveLength(20_000)
    expect(htmlToMarkdown(`<table>${'<tr><td>a<td>b\n'.repeat(5000)}</table>`).split('\n')).toHaveLength(5001)
  })

  test('literal markup in a text element does not end the page', () => {
    expect(htmlToMarkdown('<h1>A</h1><textarea>Paste a <!-- tag</textarea><p>rest</p><a href="/x/">g</a>')).toBe(
      '# A\nPaste a <!-- tag\nrest\n[g](/x/)',
    )
  })

  test('markup that a component prints in an attribute stays out of the text', async () => {
    const files = {
      'src/components/Badge.html': '<p title="a > b"><b class="x y">W</b> 1 < 2</p>',
      'src/pages/t.html':
        '<h1>T</h1><p>Before</p><iframe srcdoc="<Badge />" title="f"></iframe><iframe srcdoc="<Badge />"></iframe>\n<a title="<Badge />" href="/">Link</a>\n<p>After</p>',
    }
    await withSite(files, async (site) => {
      await site.build()
      expect(await site.dist('t/index.md')).toBe('# T\n\nBefore\n\n[Link](/)\n\nAfter\n')
    })
    const badge = "<b class='x'>W</b>"
    expect(htmlToMarkdown(`<p>a</p><iframe srcdoc='${badge}${badge}' title='f'>Map</iframe><p>b</p>`)).toBe('a\nMap\nb')
    // An ordinary value that ends in `=`.
    expect(htmlToMarkdown('<a href="/?q="><b class="x">Find</b></a> say "hi" <a href="/">Home</a>')).toBe(
      '[Find](/?q=) say "hi" [Home](/)',
    )
  })
})
