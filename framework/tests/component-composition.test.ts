import { describe, expect, test } from 'bun:test'
import { join } from 'path'
import { createComposer, type ComposeInstance } from '../build/compose'
import { BuildError } from '../build/errors'
import { slotMark } from '../build/marks'
import { withSite } from './site'

type SiteFiles = Parameters<typeof withSite>[0]

/** Builds one page and returns its <main> content. */
async function main(files: SiteFiles) {
  let html = ''
  await withSite(files, async (site) => {
    await site.build()
    html = await site.dist('t/index.html')
  })
  return html.match(/<main>([\s\S]*)<\/main>/)?.[1]?.trim() ?? ''
}

function page(html: string, components: Record<string, string> = {}): SiteFiles {
  const files: SiteFiles = { 'src/pages/t.html': html }
  for (const [name, source] of Object.entries(components)) files[`src/components/${name}.html`] = source
  return files
}

async function failure(files: SiteFiles) {
  try {
    await main(files)
  } catch (err) {
    if (err instanceof BuildError) return err
    throw err
  }
  throw new Error('expected BuildError')
}

const where = (err: BuildError) => `${err.file}:${err.line}`
const Card = '<article><h3>{{slot:title}}</h3>{{slot}}</article>'
const Panel = '<div><h2>{{slot:title}}</h2>{{slot}}</div>'

describe('shared site facts', () => {
  test('one contact edit reaches the shell, nested components and discovery without double escaping', async () => {
    const config = (email: string) =>
      JSON.stringify({
        name: 'North & South',
        url: 'https://north.example',
        description: 'Studio & exhibition design.',
        contact: { email },
      })
    await withSite(
      {
        'src/site.json': config('hello@north.example'),
        'src/pages/index.html': '<h1>{{site.name}}</h1><Inquiry />',
        'src/components/Inquiry.html': '<a href="mailto:{{site.contact.email}}">Contact {{site.name}}</a>',
        'src/components/Footer.html': '<footer><Inquiry /></footer>',
      },
      async (site) => {
        const file = join(site.dir, 'src/shell.html')
        const shell = (await Bun.file(file).text()).replace(
          '</main>',
          '</main><aside>{{site.description}}</aside><Footer />',
        )
        await site.write({ 'src/shell.html': shell })
        for (const email of ['hello@north.example', 'studio@north.example']) {
          await site.write({ 'src/site.json': config(email) })
          await site.build()
          const html = await site.dist('index.html')
          expect(html).toContain('<aside>Studio &amp; exhibition design.</aside>')
          expect(html.split(`href="mailto:${email}">Contact North &amp; South</a>`)).toHaveLength(3)
          for (const path of ['index.md', 'llms-full.txt', 'site.jsonld']) {
            const output = await site.dist(path)
            expect(output).toContain(email)
            if (email.startsWith('studio')) expect(output).not.toContain('hello@north.example')
          }
        }
      },
    )
  })

  test('explicit component data and optional site attributes keep their meaning', async () => {
    const html = await main(
      page('<Brand /><Local /><Local site="Local label" /><Loose /><Loose site="Loose label" />', {
        Brand: '<script type="application/json" data-snz>{"site":{"name":"Brand data"}}</script><b>{{site.name}}</b>',
        Local: '<!-- @attr site Alternative name. --><p>{#if site}{{site}}{:else}No label{/if}</p>',
        Loose: '<p>{#if site}{{site}}{:else}None{/if}</p>',
      }),
    )
    expect(html).toBe('<b>Brand data</b><p>No label</p><p>Local label</p><p>None</p><p>Loose label</p>')
  })
})

