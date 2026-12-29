import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

const cli = join(import.meta.dir, '../cli/sttc.ts')
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'sttc-audit-'))
  dirs.push(dir)
  const files = {
    'src/site.json': JSON.stringify({
      name: 'Fixture',
      description: 'Synthetic fixture.',
      url: 'https://fixture.test',
      locale: 'en',
    }),
    'src/shell.html':
      '<!doctype html><html lang="en"><head><link rel="stylesheet" href="/assets/files/a.css"><script defer src="/assets/files/a.js"></script></head><body><main></main></body></html>',
    'src/styles.css': 'body{margin:0}',
    'src/app.ts': 'export {}',
    'src/pages/index.html': '<h1>Home</h1>',
    'src/pages/404.html': '<h1>Missing</h1>',
    'src/pages/work/example.html':
      '<h1>Æ</h1><!-- <img src="/fake"> --><img loading="lazy" src="../../assets/files/b.png?1" srcset="/assets/files/b.png 1x, https://fixture.test/assets/files/c.png 2x"><img src="https://elsewhere.test/unknown">',
    'src/files/a.css': 'body{background:url("./b.png#hash")}',
    'src/files/a.js': 'void 0',
    'src/files/b.png': '123',
    'src/files/c.png': '4567',
  }
  for (const [path, value] of Object.entries(files)) await Bun.write(join(dir, path), value)
  return dir
}
function audit(dir: string, code = 0, json = true) {
  const proc = Bun.spawnSync(['bun', cli, 'audit', '--performance', ...(json ? ['--json'] : [])], { cwd: dir })
  const out = proc.stdout.toString()
  expect(proc.exitCode, proc.stderr.toString() + out).toBe(code)
  return out
}
test('counts distinct local files per nested route including CSS URLs and responsive candidates', async () => {
  const dir = await fixture()
  const out = audit(dir)
  expect(audit(dir)).toBe(out)
  const bytes = await Bun.file(join(dir, 'dist/work/example/index.html')).bytes()
  const result: unknown = JSON.parse(out)
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({
          path: '/work/example/',
          bytes: expect.objectContaining({ html: bytes.length, htmlGzip: Bun.gzipSync(bytes).length, media: 7 }),
          files: expect.arrayContaining([
            expect.objectContaining({ path: '/assets/files/b.png', shared: true, responsive: true, deferred: false }),
            expect.objectContaining({ path: '/assets/files/c.png', responsive: true, deferred: true }),
            expect.objectContaining({
              path: '/assets/files/a.js',
              shared: true,
              deferred: true,
              raw: 6,
              gzip: Bun.gzipSync('void 0').length,
            }),
          ]),
          unknown: expect.arrayContaining([expect.stringContaining('elsewhere.test')]),
        }),
      ]),
    },
  })
  expect(audit(dir, 0, false)).toContain('/work/example/')
})
test('overrides defaults by metric, fails one byte over, compares against an earlier successful audit', async () => {
  const dir = await fixture()
  const before = audit(dir)
  await Bun.write(join(dir, 'before.json'), before)
  const config = join(dir, 'performance.json')
  await Bun.write(
    config,
    JSON.stringify({ defaults: { media: 3 }, routes: { '/work/example/': { media: 7 } }, baseline: 'before.json' }),
  )
  audit(dir)
  await Bun.write(join(dir, 'src/files/c.png'), '45678')
  await rm(join(dir, 'src/pages/index.html'))
  await Bun.write(join(dir, 'src/pages/new.html'), '<h1>New</h1>')
  const result: unknown = JSON.parse(audit(dir, 1))
  expect(result).toMatchObject({
    errors: [
      {
        message: expect.stringMatching(/work\/example.*media.*8.*7/),
        file: 'performance.json',
        hint: expect.any(String),
      },
    ],
    performance: {
      comparison: {
        added: ['/new/'],
        removed: ['/'],
        deltas: expect.arrayContaining([expect.objectContaining({ path: '/work/example/', media: 1 })]),
      },
    },
  })
})
test('rejects invalid limits, unmatched routes, missing or malformed baselines and symlinks', async () => {
  const dir = await fixture()
  const config = join(dir, 'performance.json')
  for (const value of [
    { defaults: { media: -1 } },
    { defaults: { js: 1.5 } },
    { default: { css: 4 } },
    { routes: { '/typo/': { js: 3 } } },
    { baseline: '../before.json' },
    { baseline: 'missing.json' },
  ]) {
    await Bun.write(config, JSON.stringify(value))
    expect(audit(dir, 1)).toContain('performance.json')
  }
  await Bun.write(config, '{"baseline":"before.json"}')
  const file = join(dir, 'before.json')
  for (const invalid of [
    '{',
    '{}',
    '{"command":"audit","version":1,"outcome":"success","errors":[],"warnings":[],"performance":{"routes":[]}}',
  ]) {
    await Bun.write(file, invalid)
    expect(audit(dir, 1)).toContain('before.json')
  }
  await rm(file)
  await symlink(join(dir, 'src/site.json'), file)
  expect(audit(dir, 1)).toContain('symlink')
  await rm(config)
  await rm(join(dir, 'dist'), { recursive: true, force: true })
  await symlink(join(dir, 'src'), join(dir, 'dist'))
  expect(audit(dir, 1)).toContain('symlink')
})

