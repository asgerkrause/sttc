// What the check reads from a built page: links, asset references, titles, and launch rules.

import { describe, expect, test } from 'bun:test'
import { withSite, type SiteFiles } from './site'

const og = await new Bun.Image(new URL('../../templates/default/src/images/og.png', import.meta.url).pathname)
  .resize(1200, 630, { fit: 'fill' })
  .png()
  .bytes()

/** The build error of a site, or '' when it builds. */
async function buildError(files: SiteFiles, flags: string[] = []) {
  let message = ''
  await withSite(files, async (site) => {
    message = await site.build(flags).then(
      () => '',
      (error: Error & { file?: string; hint?: string }) => `${error.file ?? ''} ${error.message} ${error.hint ?? ''}`,
    )
  })
  return message
}

const page = (body: string) => ({ 'src/pages/a.html': `<h1>A</h1>${body}` })
const post = (body: string) => ({
  'src/templates/post.html': '<h1>{{title}}</h1>{{body}}',
  'src/templates/posts-index.html': '<h1>Posts</h1>',
  'content/posts/hi.md': `---\ntitle: Hi\ndescription: Hi.\ndate: 2026-05-26\n---\n${body}`,
})
const shell = (head: string, body = '') => ({
  'src/shell.html': `<!doctype html><html><head>${head}</head><body><main></main>${body}</body></html>`,
})

function siteJson(url: string) {
  return JSON.stringify({ name: 'Fixture', url, description: 'A small site for renderer tests.', image: '/og.webp' })
}

/** A page that passes every launch rule, plus `body`. */
function launch(body: string, url = 'https://fixture.test') {
  const seo = (title: string) =>
    `<head><SEO title="${title}" description="${title}: a description long enough for the launch check to accept." /></head><h1>${title}</h1>`
  return buildError(
    {
      'src/site.json': siteJson(url),
      'src/images/og.png': og,
      'src/pages/index.html': `${seo('Start')}${body}`,
      'src/pages/404.html': seo('Not found'),
    },
    ['--launch'],
  )
}

describe('internal links', () => {
  test('a missing route fails with a fragment, a query, either quote, or an entity', async () => {
    const error = await buildError(
      page(`<a href="/one/#team">1</a><a href="/two/?x=1">2</a><a href='/three/' title="href=x">3</a>
<a HREF="/f&#105;ve/">5</a><map><area href="/six/" alt="6"></map>`),
    )
    const missing = [...error.matchAll(/: broken route (\S+)/g)].map((match) => match[1])
    expect(missing).toEqual(['/five/', '/one/', '/six/', '/three/', '/two/'])
  })

  test('comments, code samples, data attributes, other hosts, and unquoted values are not checked links', async () => {
    expect(
      await buildError(
        page(`<!-- <a href="/old/">Old</a> --><pre><code>&lt;a href="/pricing/"&gt;</code></pre><div data-href="/x/">x</div>
<a href="//example.org/x">Ext</a><a href="https://example.org/y">Ext</a><a href="#top">Top</a><a href=/bare/>B</a>`),
      ),
    ).toBe('')
  })

  test('literal markup in a text element does not hide the links after it', async () => {
    const text = '<textarea>Paste a <!-- tag</textarea><iframe>or <!-- here</iframe>'
    expect(await buildError(page(`${text}<a href="/gone/">g</a>`))).toContain('broken route /gone/')
    const error = await launch(`${text}<img src="/assets/images/gone.webp"><a href="/"></a>`)
    expect(error).toContain('missing public asset /assets/images/gone.webp')
    expect(error).toContain('image missing alt')
    expect(error).toContain('link has no accessible name')
  })

  test('a link may target any emitted file, a dotted route, or an encoded name', async () => {
    expect(
      await buildError({
        ...page(`<a href="/feed.xml">RSS</a><a href="/sitemap.xml?v=1">Map</a><a href="/site.jsonld">Graph</a>
<a href="/v1.2">v1.2</a><a href="/v1.2/">v1.2</a><a href="/q&amp;a/">Q</a><a href="/q%26a/#top">Q</a>`),
        'src/pages/v1.2.html': '<h1>v1.2</h1>',
        'src/pages/q&a.html': '<h1>Questions</h1>',
        ...post('Hi'),
      }),
    ).toBe('')
  })

  test('a link to a folder without a page, or with a null byte, is broken', async () => {
    const error = await buildError({
      ...page('<a href="/assets/files/docs/">Docs</a><a href="/assets/files">Files</a><a href="/a%00b/">Null</a>'),
      'src/files/docs/menu.pdf': 'pdf',
    })
    expect(error).toContain('broken asset /assets/files/docs/')
    expect(error).toContain('broken asset /assets/files\n')
    expect(error).toContain('broken route /a%00b/')
  })
})