describe('slots', () => {
  test('a nested component keeps the named slots written inside it', async () => {
    const html = await main(
      page(
        '<Panel><slot name="title">Plans</slot><Card><slot name="title">Basic</slot>One</Card><Card><slot name="title">Pro</slot>Two</Card></Panel>',
        { Card, Panel },
      ),
    )
    expect(html).toBe(
      '<div><h2 id="plans">Plans</h2><article><h3 id="basic">Basic</h3>One</article><article><h3 id="pro">Pro</h3>Two</article></div>',
    )
  })

  test('a component nested in itself keeps its own slot', async () => {
    const html = await main(page('<A><A><slot name="t">x</slot></A></A>', { A: '<i>[{{slot:t}}]{{slot}}</i>' }))
    expect(html).toBe('<i>[]<i>[x]</i></i>')
  })

  test('slot text and code samples stay as written', async () => {
    const slot =
      '<pre><code>&lt;p class="" style="color: red;"&gt;</code></pre><p class="a  b" style="color: red;">x</p>'
    expect(await main(page(`<Box><Box>${slot}</Box></Box>`, { Box: '<div>{{slot}}</div>' }))).toBe(
      `<div><div>${slot}</div></div>`,
    )
  })

  test('forwarded slots reach the inner component, named slots included', async () => {
    const Wrap = '<Card>{{slot}}</Card>'
    const Named = '<Card><slot name="title">{{slot:head}}!</slot> {{slot:body}} </Card>'
    const html = await main(
      page(
        '<Wrap>\n<slot name="title">T</slot>\n<b>x</b>\n</Wrap><Named><slot name="head">H</slot><slot name="body"> <b>y</b> </slot></Named>',
        { Card, Wrap, Named },
      ),
    )
    expect(html).toBe('<article><h3 id="t">T</h3><b>x</b></article><article><h3 id="h">H!</h3><b>y</b></article>')
  })

  test('a slot passes through nested components', async () => {
    const starter = join(import.meta.dir, '../../templates/default/src/components')
    const read = (name: string) => Bun.file(join(starter, `${name}.html`)).text()
    const squeeze = (html: string) => html.replace(/>\s+/g, '>').replace(/\s+</g, '<')
    const Two = '<Section id="{{id}}"><Grid cols="2">{{slot}}</Grid></Section>'
    const Three = '<Two id="{{id}}"><Grid><Card>{{slot}}<slot name="title">{{slot:head}}</slot></Card></Grid></Two>'
    const files = { Section: await read('Section'), Grid: await read('Grid'), Card, Two, Three }
    expect(squeeze(await main(page('<Two id="f"><p>One</p>\n<p>Two</p></Two>', files)))).toBe(
      '<section id="f"><div class="c"><div g="2"><p>One</p><p>Two</p></div></div></section>',
    )
    const deep = '<Three id="f"><slot name="head">H</slot><Two id="g">x</Two></Three>'
    expect(squeeze(await main(page(deep, files)))).toBe(
      '<section id="f"><div class="c"><div g="2"><div g><article><h3 id="h">H</h3><section id="g"><div class="c"><div g="2">x</div></div></section></article></div></div></div></section>',
    )
  })

  test('a slot passes through nested components in branches, loops, and text elements', async () => {
    const B = '<b>{{slot}}</b>'
    const List = `{#each items as item}{#if slot}<B><Card>{{slot}}<slot name="title">{{item}}{{slot:t}}</slot></Card></B>{/if}{/each}
<script type="application/json" data-snz>{ "items": [1, 2] }</script>`
    const html = await main(page('<List><slot name="t">!</slot><B>x</B></List>', { B, Card, List }))
    expect(html).toBe(
      '<b><article><h3 id="1">1!</h3><b>x</b></article></b><b><article><h3 id="2">2!</h3><b>x</b></article></b>',
    )
    const Field = '<p><B><textarea>{{slot}}</textarea></B></p>'
    expect(await main(page('<Field><!-- <B>x</B> --></Field>', { B, Field }))).toBe(
      '<p><b><textarea><!-- <b>x</b> --></textarea></b></p>',
    )
  })

  test('text that looks like an internal mark is plain text', async () => {
    const text = 'sttc-00000000-0000-4000-8000-000000000000-slot0; \uE000 {slot}'
    expect(await main(page(`<Box>${text}</Box>`, { Box: `<i>${text}</i>{{slot}}` }))).toBe(`<i>${text}</i>${text}`)
  })

  test('conditions, filters, attributes, and comments read the text of a slot', async () => {
    const Head =
      '{#if slot}<h2 id="{{slot | slug}}" class="{{slot:tone}}">{{slot}}</h2><!-- {{slot}} -->{:else}none{/if}'
    const Wrap = '<Head>{{slot}}</Head><Label text="{{slot}}" />'
    const Label = '<i title="{{text}}"></i>'
    const files = { Head, Wrap, Label }
    expect(await main(page('<Wrap>Big news</Wrap>', files))).toBe(
      '<h2 id="big-news">Big news</h2><!-- Big news --><i title="Big news"></i>',
    )
    expect(await main(page('<Wrap> </Wrap>', files))).toBe('none<i title=""></i>')
  })

  test('instances are reported in document order, once per rendered slot', async () => {
    const seen: string[] = []
    const composer = createComposer(
      new Map([
        ['Twice', '<Tag n="first" />{{slot}}{{slot}}<Tag n="last" />'],
        ['Tag', '<i>{{n}}</i>'],
        ['Drop', '<b></b>'],
      ]),
      new Map(),
      () => ({}),
      (instance: ComposeInstance) => seen.push(instance.attrs.n ?? instance.name),
    )
    await composer.prepareRouteSource('<Twice><Tag n="slot" /></Twice><Drop><Tag n="dropped" /></Drop>', {
      slug: 't',
      fileHint: 't.html',
    })
    expect(seen).toEqual(['Twice', 'first', 'slot', 'slot', 'last', 'Drop'])
  })

  test('an unset content field drops its attribute inside a component, not text that shows one', async () => {
    const composer = createComposer(
      new Map([
        ['Box', '<div>{{slot}}</div>'],
        ['Pic', '{#if src}<img src="{{src}}">{:else}no image{/if}'],
      ]),
      new Map(),
      () => ({}),
    )
    const html = await composer.prepareRouteSource(
      '<Box><p class="lead {{tone}}" title="{{note}}">{{title}}</p><Pic src="{{cover}}" /><code>a title="{{x}}"</code></Box>',
      { slug: 't', fileHint: 't.html', data: { title: 'Hi' } },
    )
    expect(html).toEndWith('<div><p class="lead">Hi</p>no image<code>a title="{{x}}"</code></div>')
  })

  test.each([
    ['<iframe title="Map">', '</iframe>'],
    ['<textarea>', '</textarea>'],
    ['<xmp>', '</xmp>'],
    ['<noembed>', '</noembed>'],
    ['<noframes>', '</noframes>'],
    ['<noscript>', '</noscript>'],
    ['<head><title>', '</title></head>'],
    ['<svg><title>', '</title></svg>'],
    ['<svg><desc><![CDATA[', ']]></desc></svg>'],
  ])('a tag inside %s drops an attribute with no value', async (open, close) => {
    const link = '<a href="{{href}}" class="k {{tone}}" title="<B y="1" />">{{slot}}</a>'
    const sample = '&lt;i title="{{x}}"&gt;'
    const composer = createComposer(
      new Map([
        ['Link', `${open}${link}${close}`],
        ['Box', '<div>{{slot}}</div>'],
        ['B', 'b'],
      ]),
      new Map(),
      () => ({}),
    )
    const render = (html: string, data = {}) =>
      composer.prepareRouteSource(html, { slug: 't', fileHint: 't.html', data })
    // Slot text stays as written, here too.
    expect(await render(`<Link>${sample}</Link>`)).toEndWith(`${open}<a class="k" title="b">${sample}</a>${close}`)
    expect(await render(`<Box>${open}${link}${close}</Box>`, { slot: 'x' })).toEndWith(
      `<div>${open}<a class="k" title="b">x</a>${close}</div>`,
    )
  })

  test.each([
    ['cl{{slot}}=" a  b "', 'ass', ' class="a b"'],
    ['sty{{slot}}=" top:0;left:0; "', 'le', ' style="top:0; left:0"'],
    ['title="{{slot}}{missing}}"', '{', ''],
  ])('slot filling completes cleanup syntax in %s', async (attr, slot, expected) => {
    expect(await main(page(`<Box>${slot}</Box>`, { Box: `<p ${attr}>x</p>` }))).toBe(`<p${expected}>x</p>`)
  })

  test('similar attribute spellings keep their spacing and nested slot values escape once', async () => {
    const Box = '<p CLASS=" a  b " style = " top:0; " title="{note}">{{slot:body}}</p>'
    const call = '<Box><slot name="body"><Label text="A &amp; B" /></slot></Box>'
    expect(await main(page(call, { Box, Label: '<b>{{text}}</b>' }))).toBe(
      '<p CLASS=" a  b " style = " top:0; " title="{note}"><b>A &amp; B</b></p>',
    )
  })

  test('a slot may name the tag that an attribute with no value goes from', async () => {
    const files = { T: '<{{slot}} class="k {{un}}">x</{{slot}}><h{{slot:n}} title="{{un}}">y</h{{slot:n}}>' }
    expect(await main(page('<T>em<slot name="n">6</slot></T>', files))).toBe('<em class="k">x</em><h6 id="y">y</h6>')
  })

  test('an attribute with no value goes when a component stands before it in the tag', async () => {
    const files = {
      A: '<iframe srcdoc="<B size="lg">x</B><i>y</i>" class="demo {{tone}}" title="{{t}}"></iframe><p a="<B size="1" />" class="{{c}} k">y</p>',
      B: '<b>{{slot}}</b>',
    }
    expect(await main(page('<A />', files))).toBe(
      '<iframe srcdoc="<b>x</b><i>y</i>" class="demo"></iframe><p a="<b></b>" class="k">y</p>',
    )
  })

  test.each([
    [`style='margin:0; color:{{c}}' title='{{c}}'`, ` style='margin:0'`],
    ['style = "margin:0; color:{{c}}" title = "{{c}}"', ' style = "margin:0"'],
    [`CLASS='a {{c}} b' lang={{c}} dir={{c | lower}} class=k-{{c}} @x="{{c}}"`, ` CLASS='a b'`],
    ['style="margin:0; color:{{ c }}" class="a {{ c | lower }} b"', ' style="margin:0" class="a b"'],
    ['style="margin:0; color:{{c | lower}}" title="{{c|lower}}"', ' style="margin:0"'],
    [`style='--q:"{{c}}"; --r:"a;b"' class='{{c}}'`, ` style='--r:"a;b"'`],
    // Cleaning adds a space, so the value takes quotes.
    ['style=margin:0;top:0;color:{{c}}', ' style="margin:0; top:0"'],
    // Text in one value that looks like the start of another attribute.
    [`title='a style="' lang={{c}} dir="b"`, ` title='a style="' dir="b"`],
    [`title='a class="b  b"' lang='{{c}}'`, ` title='a class="b  b"'`],
  ])('an attribute with no value goes from <p %s>', async (attrs, expected) => {
    expect(await main(page('<A />', { A: `<p ${attrs}>x</p>` }))).toBe(`<p${expected}>x</p>`)
    // Written with a value, each attribute stays.
    expect(await main(page('<A c="v" />', { A: `<p ${attrs}>x</p>` }))).toBe(
      `<p ${attrs.replace(/\{\{.*?\}\}/g, 'v')}>x</p>`,
    )
  })

  test('code that only looks like an attribute with no value still fails the build', async () => {
    const A = `<p>y</p><p onclick="const a = '{{c}}'">x</p>`
    expect((await failure(page('<A />', { A }))).message).toContain('{{c}}')
  })

  test('such code in a comment stays as written', async () => {
    const A = `<p>y</p><!-- a = '{{c}}' --><p>x</p>`
    expect(await main(page('<A />', { A }))).toBe(A)
  })
})

