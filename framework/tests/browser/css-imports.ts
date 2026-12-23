import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Browser } from 'playwright-core'
import { bundleProjectCss } from '../../build/extract-css'

const FONTS = 'https://cdn.test/fonts.css'
const VENDOR = 'https://cdn.test/vendor.css'
const EXTERNAL = { [FONTS]: '@layer icons{b{color:red}}', [VENDOR]: 'b{color:blue}' }

type SiteFiles = Record<string, string>

/** Source stylesheets that Chromium must render the same way before and after bundling. */
const SITES = {
  'conditional layer before a moved import': {
    'styles.css': `@import "./styles/base.css" layer(base) screen;\n@import "./styles/theme.css" layer(theme);`,
    'styles/base.css': 'b{color:red}',
    'styles/theme.css': `@import url(${FONTS});\nb{color:green}`,
  },
  'nested layer before a moved import': {
    'styles.css': `@import "./styles/base.css";\n@import "./styles/theme.css" layer(theme);`,
    'styles/base.css': '@supports (display:grid){@layer base{b{color:red}}}',
    'styles/theme.css': `@import url(${FONTS});\nb{color:green}`,
  },
  'layer that never applies': {
    'styles.css': `@import "./styles/print.css" layer(late) print;\n@import "./styles/base.css" layer(base);\n@import url(${VENDOR}) layer(late);`,
    'styles/print.css': 'b{color:red}',
    'styles/base.css': 'b{color:green}',
  },
  'layer between two external imports': {
    'styles.css': `@import url(${FONTS});\n@import "./styles/tokens.css" layer(tokens);\n@import url(${VENDOR}) layer(vendor);`,
    'styles/tokens.css': 'b{color:green}',
  },
  'anonymous layer': {
    'styles.css': `@import "./styles/base.css" layer;\n@import url(${VENDOR}) layer(vendor);\n@import "./styles/theme.css" layer;`,
    'styles/base.css': 'b{color:red}',
    'styles/theme.css': `@layer first;\n@import url(${FONTS}) layer(second);\nb{color:green}`,
  },
  'import that browsers ignore': {
    'styles.css': `@import "./styles/base.css" layer(base);\n@layer other;\n@import url(${VENDOR}) layer(vendor);`,
    'styles/base.css': 'b{color:green}',
  },
} satisfies Record<string, SiteFiles>

export async function externalImports(browser: Browser) {
  const dir = await mkdtemp(join(tmpdir(), 'sttc-css-'))
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    let sheets = new Map<string, string>()
    let requested: string[] = []
    await context.route('**/*', (route) => {
      const url = route.request().url()
      if (url === 'https://site.test/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><link rel="stylesheet" href="/styles.css"><b>x</b>',
        })
      requested.push(url)
      return route.fulfill({ contentType: 'text/css', body: sheets.get(url.replace('https://site.test/', '')) ?? '' })
    })
    const render = async (local: SiteFiles) => {
      sheets = new Map(Object.entries({ ...EXTERNAL, ...local }))
      requested = []
      await page.goto('https://site.test/')
      const color = await page.locator('b').evaluate((el) => getComputedStyle(el).color)
      return { color, external: requested.filter((url) => url in EXTERNAL).sort() }
    }
    for (const [name, files] of Object.entries(SITES)) {
      const root = join(dir, name)
      for (const [path, css] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true })
        await writeFile(join(root, path), css)
      }
      const out = join(root, 'dist')
      const bundle = await bundleProjectCss(join(root, 'styles.css'), join(root, 'styles'), out)
      assert.ok(bundle)
      const css = await readFile(join(out, bundle.filename), 'utf8')
      assert.deepEqual(await render({ 'styles.css': css }), await render(files), `${name}\n${css}`)
    }
  } finally {
    await context.close()
    await rm(dir, { recursive: true, force: true })
  }
}
