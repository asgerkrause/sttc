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
  for (const url of ['/absent.png', '/%2e%2e%2fsrc/site.json']) {
    await Bun.write(join(dir, 'src/pages/index.html'), '<img src="' + url + '">')
    expect(audit(dir, 1)).toMatch(/Missing local file|Unsafe asset path/)
  }
  await symlink(join(dir, 'src'), join(dir, 'dist', 'linked'))
  expect(audit(dir, 1)).toContain('symlink')
})