describe('public asset references', () => {
  test('another host is not a local asset in HTML, JSON, CSS, or scripts', async () => {
    expect(
      await buildError({
        ...page(`<img src="https://cdn.example.org/assets/images/logo.png" alt="Logo">
<img src="//cdn.example.org/assets/images/logo.png" srcset="https://cdn.example.org/v1/assets/images/b.png 2x" alt="Logo">`),
        ...shell('', '<script type="application/json">{"src":"https://cdn.example.org/assets/files/a.json"}</script>'),
        'src/styles.css': 'body{background:url(https://cdn.example.org/assets/images/bg.png)}',
        'src/files/data.json': '{"text":"See https://cdn.example.org/assets/images/logo.png."}',
      }),
    ).toBe('')
  })

  test('only the image, video, and file folders of the own host are checked', async () => {
    const urls = ['/assets/js/x.js', 'https://fixture.test/assets/js/x.js', '//fixture.test/assets/files']
    expect(await buildError(page(urls.map((url) => `<img src="${url}" alt="">`).join('')))).toBe('')
  })

  test('comments and visible text are not references', async () => {
    expect(
      await buildError({
        ...page('<!-- <img src="/assets/images/old.webp"> --><code>/assets/images/sample.webp</code>'),
        ...post('Put it at `/assets/files/sample.pdf`.'),
      }),
    ).toBe('')
  })

  test('names with parentheses, entities, and apostrophes resolve in attributes and route JSON', async () => {
    expect(
      await buildError({
        ...page(`<a href="/assets/files/report(1).pdf">1</a><a href="/assets/files/q&amp;a.pdf">2</a>
<a href="/assets/files/o'neil.pdf">3</a><a href="/assets/files/a)b.pdf#page=2">4</a>
<img src="/assets/files/a)b.pdf" srcset="/assets/files/o'neil.pdf 1x, /assets/files/a)b.pdf 2x" alt="">
<p style="background:url(&quot;/assets/files/o'neil.pdf&quot;)">4</p>
<p style="background:url(/assets/files/report(1).pdf)">5</p>`),
        'src/styles.css': `a{background:url("/assets/files/o'neil.pdf")}b{background:url('/assets/files/a)b.pdf')}`,
        'src/files/report(1).pdf': 'pdf',
        'src/files/q&a.pdf': 'pdf',
        "src/files/o'neil.pdf": 'pdf',
        'src/files/a)b.pdf': 'pdf',
      }),
    ).toBe('')
  })

  test('punctuation after a path does not make it missing, unless no such file exists either way', async () => {
    const files = { 'src/files/a.pdf': 'pdf', 'src/files/b.pdf.': 'pdf', "src/files/o'n(1).pdf": 'pdf' }
    const values = [
      ':',
      "'s",
      "o'n(1).pdf).",
      'a.pdf.',
      'a.pdf;',
      'a.pdf, ',
      'a.pdf)',
      "a.pdf'",
      "a.pdf's",
      "a.pdf.')",
      'b.pdf.',
    ]
    const html = values.map((value) => `<p title="/assets/files/${value}">x</p>`).join('')
    const json = JSON.stringify(values.map((value) => `/assets/files/${value}`))
    expect(await buildError({ ...page(html), ...files, 'src/files/list.json': json })).toBe('')
    const missing = `<p title="/assets/files/gone.pdf.">x</p><p title="/assets/files/'a'.pdf">x</p>`
    const error = await buildError({ ...page(missing), ...files })
    expect(error).toContain('missing public asset /assets/files/gone.pdf.')
    expect(error).toContain("missing public asset /assets/files/'a'.pdf")
  })

  test('a srcset is split as in a browser', async () => {
    const files = { 'src/files/a.pdf': 'pdf', "src/files/o'n.pdf": 'pdf', 'src/files/a,b.pdf': 'pdf' }
    const srcset = (...values: string[]) =>
      page(values.map((value) => `<img alt="" src="/assets/files/a.pdf" srcset="${value}">`).join(''))
    const good = [
      "/assets/files/a.pdf 1x,/assets/files/o'n.pdf 2x",
      "/assets/files/a.pdf, /assets/files/o'n.pdf 2x",
      "/assets/files/a,b.pdf 1x,,/assets/files/o'n.pdf 2x,",
      "data:image/png;base64,AA== 1x,/assets/files/o'n.pdf (a, b) 2x",
    ]
    expect(await buildError({ ...srcset(...good), ...files })).toBe('')
    const error = await buildError({
      ...srcset("/assets/files/x'1.pdf 1x,/assets/files/x'2.pdf 2x", "/assets/files/x'3.pdf,\n/assets/files/x'4.pdf"),
      ...files,
    })
    for (const n of [1, 2, 3, 4]) expect(error).toContain(`missing public asset /assets/files/x'${n}.pdf\n`)
  })

  test('every place that can hold a reference still fails on a missing file', async () => {
    const error = await buildError({
      ...page(`<img src="/assets/images/src.webp" srcset="/assets/images/set-1.webp 1x, /assets/images/set-2.webp 2x" alt="">
<div data-bg="/assets/images/data.webp" data-props="{&quot;src&quot;:&quot;/assets/images/props.webp&quot;}"
  style="background:url('/assets/images/style.webp')"></div>
<img src="https://fixture.test/assets/images/own.webp" alt=""><img src="//fixture.test/assets/images/own-2.webp" alt="">
<img src="https://Fixture.test/assets/images/own-3.webp" alt="">`),
      ...shell(
        `<style>b{background:url(/assets/images/inline.webp)}</style>
<script type="application/ld+json">{"@context":"https://schema.org","image":"https://fixture.test/assets/images/ld.webp"}</script>`,
        '<script>const a = ["https://cdn.test/x", "/assets/images/script.webp"]</script>',
      ),
      'src/files/data.json': '{"list":["/assets/images/json.webp 1x, /assets/images/json-2.webp 2x"]}',
      'src/files/extra.css':
        'i{background:url(//cdn.test/x.png),url(/assets/images/css.webp),url("/assets/images/css-2.webp")}',
    })
    for (const name of 'src set-1 set-2 data props style own own-2 own-3 script inline ld json json-2 css css-2'.split(
      ' ',
    ))
      expect(error).toContain(`missing public asset /assets/images/${name}.webp`)
  })
})

