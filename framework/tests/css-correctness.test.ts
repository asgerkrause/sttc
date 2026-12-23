import { describe, expect, test } from 'bun:test'
import { readdir, symlink } from 'fs/promises'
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

  test('copies a font behind a symlink that the CSS names', async () => {
    const face = (path: string) => `@font-face{font-family:x;src:url("${path}") format("woff2")}`
    await withSite(
      {
        'shared/a.woff2': 'font a',
        'shared/b.woff2': 'font b',
        'shared/c.woff2': 'font c',
        'src/styles/base.css': '',
        'src/styles.css': face('./styles/a.woff2') + face('./styles/shared/b.woff2'),
      },
      async (site) => {
        await symlink('../../shared/a.woff2', join(site.dir, 'src', 'styles', 'a.woff2'))
        await symlink('../../shared', join(site.dir, 'src', 'styles', 'shared'))
        await site.build()
        const css = await readCss(site, 'styles')
        const fonts = [...css.matchAll(/url\("\.\/([^"]+)"\)/g)].map(([, file]) => file)
        expect(await Promise.all(fonts.map((file) => site.dist(`assets/css/${file}`)))).toEqual(['font a', 'font b'])
        const emitted = await readdir(join(site.dir, 'dist', 'assets', 'css'))
        expect(emitted.filter((file) => file.endsWith('.woff2'))).toHaveLength(2)

        await site.write({ 'src/styles.css': face('../shared/a.woff2') })
        await expect(site.build()).rejects.toThrow('Missing font file')
      },
    )
  })

  test('reads import conditions past a comment', async () => {
    expect(
      await projectCss({
        'src/styles.css': '@import "./styles/tokens.css" /* tokens; */ layer(tokens);',
        'src/styles/tokens.css': 'b{color:red}',
      }),
    ).toBe('@layer tokens {\nb{color:red}\n}')
  })

  test('accepts a comment without spaces between import conditions', async () => {
    expect(
      await projectCss({
        'src/styles.css': '@import "./styles/tokens.css" layer(tokens)/* base */supports(display:grid)/**/screen;',
        'src/styles/tokens.css': 'b{color:red}',
      }),
    ).toBe('@media screen {\n@supports (display:grid) {\n@layer tokens {\nb{color:red}\n}\n}\n}')
  })

  test('keeps a compound selector whose escaped class ends in a digit', async () => {
    expect(await projectCss({ 'src/styles.css': '.w-1\\.5/* half */.x{color:red}' })).toBe('.w-1\\.5.x{color:red}')
  })

  test('reads past data: URIs of several megabytes', async () => {
    const data = 'A'.repeat(5 << 20)
    const files = {
      'src/styles.css': `i{background:url(data:image/png;base64,${data})} p{background:url("data:image/png;base64,${data}")}
@import "./styles/font.css"; /* gone */`,
      'src/styles/font.css': '@font-face{font-family:I;src:url("./inter.woff2") format("woff2")}',
      'src/styles/inter.woff2': 'font',
    }
    await withSite(files, async (site) => {
      await site.build()
      const css = await readCss(site, 'styles')
      expect(css.replaceAll(data, 'DATA')).toMatch(
        /^i\{background:url\(data:image\/png;base64,DATA\)\} p\{background:url\("data:image\/png;base64,DATA"\)\}\n@font-face\{font-family:I;src:url\("\.\/inter\.\w{8}\.woff2"\) format\("woff2"\)\}$/,
      )
      expect(await site.dist('index.html')).toMatch(/<link rel="preload" href="\/assets\/css\/inter\.\w{8}\.woff2"/)
    })
  })

  test('leaves a malformed @import alone without slowing down', async () => {
    for (const source of [
      `@import ${'url(a.png) '.repeat(5000)}{}`,
      `${'@import '.repeat(5000)}{}`,
      `${'@import "x '.repeat(5000)}{}`,
      `${'url("a '.repeat(5000)}{}`,
    ]) {
      expect(await projectCss({ 'src/styles.css': source })).toBe(source)
    }
  })

  test('writes a folder name with spaces as a valid unquoted url()', async () => {
    const css = await projectCss({
      'src/styles.css': '@import "./styles/my icons (1)/icons.css";',
      'src/styles/my icons (1)/icons.css': 'i{background:url(bg.svg)}',
      'src/styles/my icons (1)/bg.svg': SVG,
    })
    expect(css).toContain('url(./my%20icons%20%281%29/bg.svg)')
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

  test('declares the layers of moved-over rules with their conditions', async () => {
    const css = await projectCss({
      'src/styles.css': `@import url(https://fonts.test/a.css);
@import "./styles/base.css" layer(base) screen;
@import "./styles/plain.css" layer;
@import url(https://cdn.test/b.css) layer(vendor);`,
      'src/styles/base.css': '@layer x{b{color:red}} i{color:red}',
      'src/styles/plain.css': 'u{color:red}',
    })
    const [first, layers, second] = css.split('\n')
    expect(first).toBe('@import url(https://fonts.test/a.css);')
    const sheet = decodeURIComponent(layers).match(/^@import url\("data:text\/css,(.*)"\);$/)?.[1]
    const name = css.match(/@layer +(sttc-anonymous-\d+) \{\nu/)?.[1]
    expect(sheet).toBe(`@media screen{@layer base{@layer x{}}}@layer ${name}{}`)
    expect(second).toBe('@import url(https://cdn.test/b.css) layer(vendor);')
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