describe('component root', () => {
  const script = '\n<script>\nel.hidden = false\n</script>\n'

  test.each([
    ["<button type='button'>0</button>", `<button type='button' data-snz-component="Counter">0</button>`],
    ['<p tabindex=0 xml:lang="da">0</p>', '<p tabindex=0 xml:lang="da" data-snz-component="Counter">0</p>'],
    ['<p @click="x" :class="y" >0</p>', '<p @click="x" :class="y" data-snz-component="Counter">0</p>'],
    ['<a href=/x/>0</a>', '<a href=/x/ data-snz-component="Counter">0</a>'],
    ['<input value=1 />', '<input value=1 data-snz-component="Counter"/>'],
    ['<!-- <b> -->\n<p>0</p>', '<!-- <b> -->\n<p data-snz-component="Counter">0</p>'],
  ])('marks %s', async (root, expected) => {
    // The leading comment is the contract, so a comment before the root needs one above it.
    const Counter = `<!--\n  @desc Counter.\n-->${root}${script}`
    expect(await main(page('<Counter />', { Counter }))).toBe(expected)
  })

  test.each([
    ["<p class='a \"b'>x</p>", '<p class="a &quot;b big">x</p>'],
    ['<p class=a id="i">x</p>', '<p class="a big" id="i">x</p>'],
    ['<p class = "a">x</p>', '<p class="a big">x</p>'],
    ['<p class="a" >x</p>', '<p class="a big">x</p>'],
    ['<p id="class=1">x</p>', '<p id="class=1" class="big">x</p>'],
  ])('adds a class attribute to %s', async (root, expected) => {
    const source = `<!--\n@attr size :class Size.\n-->${root}`
    expect(await main(page('<Text size="big" />', { Text: source }))).toBe(expected)
  })

  test('a root that is another component carries the marker, class, and track', async () => {
    const Section = '<!--\n@attr id! Id.\n-->\n<section id="{{id}}">{{slot}}</section>'
    const Outer = `<!--\n@attr tone :class Tone.\n-->\n<Section id="count"><b>0</b></Section>${script}`
    expect(await main(page('<Outer tone="warm" track="Go" />', { Section, Outer }))).toBe(
      '<section id="count" class="warm" data-snz-component="Outer" data-snz-track="Go"><b>0</b></section>',
    )
  })

  test('two scripted components on one root are both named, inner first', async () => {
    const files = { Inner: `<b>0</b>${script}`, Outer: `<Inner />${script}` }
    expect(await main(page('<Outer />', files))).toBe('<b data-snz-component="Inner Outer">0</b>')
  })
})