describe('comments', () => {
  const Promo = '<div><h2>{{slot:heading}}</h2>{{slot}}</div>'
  const components = { 'src/components/Promo.html': Promo, 'src/components/Tip.html': '<b title="{{title}}">T</b>' }
  /** The same markup in a page, a component, a content template, and the shell. */
  const everywhere = (html: string): SiteFiles[] => [
    page(html),
    { ...page('<Card />'), 'src/components/Card.html': `<i>c</i>${html}` },
    { ...post('Hi'), 'src/templates/post.html': `<h1>{{title}}</h1>${html}{{body}}` },
    shell('', html),
    shell(html),
  ]

  test('a slot or a placeholder in a comment is not live', async () => {
    const dead = '<!-- <Promo><slot name="heading">Old</slot></Promo>\n<Tip title="{{missing}}" /> {{gone}} -->'
    for (const files of everywhere(dead)) expect(await buildError({ ...components, ...files })).toBe('')
    const inside = page('<Promo><!-- <slot name="heading">Old</slot> --></Promo>')
    expect(await buildError({ ...components, ...inside })).toBe('')
    expect(await buildError({ 'src/files/old.html': '<!-- {{gone}} <slot> --><p>Old</p>' })).toBe('')
  })

  test('a real one next to a comment still fails', async () => {
    for (const files of everywhere('<!--\n<slot> {{gone}} --><p>{{missing}}</p><slot name="x">y</slot><!-- x -->')) {
      const error = await buildError({ ...components, ...files })
      expect(error).toContain('unresolved template placeholder "{{missing}}"')
      expect(error).toContain('stray <slot> tag "<slot name="x">" in output')
      expect(error).not.toContain('gone')
    }
    const error = await buildError(page('<!--\n<slot> --><textarea><!-- {{missing}} --></textarea>'))
    expect(error).toContain('unresolved template placeholder "{{missing}}"')
  })

  test('a commented-out <SEO /> neither names the page nor fails', async () => {
    const dead = '<!-- <SEO title="Old" /> -->'
    await withSite(
      {
        ...shell(`<meta charset="utf-8">${dead}`, dead),
        'src/pages/a.html': `<head>${dead}\n<SEO title="New" />\n<meta name="x" content="y"></head>${dead}<h1>A</h1>`,
        'src/pages/b.html': `<head>${dead}</head><h1>B</h1>`,
      },
      async (site) => {
        await site.build()
        expect(await site.dist('a/index.html')).toContain('<title data-snz-head>New</title>')
        expect(await site.dist('a/index.html')).toContain('<meta name="x" content="y" data-snz-head>')
        expect(await site.dist('b/index.html')).toContain('<title data-snz-head>B — Fixture</title>')
      },
    )
    const starter = await Bun.file(new URL('../../templates/default/src/pages/index.html', import.meta.url)).text()
    const old = starter.match(/<SEO[^>]*>/)?.[0]
    const index = `<head><!-- ${old} --><SEO title="New" /></head><h1>Home</h1>`
    expect(await buildError({ 'src/pages/index.html': index }, ['--launch'])).not.toContain('launch title')
    expect(await buildError(page('<SEO title="Real" />'))).toContain('only accepted inside the route <head>')
    expect(await buildError(shell('<SEO title="Real" />'))).toContain('route-only')
  })
})