test('rejects duplicate keys, duplicate paths and inconsistent or incomplete measurements', async () => {
  const dir = await fixture()
  const good = audit(dir)
  const config = join(dir, 'performance.json')
  await Bun.write(config, '{"defaults":{"css":0,"css":9000}}')
  expect(audit(dir, 1)).toContain('duplicate JSON key')
  await Bun.write(config, '{"baseline":"before.json"}')
  for (const bad of [
    good.replace('"path":"/404/"', '"path":"/"'),
    good.replace('"media":3', '"media":4'),
    good.replace('"htmlGzip"', '"missing"'),
    good.replace('"outcome":"success"', '"outcome":"failure"'),
    good.replace('"path":"/assets/files/a.js"', '"path":"/assets/files/a.css"'),
  ]) {
    expect(bad).not.toBe(good)
    await Bun.write(join(dir, 'before.json'), bad)
    expect(audit(dir, 1)).toContain('before.json')
  }
})
test('fails on absent or unsafe local evidence and a symlink inside previous output', async () => {
  const dir = await fixture()
  for (const url of ['/assets/files/absent.png', '/%2e%2e%2fsrc/site.json']) {
    await Bun.write(join(dir, 'src/pages/index.html'), '<img src="' + url + '">')
    expect(audit(dir, 1)).toMatch(/absent.png|Unsafe asset path/)
  }
  await symlink(join(dir, 'src'), join(dir, 'dist', 'linked'))
  expect(audit(dir, 1)).toContain('symlink')
})

test('counts SVG, object and frame resources and labels remote frames', async () => {
  const dir = await fixture()
  for (const name of ['sprite.svg', 'icon.svg', 'object.svg', 'frame.html'])
    await Bun.write(join(dir, 'src/files', name), '1234')
  await Bun.write(
    join(dir, 'src/pages/index.html'),
    `<svg><use href="/assets/files/sprite.svg#a"/><image xlink:href="/assets/files/icon.svg"/></svg>
 <object data="/assets/files/object.svg"></object><iframe src="/assets/files/frame.html"></iframe>
 <iframe src="https://video.test/embed"></iframe>`,
  )
  await Bun.write(join(dir, 'performance.json'), '{"routes":{"/":{"media":18}}}')
  const result: unknown = JSON.parse(audit(dir, 1))
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({
          path: '/',
          bytes: expect.objectContaining({ media: 19 }),
          unknown: expect.arrayContaining([
            'https://video.test',
            'embedded dependencies: /assets/files/frame.html',
            'embedded dependencies: /assets/files/object.svg',
          ]),
        }),
      ]),
    },
  })
})
test('marks module dependencies and host paths in both output modes', async () => {
  const dir = await fixture()
  await Bun.write(join(dir, 'src/files/a.js'), "import('./chunk.js')")
  const shell = join(dir, 'src/shell.html')
  await Bun.write(
    shell,
    (await Bun.file(shell).text()).replace(
      '</head>',
      '<script defer src="/_vercel/insights/script.js"></script></head>',
    ),
  )
  for (const json of [true, false]) {
    const out = audit(dir, 0, json)
    expect(out).toContain('module dependencies: /assets/files/a.js')
    expect(out).toContain('host path: /_vercel/insights/script.js')
  }
})
test('rejects baseline from another compressor version', async () => {
  const dir = await fixture()
  const report = audit(dir)
  expect(report).toContain('"bunVersion":"' + Bun.version + '"')
  await Bun.write(join(dir, 'before.json'), report.replace(Bun.version, '0.0.0'))
  await Bun.write(join(dir, 'performance.json'), '{"baseline":"before.json"}')
  expect(audit(dir, 1)).toContain('Bun version')
})
test('allows colons in POSIX routes', async () => {
  if (process.platform === 'win32') return
  const dir = await fixture()
  await Bun.write(join(dir, 'src/pages/co:lon.html'), '<h1>Colon</h1>')
  expect(audit(dir)).toContain('/co:lon/')
})
test('picture candidates inherit lazy loading from the fallback image', async () => {
  const dir = await fixture()
  await Bun.write(
    join(dir, 'src/pages/index.html'),
    '<picture><source srcset="/assets/files/c.png 1x"><img loading="lazy" src="/assets/files/b.png"></picture>',
  )
  const result: unknown = JSON.parse(audit(dir))
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({
          path: '/',
          files: expect.arrayContaining([
            expect.objectContaining({ path: '/assets/files/c.png', deferred: true, responsive: true }),
          ]),
        }),
      ]),
    },
  })
})

