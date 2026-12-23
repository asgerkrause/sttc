import { describe, expect, test } from 'bun:test'
import { readdir } from 'fs/promises'
import { join } from 'path'
import { BuildError } from '../build/errors'
import { withSite, type Site, type SiteFiles } from './site'

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'

async function readCss(site: Site, name: string) {
  const dir = join(site.dir, 'dist', 'assets', 'css')
  const file = (await readdir(dir)).find((entry) => entry.startsWith(`${name}.`) && entry.endsWith('.css'))
  return file ? site.dist(`assets/css/${file}`) : ''
}

/** The emitted project stylesheet of a site with these files. */
async function projectCss(files: SiteFiles) {
  let css = ''
  await withSite(files, async (site) => {
    await site.build()
    css = await readCss(site, 'styles')
  })
  return css
}

describe('project CSS tokens', () => {
  test('keeps comment markers inside strings and separates tokens around a comment', async () => {
    expect(
      await projectCss({
        'src/styles.css': `.c::before{content:"/* "} .c::after{content:" */"}
p{margin:0/* x */auto;flex:1/**/.5} .a/**/.b{color:red} /* gone */
i{content:"a\\
   b"}`,
      }),
    ).toBe(`.c::before{content:"/* "} .c::after{content:" */"}
p{margin:0 auto;flex:1 .5} .a.b{color:red}
i{content:"a\\
   b"}`)
  })

  test('ignores a commented-out @font-face and @import', async () => {
    const css = await projectCss({
      'src/styles.css':
        '/* @font-face{src:url("./styles/old.woff2")} @import "./styles/gone.css"; */ b::after{content:"@import \'x\';"}',
    })
    expect(css).toBe('b::after{content:"@import \'x\';"}')
  })

  test('reads import conditions past a comment', async () => {
    expect(
      await projectCss({
        'src/styles.css': '@import "./styles/tokens.css" /* tokens; */ layer(tokens);',
        'src/styles/tokens.css': 'b{color:red}',
      }),
    ).toBe('@layer tokens {\nb{color:red}\n}')
  })

  test('points a relative url() of an inlined file at the copied asset', async () => {
    const css = await projectCss({
      'src/styles.css': '@import "./styles/card/card.css"; b{background:url(card/bg.svg)}',
      'src/styles/card/card.css':
        'i{background:url("./bg.svg#x"),url(../../images/icon.svg),url(#y),url(data:image/png;base64,x),url(none.svg)}',
      'src/styles/card/bg.svg': SVG,
      'src/images/icon.svg': SVG,
    })
    expect(css)
      .toBe(`i{background:url("./card/bg.svg#x"),url(../images/icon.svg),url(#y),url(data:image/png;base64,x),url(none.svg)}
b{background:url(card/bg.svg)}`)
  })
})

describe('external @import', () => {
  test('moves above inlined rules and keeps the order of layers', async () => {
    expect(
      await projectCss({
        'src/styles.css': `@charset "utf-8";
@layer reset;
@import "./styles/tokens.css" layer(tokens);
@import url(https://fonts.test/css2?family=Inter:wght@400;700&display=swap) layer(vendor);
body{margin:0}`,
        'src/styles/tokens.css': ':root{--a:1px}',
      }),
    ).toBe(`@charset "utf-8";
@layer reset;
@layer tokens;
@import url(https://fonts.test/css2?family=Inter:wght@400;700&display=swap) layer(vendor);
@layer tokens {
:root{--a:1px}
}
body{margin:0}`)
  })

  test('takes over the conditions of the import around it', async () => {
    const css = await projectCss({
      'src/styles.css': '@import "./styles/base.css";\n@import "./styles/print.css" layer(print) print;',
      'src/styles/base.css': 'b{color:red}',
      'src/styles/print.css':
        '@import "https://cdn.test/a.css";\n@import "https://cdn.test/b.css" (width > 9px);\ni{color:red}',
    })
    const nested = encodeURIComponent('@import "https://cdn.test/b.css" (width > 9px);')
    expect(css).toStartWith(`@import "https://cdn.test/a.css" layer(print) print;
@import url("data:text/css,${nested}") layer(print) print;
b{color:red}`)
  })

  test('refuses two sets of conditions on an address that needs the page origin', async () => {
    await withSite(
      {
        'src/styles.css': '@import "./styles/print.css" print;',
        'src/styles/print.css': '@import "//cdn.test/a.css" layer(cdn);',
      },
      async (site) => {
        const error = await site.build().catch((err: unknown) => err)
        expect(error).toBeInstanceOf(BuildError)
        expect(String(error)).toContain('cannot be combined with "print"')
      },
    )
  })

  test('stays in place when it follows a rule and has no effect', async () => {
    const source = 'b{color:red}\n@import url(https://cdn.test/a.css);'
    expect(await projectCss({ 'src/styles.css': source })).toBe(source)
  })
})

test('a media attribute wraps component and route CSS', async () => {
  await withSite(
    {
      'src/pages/index.html':
        '<h1>Home</h1><Tile />\n<style media="(width &gt; 1px)">nav{color:red}</style>\n<style media="all">p{color:red}</style>',
      'src/components/Tile.html': '<b>Tile</b>\n<style media="print">b{display:none}</style>',
    },
    async (site) => {
      await site.build()
      expect(await readCss(site, 'components')).toContain('@media print {\nb{display:none}\n}')
      const [route] = await readdir(join(site.dir, 'dist', 'assets', 'css', 'routes'))
      expect(await site.dist(`assets/css/routes/${route}`)).toBe(
        '@layer snz.pages.index {\n@media (width > 1px) {\nnav{color:red}\n}\np{color:red}\n}',
      )
    },
  )
})
