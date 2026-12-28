import { expect, test } from 'bun:test'
import { readdir, readFile } from 'fs/promises'
import { join } from 'path'
import { withSite } from './site'

const config = { name: 'Static', url: 'https://fixture.test', description: 'Native site', scroll: 'native' }
const files = { 'src/site.json': JSON.stringify({ ...config, runtime: 'none' }) }

test('native scroll keeps the default runtime until explicitly disabled', async () => {
  await withSite(
    {
      'src/pages/index.html': '<h1>Home</h1><a href="/docs/#intro">Docs</a>',
      'src/pages/docs.html':
        '<h1 id="intro">Docs</h1><details><summary>More</summary>Text</details><div data-active="manual"><video autoplay></video></div>',
      'src/components/Unused.html': '<div></div><script>el.hidden = true</script>',
    },
    async (site) => {
      const shell = await readFile(join(site.dir, 'src/shell.html'), 'utf8')
      await site.write({
        'src/shell.html': shell.replace('</body>', '<script type="speculationrules">{}</script></body>'),
      })
      await site.build()
      expect(await site.dist('index.html')).toMatch(/router\.[a-f0-9]+\.js/)
      await site.write(files)
      await site.build()
      for (const path of ['index.html', 'docs/index.html', '404.html']) {
        const html = await site.dist(path)
        expect(html).not.toMatch(/<script[^>]*\bsrc=/i)
        expect(html).toContain('application/ld+json')
        expect(html).toContain('speculationrules')
      }
      expect(await site.dist('index.html')).toContain('href="/docs/#intro"')
      expect(await site.dist('docs/index.html')).toContain('<summary>More</summary>')
      expect(await readdir(join(site.dir, 'dist/assets/js'))).toEqual([])
    },
  )
})

test('static mode rejects invalid settings and runtime dependencies at their source', async () => {
  for (const [file, content] of [
    ['src/site.json', JSON.stringify({ ...config, runtime: false })],
    ['src/site.json', JSON.stringify({ ...config, runtime: 'none', scroll: 'lenis' })],
    ['src/app.ts', 'console.log("active")'],
    ['src/pages/index.html', '<script>console.log("route")</script><h1>Home</h1>'],
    ['src/components/Panel.html', '<div></div><script>el.hidden = true</script>'],
    ['src/shell.html', '<html><head><script src="/other.js"></script></head><body><main></main></body></html>'],
    ['src/shell.html', '<html><head><script>console.log(1)</script></head><body><main></main></body></html>'],
    ['src/pages/index.html', '<button aria-controls="menu" aria-expanded="false">Menu</button>'],
    ['src/pages/index.html', '<a href="/" data-snz-track="home">Home</a>'],
    ['src/pages/index.html', '<video autoplay></video>'],
    ['src/pages/index.html', '<a href="java&#115;cript:alert(1)">Open</a>'],
    [
      'src/shell.html',
      '<html><head><script src="/router.js" onload="start()"></script></head><body><main></main></body></html>',
    ],
    ['src/pages/index.html', '<button onclick="alert(1)">Open</button>'],
    ['src/pages/index.html', '<head><link rel="modulepreload" href="/other.js"></head><h1>Home</h1>'],
  ] as const) {
    await withSite(
      {
        ...files,
        'src/pages/index.html': '<Panel />',
        'src/components/Panel.html': '<div>Home</div>',
        [file]: content,
      },
      async (site) => {
        await expect(site.build()).rejects.toMatchObject({
          file: expect.stringContaining(file),
          message: expect.stringContaining('runtime'),
          hint: expect.any(String),
        })
      },
    )
  }
})

const shellWith = (body: string) => `<html><head></head><body>${body}</body></html>`

test('static navigation marks only the current same-origin page in shared nav', async () => {
  const nav =
    '<nav><a href="/" aria-current="page">Home</a><a href="/docs/?q=1#intro">Docs</a><a href="https://other.test/" aria-current="step">Other</a></nav>'
  await withSite(
    { ...files, 'src/shell.html': shellWith(nav + '<main></main>'), 'src/pages/docs.html': '<h1 id="intro">Docs</h1>' },
    async (site) => {
      await site.build()
      expect(await site.dist('index.html')).toContain(nav)
      expect(await site.dist('docs/index.html')).toContain(
        nav.replace(' aria-current="page"', '').replace('>Docs', ' aria-current="page">Docs'),
      )
    },
  )
})

test('static autoplay inherits manual activity from the shell', async () => {
  await withSite(
    {
      ...files,
      'src/shell.html': shellWith('<main data-active="manual"></main>'),
      'src/pages/index.html': '<video autoplay></video>',
    },
    async (site) => {
      await site.build()
      expect(await site.dist('index.html')).toContain('<video autoplay>')
    },
  )
})

const nested = '<div><template shadowrootmode="open"><script src="/other.js"></script></template></div>'
for (const markup of [
  nested,
  '<iframe srcdoc="&lt;script src=&quot;/other.js&quot;&gt;&lt;/script&gt;"></iframe>',
  '<iframe srcdoc="<script src=/other.js></script>"></iframe>',
  '<link rel="prefetch" href="/assets/js/other.js">',
  '<link rel="prefetch" href="/assets/js/other.mjs?cache=1">',
  '<a href="&#1;javascript:alert(1)">Open</a>',
  '<script type="module" type="application/json">console.log("active")</script>',
  '<a href="javascript:alert(1)" href="/">Open</a>',
]) {
  test('static mode rejects ' + markup, async () => {
    await withSite(
      {
        ...files,
        'src/app/other.js': 'console.log(1)',
        'src/app/other.mjs': 'console.log(1)',
        'src/shell.html': shellWith(markup + '<main></main>'),
      },
      async (site) => {
        await expect(site.build()).rejects.toMatchObject({
          file: 'src/shell.html',
          message: expect.stringContaining('runtime'),
        })
      },
    )
  })
}

test('ordinary templates remain inert and intact', async () => {
  const inert =
    '<template>' +
    nested +
    '<iframe srcdoc="&lt;script&gt;"></iframe><link rel="prefetch" href="x.js"><nav><a href="/">Example</a></nav></template>'
  await withSite({ ...files, 'src/shell.html': shellWith(inert + '<main></main>') }, async (site) => {
    await site.build()
    expect(await site.dist('index.html')).toContain(inert)
  })
})