test('flags inline frame and embed descendants without fetching the overridden iframe src', async () => {
  const dir = await fixture()
  await Bun.write(join(dir, 'src/files/embed.html'), '<img src="/assets/files/b.png">')
  await Bun.write(
    join(dir, 'src/pages/index.html'),
    '<iframe src="/ignored" srcdoc="&lt;img src=/assets/files/c.png&gt;"></iframe><embed src="/assets/files/embed.html"><iframe src="data:text/html,test"></iframe>',
  )
  const result: unknown = JSON.parse(audit(dir))
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({
          path: '/',
          unknown: [
            'embedded dependencies: /assets/files/embed.html',
            'embedded dependencies: data URL',
            'embedded dependencies: iframe srcdoc',
          ],
        }),
      ]),
    },
  })
})
test('directory embeds share a single index file across aliases and self references', async () => {
  const dir = await fixture()
  await Bun.write(
    join(dir, 'src/pages/index.html'),
    '<iframe src="/work/example"></iframe><object data="/work/example/"></object><embed src="/work/example/index.html"><iframe src="/"></iframe>',
  )
  const result: unknown = JSON.parse(audit(dir))
  const length = Bun.file(join(dir, 'dist/work/example/index.html')).size
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({
          path: '/',
          bytes: expect.objectContaining({ media: length + 3 }),
          unknown: ['embedded dependencies: /index.html', 'embedded dependencies: /work/example/index.html'],
        }),
      ]),
    },
  })
})
test('counts prefetched text once with gzip even without an as hint', async () => {
  const dir = await fixture()
  const shell = join(dir, 'src/shell.html')
  await Bun.write(
    shell,
    (await Bun.file(shell).text()).replace(
      '<head>',
      '<head><link rel="prefetch" href="/assets/files/a.js"><link rel="prefetch" href="/assets/files/other.js?v=1">',
    ),
  )
  await Bun.write(join(dir, 'src/files/other.js'), 'void 1')
  const result: unknown = JSON.parse(audit(dir))
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({
          path: '/',
          files: expect.arrayContaining([
            expect.objectContaining({
              path: '/assets/files/other.js',
              kind: 'js',
              raw: 6,
              gzip: Bun.gzipSync('void 1').length,
            }),
          ]),
        }),
      ]),
    },
  })
})
test('counts CSS image-set strings and URLs but skips type strings and ordinary content', async () => {
  const dir = await fixture()
  await Bun.write(join(dir, 'src/files/d.png'), '12345')
  await Bun.write(
    join(dir, 'src/files/a.css'),
    `a{background:image-set("b.png" type("image/png") 1x, url('c.png') 2x);content:"ignored"}b{background:-webkit-image-set('d.png' 1x, "b.png" 2x)}`,
  )
  const result: unknown = JSON.parse(audit(dir))
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({
          path: '/',
          bytes: expect.objectContaining({ media: 12 }),
          unknown: [],
          files: expect.arrayContaining(
            ['b', 'c', 'd'].map((name) =>
              expect.objectContaining({ path: '/assets/files/' + name + '.png', responsive: true }),
            ),
          ),
        }),
      ]),
    },
  })
})