describe('nesting', () => {
  test('a component cycle fails and names the components in it', async () => {
    const err = await failure(page('<p>1</p>\n<Ping />', { Ping: '<div>\n<Pong /></div>', Pong: '<i><Ping /></i>' }))
    expect(err.message).toBe('Components nest more than 100 levels deep: Ping > Pong > Ping')
    expect(where(err)).toBe('src/components/Pong.html:1')
    expect(err.frames).toEqual([
      { file: 'src/components/Ping.html', line: 2, label: '<Pong />' },
      { file: 'src/components/Pong.html', line: 1, label: '<Ping />' },
      { file: 'src/pages/t.html', line: 2, label: '<Ping />' },
    ])
  })

  test('a cycle through a slot names the component that comes back, where it is written', async () => {
    const files = { Card: '<Box><h2>Hi</h2>\n<Card /></Box>', Box: '<div>{{slot}}</div>' }
    const err = await failure(page('<Card />', files))
    expect(err.message).toBe('Components nest more than 100 levels deep: Card > Card')
    expect(where(err)).toBe('src/components/Card.html:2')
  })

  test('a cycle that doubles what it passes on fails before it fills memory', async () => {
    for (const [Loop, call] of [
      ['<Loop>{{slot}}{{slot}}</Loop>', '<Loop><p>x</p></Loop>'],
      ['{#if slot}<Loop>{{slot}}{{slot}}</Loop>{/if}', '<Loop>x</Loop>'],
      ['<Loop><slot name="t">{{slot:t}}{{slot:t}}</slot></Loop>', '<Loop><slot name="t">x</slot></Loop>'],
      ['<Loop a="{{a}}{{a}}" />', '<Loop a="x" />'],
    ]) {
      const err = await failure(page(`<p>1</p>\n${call}`, { Loop }))
      expect(err.message).toBe('Components nest more than 100 levels deep: Loop > Loop')
      expect(where(err)).toBe('src/components/Loop.html:1')
      expect(err.frames.at(-1)).toEqual({ file: 'src/pages/t.html', line: 2, label: '<Loop />' })
    }
  })

  test('recursion that a condition ends still builds', async () => {
    const Tree = '<i>{#if b}<Tree a="{{b}}" b="{{c}}" />{:else}{{a}}{/if}</i>'
    expect(await main(page('<Tree a="1" b="2" c="3" />', { Tree }))).toBe('<i><i><i>3</i></i></i>')
    const Twice = '{#if a}<Twice a="{{b}}" b="{{c}}">{{slot}}{{slot}}</Twice>{:else}{{slot}}{/if}'
    expect(await main(page('<Twice a="1" b="2" c="3">x</Twice>', { Twice }))).toBe('xxxxxxxx')
  })

  test('a page may hold more than 1024 sibling components', async () => {
    const html = await main(page('<Row />'.repeat(1100), { Row: '<i></i>' }))
    expect(html).toBe('<i></i>'.repeat(1100))
  })
})