describe('page title', () => {
  test('an SVG title in the shell head is not the page title', async () => {
    const svg = '<svg><title>Sprite</title></svg>'
    for (const head of [svg, `<noscript>${svg}</noscript>`]) {
      const shell = `<!doctype html>
<html lang="en"><head>${head}<script src="/router.js" type="module"></script>
<script src="/assets/js/app.js" type="module"></script></head><body><main></main></body></html>`
      await withSite({ 'src/shell.html': shell }, async (site) => {
        await site.build()
        expect(JSON.parse(await site.dist('routes/index.json')).title).toBe('Fixture')
      })
    }
  })

  test('an inline SVG title is not part of the page title', async () => {
    const svg = '<svg role="img" viewBox="0 0 1 1"><title>GitHub</title></svg>'
    await withSite({ 'src/pages/a.html': `<head><SEO title="Page A" /></head><h1>A</h1>${svg}` }, async (site) => {
      await site.build()
      expect(JSON.parse(await site.dist('routes/a.json')).title).toBe('Page A')
    })
    expect(await launch(`<a href="/">${svg}</a>`)).toBe('')
  })
})

describe('launch rules', () => {
  test('a link is named by the images and labels inside it', async () => {
    expect(
      await launch(`<a href="/"><img src="/assets/og.webp" alt="Acme home"></a>
<a href="/"><svg role="img" aria-label="Acme home"></svg></a>`),
    ).toBe('')
    expect(await launch('<a href="/"><img src="/assets/og.webp" alt=""></a>')).toContain('link has no accessible name')
    expect(await launch('<a href="/">&nbsp;<!-- Home --></a>')).toContain('link has no accessible name')
  })

  test('a bare alt is an empty alt, and a commented image is no image', async () => {
    expect(await launch('<img src="/assets/og.webp" alt><!-- <img src="/x.png"> --><!-- <h1>Old</h1> -->')).toBe('')
    expect(await launch('<img src="/assets/og.webp" data-alt="x">')).toContain('image missing alt')
  })

  test('public hosts pass, whatever text they contain', async () => {
    for (const url of [
      'https://www.local-shop.dk',
      'https://localhosting.dk',
      'https://myexample.com',
      'https://8.8.8.8',
    ])
      expect(await launch('<a href="https://www.local.ch/en">Swiss</a> http://localhost.example.org', url)).toBe('')
  })

  const hosts =
    'localhost app.localhost my-mac.local example.com www.example.com 0.0.0.0 127.0.0.1 127.1 10.0.0.8 172.16.0.1 192.168.1.10 169.254.1.1 [::1] [fd00::1] [fe80::1] localhost.'
  test.each([...hosts.split(' ').map((host) => `https://${host}`), 'http://fixture.test'])(
    '%s fails as site.url',
    async (url) => {
      expect(await launch('', url)).toContain('launch site.url must be a public https URL')
    },
  )

  test('private hosts fail in output', async () => {
    for (const url of [
      'http://localhost:${port}/',
      'http://localhost, now',
      'https://a.local/x',
      'http://192.168.1.10',
      'http://[::1]:3000',
    ])
      expect(await launch(`<p>${url}</p>`)).toContain('private URL in output')
  })
})

