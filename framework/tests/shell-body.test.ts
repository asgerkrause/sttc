import { describe, expect, test } from 'bun:test'
import { withSite } from './site'

const shell = (main: string) => `<!doctype html>
<html lang="en">
<head>
  <script src="/router.js" type="module"></script>
  <script src="/assets/js/app.js" type="module"></script>
</head>
<body>
  <!-- <main></main> -->
  ${main}
  <footer>Footer</footer>
</body>
</html>
`

describe('route body in the shell', () => {
  test('dollar sequences reach the page, the title, and JSON-LD unchanged', async () => {
    const text = `$$ $&amp; $' $\` US$&quot; $1`
    await withSite(
      {
        'src/pages/index.html': `<head><SEO title="Pay $$ or US$&quot; now" description="Costs $$ and $&amp;" /></head><h1>Home</h1><p>${text}</p>`,
      },
      async (site) => {
        await site.build()
        const html = await site.dist('index.html')
        expect(html).toContain(`<p>${text}</p>`)
        expect(html).toContain('<title data-snz-head>Pay $$ or US$&quot; now</title>')
        expect(html).toContain('"name":"Pay $$ or US$\\" now"')
        expect(html.match(/<\/main>/g)).toHaveLength(1)
      },
    )
  })

  test('fills an empty <main> that has attributes, line breaks, or a comment', async () => {
    for (const [main, open] of [
      ['<main id="content" class="a > b"></main>', '<main id="content" class="a > b">'],
      ['<main>\n  </main>', '<main>'],
      ['<main data-route-root></main>', '<main>'],
      ['<main id="content"><!-- route --></main>', '<main id="content">'],
      ['<main class="a data-route-root b"></main>', '<main class="a data-route-root b">'],
      ['<template><main class="t"></main></template><main></main>', '</template><main>'],
      ['<template><template></template><main></main></template><main></main>', '</template><main>'],
      ['<textarea><main id="t"></main><template></textarea><main></main>', '</textarea><main>'],
      ['<textarea>Paste a <script> or <!-- tag</textarea><main></main><script>1</script>', '</textarea><main>'],
      ['<template data-base=/docs/><main id="t"></main></template><main></main>', '</template><main>'],
      ['<svg><metadata><![CDATA[<main></main>]]></metadata></svg><main></main>', '</svg><main>'],
      ['<noscript><main></main></noscript><main></main>', '</noscript><main>'],
      ['<sCript type="text/plain"><main></main></sCript><main></main>', '</sCript><main>'],
      ['<!-- <Gone /> <Image /> --><main></main>', '<main>'],
      ['<script src="https://x.test/a.js"></SCRIPT><main></main>', '</SCRIPT><main>'],
    ] as const) {
      await withSite({ 'src/shell.html': shell(main) }, async (site) => {
        await site.build()
        const html = await site.dist('index.html')
        expect(html).toContain(`${open}\n<h1 id="home">Home</h1>\n`)
        expect(html).toContain('<!-- <main></main> -->')
      })
    }
  })

  test('leaves a comment in an SVG title of a component alone', async () => {
    const title = '<title>Home<!-- <title>Old</title> <Gone /> <Image src="bad.jpg" /> --></title>'
    await withSite(
      { 'src/shell.html': shell('<svg><IconTitle /></svg><main></main>'), 'src/components/IconTitle.html': title },
      async (site) => {
        await site.build()
        expect(await site.dist('index.html')).toContain(`<svg>${title}</svg><main>`)
      },
    )
  })

  test('fails when the shell has no empty <main>', async () => {
    for (const main of [
      '<div id="app"></div>',
      '<main><p>Own content</p></main>',
      '<template><main></main></template>',
      '<textarea><main></main></textarea>',
    ]) {
      await withSite({ 'src/shell.html': shell(main) }, async (site) => {
        await expect(site.build()).rejects.toMatchObject({
          message: 'The shell has no empty <main> for the route body',
          file: 'src/shell.html',
        })
      })
    }
  })
})
