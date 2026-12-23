import { describe, expect, test } from 'bun:test'
import { readdir } from 'fs/promises'
import { join } from 'path'
import { withSite, type Site } from './site'

async function appJs(site: Site) {
  const dir = join(site.dir, 'dist', 'assets', 'js')
  const file = (await readdir(dir)).find((entry) => entry.startsWith('app.'))
  return site.dist(`assets/js/${file}`)
}

function shell(head: string) {
  return `<!doctype html>
<html lang="en">
<head>
  <script src="/router.js" type="module"></script>
  <script src="/assets/js/app.js" type="module"></script>
  ${head}
</head>
<body><main></main></body>
</html>`
}

describe('script and style extraction', () => {
  test('leaves commented-out scripts, styles, and data blocks alone', async () => {
    const dead = '<!-- <style>b{display:none}</style> <script>window.dead = 1</script> -->'
    await withSite(
      {
        'src/shell.html': shell('<!-- <script>window.dead = 2</script> -->'),
        'src/pages/index.html': `<h1>Home</h1><Tile />\n${dead}`,
        'src/components/Tile.html': `<!-- <script type="application/json" data-snz>{"title":"Dead"}</script> -->
<script type="application/json" data-snz>{"title":"Live"}</script>
<b>{{title}}</b>
${dead}`,
      },
      async (site) => {
        await site.build()
        expect(await site.dist('index.html')).toContain(`<b>Live</b>\n${dead}`)
        expect(await appJs(site)).not.toContain('dead')
        expect((await readdir(join(site.dir, 'dist', 'assets', 'css'))).join()).toMatch(/^styles\.[a-f0-9]+\.css$/)
      },
    )
  })

  test('compiles only JavaScript types and keeps data scripts in place', async () => {
    const rules = '<script type="speculationrules">{"prefetch":[{"source":"document"}]}</script>'
    const map = '<script type="importmap">{"imports":{}}</script>'
    const data = '<script type="application/json" id="deck">{"deck":1}</script>'
    const settings = '<script type="application/json" id="settings">{"a": {"b": [1]}}</script>'
    await withSite(
      {
        'src/shell.html': shell(
          `${rules}\n  ${map}\n  ${settings}\n  <script type="text/javascript">window.shellRan = 1</script>\n  <script type="module">window.moduleRan = 1</script>`,
        ),
        'src/pages/index.html': `${data}\n<h1>Home</h1><Tile />`,
        'src/components/Tile.html': `<b>Tile</b>${data.replace('deck"', 'tile"')}`,
      },
      async (site) => {
        await site.build()
        const html = await site.dist('index.html')
        expect(html).toContain(rules)
        expect(html).toContain(map)
        expect(html).toContain(settings)
        expect(html).toContain(data)
        expect(html).toContain('<b>Tile</b><script type="application/json" id="tile">')
        expect(html).not.toContain('Ran = 1')
        const app = await appJs(site)
        expect(app).toContain('window.shellRan=1')
        expect(app).toContain('window.moduleRan=1')
      },
    )
  })

  test('keeps scripts that a loader or consent tool starts later', async () => {
    const lazy = '<script class="lazy" data-src="https://embed.test/w.js"></script>'
    const bound = '<script :src="url">window.fallbackRan = 1</script>'
    const consent = '<script type="text/plain" data-category="ads">window.adsRan = 1</script>'
    await withSite(
      {
        'src/shell.html': shell(`${lazy}\n  ${consent}`),
        'src/pages/index.html': '<h1>Home</h1><Tile />',
        'src/components/Tile.html': `<div>${lazy}${bound}${consent}</div>`,
      },
      async (site) => {
        await site.build()
        const html = await site.dist('index.html')
        expect(html).toContain(`${lazy}\n  ${consent}`)
        expect(html).toContain(`<div>${lazy}${bound}${consent}</div>`)
        expect(await appJs(site)).not.toContain('Ran')
      },
    )
  })

  test('cleaning unset attributes leaves the text of a data script as written', async () => {
    const code = `card('<b class="a  b" style="color:red;;margin:0" id="">')`
    await withSite(
      {
        'src/pages/index.html': '<h1>Home</h1><Tile />',
        'src/components/Tile.html': `<div class="x {{tone}}"><script type="text/plain" class="ads {{tone}}" id="{{id}}">${code}</script></div>`,
      },
      async (site) => {
        await site.build()
        expect(await site.dist('index.html')).toContain(
          `<div class="x"><script type="text/plain" class="ads">${code}</script></div>`,
        )
      },
    )
  })

  test('the check reads asset paths in a data script as JSON', async () => {
    const page = (path: string) => `<h1>Home</h1><script type="application/json">{"file":"${path}"}</script>`
    await withSite(
      { "src/files/it's(1).pdf": 'x', 'src/pages/index.html': page("/assets/files/it's(1).pdf") },
      async (site) => {
        await site.build()
        await site.write({ 'src/pages/index.html': page('/assets/files/gone.pdf') })
        await expect(site.build()).rejects.toThrow('missing public asset /assets/files/gone.pdf')
      },
    )
  })

  test('data scripts at the top of a route stay in the page and do not end the top', async () => {
    const consent = '<script type="text/plain" data-category="ads">window.adsRan = 1</script>'
    const data = '<script type="application/json" id="deck">{"deck":1}</script>'
    const first = '<script>window.first = 1</script>'
    const second = '<script>window.second = 1</script>'
    const top = `${consent}\n${first}\n${data}\n\n${second}\n`
    await withSite({}, async (site) => {
      for (const [source, body] of [
        [`${top}<h1>Home</h1>`, `${consent}\n${data}\n\n<h1 id="home">Home</h1>`],
        [
          `${top}<head>\n  <SEO title="Top" description="Scripts first." />\n</head>\n<h1>Home</h1>`,
          `${consent}\n${data}\n\n<h1 id="home">Home</h1>`,
        ],
      ]) {
        await site.write({ 'src/pages/index.html': source })
        await site.build()
        const html = await site.dist('index.html')
        expect(html).toContain(body)
        expect(html.indexOf(consent)).toBeGreaterThan(html.indexOf('<main>'))
        if (source.includes('<SEO')) expect(html).toContain('<title data-snz-head>Top<')
        const app = await appJs(site)
        expect(app).toContain('window.first=1')
        expect(app).toContain('window.second=1')
        expect(app).not.toContain('adsRan')
      }
      for (const late of [`${consent}<p>x</p>${first}`, `${consent}<!-- c -->${first}`]) {
        await site.write({ 'src/pages/index.html': late })
        await expect(site.build()).rejects.toThrow('<script> only allowed at top of route file')
      }
    })
  })

  test('keeps blank lines that are content', async () => {
    const pre = '<pre>a = 1\n\n\ndef f():\n    pass</pre>'
    await withSite(
      {
        'src/shell.html': shell('').replace('<main>', `${pre.replace('a = 1', 'shell')}<main>`),
        'src/pages/index.html': `<script>window.a = 1</script>\n<h1>Home</h1>\n\n<style>b{}</style>\n\n${pre}<Tile />`,
        'src/components/Tile.html': `${pre.replace('a = 1', 'tile')}\n<script>el.id = 'x'</script>`,
      },
      async (site) => {
        await site.build()
        const html = await site.dist('index.html')
        expect(html).toContain(`</h1>\n\n${pre}`)
        expect(html).toContain('tile\n\n\ndef')
        expect(html).toContain('shell\n\n\ndef')
      },
    )
  })
})