describe('page names', () => {
  test('/home/ is an ordinary route', async () => {
    await withSite({ 'src/pages/home.html': '<h1>Home base</h1>' }, async (site) => {
      await site.build()
      const html = await site.dist('home/index.html')
      expect(html).toContain('href="/home/index.md"')
      expect(html).toContain('href="/routes/home.json"')
    })
  })

  test('a name with an ampersand builds and its sitemap is valid XML', async () => {
    await withSite({ 'src/pages/q&a.html': '<h1>Questions</h1>' }, async (site) => {
      await site.build()
      expect(await site.dist('sitemap.xml')).toContain('<loc>https://fixture.test/q&amp;a/</loc>')
    })
  })

  test('a name that changes the URL fails and names the file', async () => {
    for (const name of ['c#', 'why?', '100%', 'c#/index']) {
      const error = await buildError({ [`src/pages/${name}.html`]: '<h1>X</h1>' })
      expect(error).toContain(`src/pages/${name}.html Unsafe page filename`)
    }
  })

  test('a route over the build output fails and names the file', async () => {
    for (const name of ['assets', 'assets/brand', 'sitemap.xml', 'llms.txt']) {
      const error = await buildError({ [`src/pages/${name}.html`]: '<h1>X</h1>' })
      expect(error).toContain(`src/pages/${name}.html Reserved route "/${name}/"`)
    }
  })

  test('a feed file name is reserved only when the site has posts', async () => {
    for (const name of ['feed.xml', 'feed.json']) {
      const files = { [`src/pages/${name}.html`]: '<h1>X</h1>' }
      expect(await buildError(files)).toBe('')
      expect(await buildError({ ...files, ...post('Hi') })).toContain(
        `src/pages/${name}.html Reserved route "/${name}/"`,
      )
    }
  })

  test('an unlisted page under /assets/ still builds', async () => {
    expect(await buildError({ 'src/pages/assets/brand.html': '<head><SEO unlisted /></head><h1>Brand</h1>' })).toBe('')
  })

  test('two routes with one Markdown file fail and name both sources', async () => {
    const error = await buildError({ 'src/pages/routes.html': '<h1>Routes</h1>' })
    expect(error).toContain('src/pages/routes.html Two routes write /routes/index.md')
    expect(error).toContain('src/pages/index.html (static)')
    expect(await buildError({ 'src/pages/routes.html': '<head><SEO unlisted /></head><h1>Routes</h1>' })).toBe('')
  })

  test('a robots noindex tag without unlisted points to unlisted', async () => {
    const files = {
      'src/pages/a.html': '<head><SEO title="A" /><meta name="robots" content="noindex"></head><h1>A</h1>',
    }
    expect(await buildError(files)).toContain('Use <SEO ... unlisted />')
  })
})

test('the launch check finds a private host without a scheme', async () => {
  for (const url of [
    '//localhost:3000/',
    ' //localhost:4000',
    '//%6cocalhost:4000',
    '//127%2E0%2E0%2E1/',
    'http://localhost%2Fx',
  ])
    expect(await launch(`<a href="${url}">Demo</a>`), url).toContain('private URL')
  expect(await launch('<a href=//localhost:3000/>Demo</a>')).toContain('private URL')
})

test('the launch check finds a private host in a srcset candidate', async () => {
  for (const srcset of [
    '//a.example.org/a.png 1x, //localhost/b.png 2x',
    "//a.example.org/o'neil.png 1x, //localhost/b 2x",
    '//a.example.org/a 1x,&#32;//localhost/b 2x',
    '//a.example.org/foo&nbsp;(img 1x, //localhost/b 2x',
  ])
    expect(await launch(`<img alt="A" srcset="${srcset}">`), srcset).toContain('private URL')
})

test('the launch check finds a private host in other URL attributes', async () => {
  for (const tag of [
    '<a href="/" ping="/x //localhost/y">Demo</a>',
    '<q cite="//localhost/doc">Demo</q>',
    '<img alt="A" src="/\t/localhost/b">',
    '<object data=" //localhost/"></object>',
  ])
    expect(await launch(tag), tag).toContain('private URL')
})

test('the launch check keeps commas inside srcset URLs', async () => {
  for (const srcset of [
    'https://a.example.org/crop,//localhost/b 2x',
    'https://a.example.org/b,&nbsp;//localhost/b 2x',
  ])
    expect(await launch(`<img alt="A" srcset="${srcset}">`), srcset).toBe('')
})

test('the launch check accepts private hosts in code samples and prose', async () => {
  for (const attr of ['data-example-srcset', 'data', 'src', 'cite', 'action'])
    expect(await launch(`<code-sample ${attr}=" //localhost/ is the local server.">Demo</code-sample>`), attr).toBe('')
  expect(await launch('<p>Set host = " //localhost" in development.</p>')).toBe('')
})

test('the launch check accepts public hosts with a private host in the path or query', async () => {
  for (const url of [
    'https://a.example.org/x(//localhost)/y',
    'https://a.example.org/p.url(//localhost)/b',
    'https://a.example.org/?host=//10.1.2.3',
    '//a.example.org',
  ])
    expect(await launch(`<a href="${url}">Demo</a>`), url).toBe('')
})

test('content_text is prose in the feed only', async () => {
  const files = { 'src/files/catalog.json': '{"content_text":"/assets/files/absent.pdf"}' }
  expect(await buildError(files)).toContain('/assets/files/absent.pdf')
})