test('budgets SVG presentation URLs and table backgrounds once, ignoring colors and fragments', async () => {
  const dir = await fixture()
  for (const name of ['mask', 'filter', 'clip', 'paint', 'marker'])
    await Bun.write(join(dir, 'src/files', name + '.svg'), '12345')
  await Bun.write(
    join(dir, 'src/pages/index.html'),
    `<svg mask="url(/assets/files/mask.svg#m)">
      <g filter="blur(1px) URL(&quot;/assets/files/filter.svg#f&quot;)" clip-path="url('assets/files/clip.svg#c')">
        <path fill="url(/assets/files/paint.svg#a) red" stroke="url(/assets/files/paint.svg#b)"
          marker-end="url(/assets/files/marker.svg#arrow)"/>
        <path fill="#fff" stroke="blue" mask="url(#inline)" filter="none"/>
      </g>
    </svg>
    <div background="/assets/ignored" filter="url(/assets/ignored)"></div>
    <table background="/assets/files/c.png"><tr><td background="/assets/files/b.png">Cell</td></tr></table>`,
  )
  await Bun.write(join(dir, 'performance.json'), '{"routes":{"/":{"media":31}}}')
  const result: unknown = JSON.parse(audit(dir, 1))
  expect(result).toMatchObject({
    errors: [{ message: '/ media: 32 bytes exceeds limit 31' }],
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({ path: '/', bytes: expect.objectContaining({ media: 32 }), unknown: [] }),
      ]),
    },
  })
})

test('flags speculative navigation without charging the linked document or interpreting other JSON', async () => {
  const dir = await fixture()
  const shell = join(dir, 'src/shell.html')
  const template = await Bun.file(shell).text()
  for (const type of ['speculationrules', 'application/json']) {
    await Bun.write(
      shell,
      template.replace(
        '</head>',
        `<script type="${type}">{"prefetch":[{"urls":["/work/example/"],"eagerness":"immediate"}]}</script></head>`,
      ),
    )
    const result: unknown = JSON.parse(audit(dir))
    expect(result).toMatchObject({
      performance: {
        routes: expect.arrayContaining([
          expect.objectContaining({
            path: '/',
            bytes: expect.objectContaining({ media: 3 }),
            unknown: type === 'speculationrules' ? ['speculative navigation: speculationrules'] : [],
          }),
        ]),
      },
    })
  }
})

test('charges column and column group backgrounds once each', async () => {
  const dir = await fixture()
  await Bun.write(join(dir, 'src/files/group.png'), '12345')
  await Bun.write(
    join(dir, 'src/pages/index.html'),
    `<table><colgroup background="/assets/files/group.png"><col background="/assets/files/c.png">
      <col background="/assets/files/c.png"></colgroup><tr><td>A</td><td>B</td></tr></table>`,
  )
  await Bun.write(join(dir, 'performance.json'), '{"routes":{"/":{"media":11}}}')
  expect(audit(dir, 1)).toContain('/ media: 12 bytes exceeds limit 11')
})

test('tracks SVG context through foreignObject and counts marker shorthand only in CSS', async () => {
  const dir = await fixture()
  for (const name of ['outer', 'inner', 'css', 'after']) await Bun.write(join(dir, 'src/files', name + '.svg'), '12345')
  await Bun.write(
    join(dir, 'src/pages/index.html'),
    `<svg><foreignObject mask="url(/assets/files/outer.svg#m)">
      <div mask="url(/assets/ignored)">
        <svg><path marker-start="url(/assets/files/inner.svg#m)" marker="url(/assets/ignored)"/></svg>
        <p fill="url(/assets/ignored)">HTML</p>
      </div>
    </foreignObject>
    <path marker-mid="url(/assets/files/after.svg#m)" style="marker:url(/assets/files/css.svg#m)"/></svg>`,
  )
  const result: unknown = JSON.parse(audit(dir))
  expect(result).toMatchObject({
    performance: {
      routes: expect.arrayContaining([
        expect.objectContaining({ path: '/', bytes: expect.objectContaining({ media: 23 }), unknown: [] }),
      ]),
    },
  })
})