describe('error lines', () => {
  const Tall = '<div>\n\n\n{{slot}}\n</div>'

  test('count the page source after a component that renders on many lines', async () => {
    const err = await failure(page('<p>1</p>\n<Tall>b</Tall>\n<Tall>\nb</Tall>\n<Missing />', { Tall }))
    expect(where(err)).toBe('src/pages/t.html:5')
  })

  test('name the page for a component written in slot content', async () => {
    const files = { Tall, Wrap: '<b>\n<Tall>\n{{slot}}</Tall></b>' }
    const err = await failure(page('<p>1</p>\n<Wrap>\n<p>2</p>\n<Missing />\n</Wrap>', files))
    expect(where(err)).toBe('src/pages/t.html:4')
    expect(err.frames.at(-1)).toEqual({ file: 'src/pages/t.html', line: 2, label: '<Wrap />' })
  })

  test('an unfinished component name ending in a slot keeps its tokenizer diagnostic', async () => {
    const err = await failure(page('<Box>bc</Box>', { Box: '<p>x</p>\n<A{{slot}}' }))
    expect(where(err)).toBe('src/components/Box.html:2')
    expect(err.message).toBe(`<Asttc /> has malformed attributes: <A${slotMark(0)}`)
  })

  test('a malformed component forwarded through a named slot keeps its page line', async () => {
    const err = await failure(
      page(`<Box>\n<slot name="body">\n<Card title='x' />\n</slot></Box>`, { Box: '<p>{{slot:body}}</p>', Card }),
    )
    expect(where(err)).toBe('src/pages/t.html:3')
    expect(err.message).toBe("<Card /> has malformed attributes: <Card title='x' />")
  })

  test('count the whole component file, stripped blocks and branches included', async () => {
    const source = `<!--
  @desc List.
-->
<script type="application/json" data-snz>
{ "items": [1, 2] }
</script>
<style>
b { color: red }
</style>



<div>
{#if missing}
<p>no</p>
{/if}
{#each items as item}
  <i>
  {{item}}</i>
{/each}
  <Missing />
</div>
<script>
el.hidden = true
</script>`
    expect(where(await failure(page('<List />', { List: source })))).toBe('src/components/List.html:21')
    const malformed = source.replace('<Missing />', "<Card title='x' /><Card />")
    const err = await failure(page('<List />', { List: malformed, Card }))
    expect(where(err)).toBe('src/components/List.html:21')
    expect(err.message).toBe("<Card /> has malformed attributes: <Card title='x' />")
  })
})

