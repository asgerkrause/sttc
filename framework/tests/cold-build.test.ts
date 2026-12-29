import { expect, test } from 'bun:test'
import { join } from 'path'
import { compare } from '../benchmarks/incremental/site'
import { buildWithDependencies } from '../build/index'
import { withSite } from './site'

const source = 'src/pages/rooms.html'
const capture = (rootDir: string) => buildWithDependencies({ rootDir, logger: { log() {}, warn() {} } })
const seo = '<SEO title="A &gt; B &lt;meta&gt;" description="Fish &amp; chips" />'

test('generated and authored heads match an independent checked build with dependency capture', async () => {
  const files = {
    [source]: `<head>${seo}</head><h1>Rooms</h1><template><p>Hidden</p></template><p>A &amp; B</p>`,
    'src/pages/custom.html':
      '<head><meta name="test" content="a > b"><!-- <link> --><script type="application/json">"<meta>"</script></head><p>Visible</p>',
    'src/pages/styled.html': '<p>Styled</p><style>p{color:red}</style>',
    'src/pages/photo.html': '<head><SEO image="/assets/images/hero.webp" /></head><p>Photo</p>',
    'src/images/hero.png': Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
    'src/pages/empty.html': `<head>${seo}</head>`,
    'content/posts/news.md': '---\ntitle: News\ndescription: Updates\ndate: 2026-01-01\n---\n\n**Fresh**',
    'src/templates/post.html': '<article>{{body}}</article>',
    'src/components/Section.html': '<div>{{slot}}</div>',
  }
  await withSite(files, async (site) => {
    await site.build()
    await withSite(files, async (clean) => {
      const { dependencies } = await capture(clean.dir)
      expect(dependencies.uncertainImages).toContain('/photo/')
      expect(dependencies.lookup('src/pages/styled.html').style).toBe('route')
      compare(join(site.dir, 'dist'), join(clean.dir, 'dist'))
    })
    expect(await site.dist('rooms/index.html')).toContain('<title data-snz-head>A &gt; B &lt;meta&gt;')
    expect(await site.dist('rooms/index.md')).toBe('# Rooms\n\nA & B\n')
    expect(await site.dist('empty/index.md')).toBe('\n')
    expect(await site.dist('insights/news/index.md')).toContain('**Fresh**')
    const custom = await site.dist('custom/index.html')
    expect(custom).toContain('<meta name="test" content="a > b" data-snz-head>')
    expect(custom).toContain('<!-- <link> -->')
    expect(custom).toContain('data-snz-head>"<meta>"</script>')
    expect(await site.dist('custom/index.md')).toBe('Visible\n')
    const styled = await site.dist('styled/index.html')
    expect(styled).toContain('data-snz-route-css data-snz-head>')
    expect(styled.indexOf('data-snz-route-css')).toBeGreaterThan(styled.indexOf('/assets/css/styles.'))
  })
})

test('a second SEO directive still fails at its source with and without capture', async () => {
  await withSite({ [source]: `<head>${seo}\n<SEO /></head>` }, async (site) => {
    const error = { file: source, line: 2, message: '<SEO /> cannot render in the route <head>' }
    await expect(site.build()).rejects.toMatchObject(error)
    await expect(capture(site.dir)).rejects.toMatchObject(error)
  })
})

test('a text edit still publishes one route and matches every independent dev output', async () => {
  const framework = join(import.meta.dir, '..')
  const env = { ...process.env, SNZ_DEV: '1' }
  const page = (text: string) => ({ [source]: `<head>${seo}</head><p>${text}</p>` })
  await withSite(page('Before'), async (site) => {
    let snapshot = ''
    const initial = Bun.spawn([process.execPath, join(framework, 'build/index.ts'), '--dev-snapshot'], {
      cwd: site.dir,
      env,
      stdout: 'pipe',
      ipc(message: unknown) {
        if (typeof message === 'string') snapshot = message
      },
    })
    expect(await initial.exited).toBe(0)
    expect(snapshot).toBeTruthy()
    await site.write(page('After &amp; more'))
    const edit = Bun.spawn([process.execPath, join(framework, 'dev.ts'), '--stage-page'], {
      cwd: site.dir,
      env,
      stdin: 'pipe',
      stdout: 'pipe',
      ipc(message: unknown) {
        if (message === 'ready') {
          edit.stdin.write('p')
          edit.stdin.end()
        }
      },
    })
    edit.stdin.write(`{"source":"${source}","snapshot":${snapshot}}\n`)
    await edit.stdin.flush()
    expect(await edit.exited).toBe(0)
    expect(await new Response(edit.stdout).text()).toContain('built 1 route in')
    await withSite(page('After &amp; more'), async (clean) => {
      const build = Bun.spawn([process.execPath, join(framework, 'build/index.ts')], { cwd: clean.dir, env })
      expect(await build.exited).toBe(0)
      compare(join(site.dir, 'dist'), join(clean.dir, 'dist'))
    })
  })
})
