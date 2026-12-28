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