describe('template syntax', () => {
  const each = (head: string) =>
    `{#each ${head}}x{/each}<script type="application/json" data-snz>{ "xs": [1] }</script>`
  test.each([
    ['{{ icon && <B /> }}', 'Invalid component placeholder "icon && <B />"'],
    ['{{ icon | <B /> }}', 'Invalid component placeholder "icon | <B />"'],
    ['{#if <B />}x{/if}', 'Invalid component conditional "<B />"'],
    ['{#if q}{:else if <B />}x{/if}', 'Invalid component conditional "<B />"'],
    ['{#if q}{:else <B />}x{/if}', 'Malformed component branch "{:else <B />}"'],
    [each('<B /> as x'), 'Invalid component each "<B /> as x"'],
    [each('xs sort <B /> as x'), 'Invalid component each sort "<B />"'],
    ['<Ca<B />', '<Ca /> has malformed attributes: <Ca<B />'],
    [each('xs as <B>x</B>'), 'Invalid component each "xs as <B>x</B>"'],
  ])('a component inside a directive or tag name fails with the text as written: %s', async (source, message) => {
    const err = await failure(page('<Box><A /></Box>', { A: source, B: '<b></b>', Box: '<i>{{slot}}</i>' }))
    expect(err.message).toBe(message)
    expect(err.toPretty()).not.toContain('sttc-')
  })

  test('a component shown inside a script stays as written in the bundle', async () => {
    const files = page('<A />', {
      A: '<!--\n@desc Like <B />.\n-->\n<p>x</p><textarea><script>el.title = "<B />"</script></textarea>',
      B: '<b></b>',
    })
    await withSite(files, async (site) => {
      await site.build()
      const app = (await site.dist('t/index.html')).match(/assets\/js\/app\.\w+\.js/)?.[0] ?? ''
      expect(await site.dist(app)).toContain('.title="<B />"')
    })
  })

  test('{:else } may hold spaces; any other malformed branch fails', async () => {
    const Btn = '{#if href}<a href="{{href}}">x</a>{:else }<b>y</b>{/if}'
    expect(await main(page('<Btn href="/" /><Btn />', { Btn }))).toBe('<a href="/">x</a><b>y</b>')
    for (const branch of ['{:elseif b}', '{:else b}', '{:else if }']) {
      const err = await failure(page('<Btn />', { Btn: `{#if a}<b>a</b>${branch}<b>b</b>{/if}` }))
      expect(err.message).toBe(`Malformed component branch "${branch}"`)
      expect(err.file).toBe('src/components/Btn.html')
    }
  })

  test('spaces inside a placeholder do not matter', async () => {
    const Link = '<a href="{{ href }}" class="k {{ tone }}" title="{{ title }}">{{ slot:icon }}{{ slot }}</a>'
    expect(await main(page('<Link href="/"><slot name="icon">*</slot>x</Link>', { Link }))).toBe(
      '<a href="/" class="k">*x</a>',
    )
    const sample = '<code>{{ name }}</code>'
    expect(await main(page(sample))).toBe(sample)
  })

  test('hyphenated attributes render in placeholders, conditions, and filters', async () => {
    const Btn = `<!--
  @attr aria-label Name.
  @attr data-kind Kind.
-->
<button aria-label="{{aria-label}}" id="{{aria-label | slug}}" data-kind="{{data-kind}}">{#if aria-label}{{aria-label | lower}}{/if}</button>`
    expect(await main(page('<Btn aria-label="Close Me" />', { Btn }))).toBe(
      '<button aria-label="Close Me" id="close-me">close me</button>',
    )
  })

  test('project data shaped like the internal HTML wrapper stays text', async () => {
    const Samples = `<ul>{#each samples as s}<li>{{s.kind}}: {{s.value}}</li>{/each}</ul><p>{{one}}</p>
<script type="application/json" data-snz>
{ "samples": [{ "kind": "html", "value": "<b>hi</b>" }], "one": { "kind": "html", "value": "<img src=x>" } }
</script>`
    expect(await main(page('<Samples />', { Samples }))).toBe(
      '<ul><li>html: &lt;b&gt;hi&lt;/b&gt;</li></ul><p>{&quot;kind&quot;:&quot;html&quot;,&quot;value&quot;:&quot;&lt;img src=x&gt;&quot;}</p>',
    )
  })
})