describe('app bundle scopes', () => {
  const names = Array.from({ length: 54 }, (_, index) => `let local${index} = Math.random()`)
  const app = `${names.join('\n')}\nwindow.sample = () => [${names.map((_, index) => `local${index}`).join()}]\n`

  test('scripts resolve the subpath imports of the project', async () => {
    await withSite(
      {
        'package.json': '{"sideEffects":false,"imports":{"#unit":"./src/unit.ts"}}',
        'src/unit.ts': 'export const unit = 7',
        'src/app.ts': 'window.app = 1',
        'src/shell.html': shell('<script>import { unit } from "#unit"; window.unit = unit</script>'),
      },
      async (site) => {
        await site.build()
        const page = { app: 0, unit: 0 }
        new Function('window', await appJs(site))(page)
        expect(page).toEqual({ app: 1, unit: 7 })
      },
    )
  })

  test('app names never capture the globals of authored scripts', async () => {
    await withSite(
      {
        'package.json': '{"sideEffects":false}',
        'src/app.ts': app,
        'src/shell.html': shell(
          '<script>const e = { ready: 1 }; window.order = [typeof window.sample, String(e.ready)]</script>\n<script>window.shared = e.ready</script>',
        ),
        'src/pages/index.html': '<script>window.route = L.map(`a\nb`)</script>\n<h1>Home</h1><Tile />',
        'src/components/Tile.html': '<b>Tile</b><script>window.tile = L.map(el)</script>',
      },
      async (site) => {
        await site.build()
        const calls: unknown[] = []
        const page = {
          order: [''],
          shared: 0,
          snz: {
            onPage: (_slug: string, run: () => void) => run(),
            _registerComponent: (_name: string, mount: (el: string) => void) => mount('root'),
          },
        }
        const leaflet = { map: (value: unknown) => calls.push(value) }
        new Function('window', 'L', await appJs(site))(page, leaflet)
        expect(page.order).toEqual(['function', '1'])
        expect(page.shared).toBe(1)
        expect(calls).toEqual(['root', 'a\nb'])
      },
    )
  })
})

test('a data script in the route head keeps its text', async () => {
  const json = '{"icon":"<svg><title>Home</title></svg>"}'
  const head = `<head><SEO title="Home" /><script type="application/json">${json}</script></head>`
  await withSite({ 'src/pages/index.html': `${head}<h1>Hi</h1>` }, async (site) => {
    await site.build()
    expect(await site.dist('index.html')).toContain(`<script type="application/json" data-snz-head>${json}</script>`)
  })
})
