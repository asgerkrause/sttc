import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateAstro } from '../build/astro-migration'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'astro-test-')))
  roots.push(root)
  const source = join(root, 'source')
  mkdirSync(join(source, 'src/pages'), { recursive: true })
  return { root, source, target: join(root, 'target') }
}

function page(body = '<h1>Archive</h1>') {
  return `<html><head><title>Press</title></head><body><main>${body}</main></body></html>`
}

test('reject whole near misses, including content outside main and active markup', async () => {
  const { source } = fixture()
  const cases = [
    '---\nthrow Error()\n---\n' + page(),
    page('<h1>{name}</h1>'),
    page('<Card />'),
    page('<script>alert(1)</script>'),
    page('<style>p{}</style>'),
    page('<p onclick="go()">Go</p>'),
    page('<a href="javascript:go()">Go</a>'),
    page('<a href="/../">Go</a>'),
    page('<h1>Hi</p>'),
    page('<h1>A</h1><b>Lost</b>'),
    page('<p>{{slot}}</p>'),
    page().replace('<main>', '<aside>Lost</aside><main>'),
    page().replace('<title>', '<meta charset="utf-8"><title>'),
    page().replace('</head>', '<meta name="author" content="A"></head>'),
    page() + '<p>Lost</p>',
  ]
  for (const [i, value] of cases.entries()) await Bun.write(join(source, 'src/pages', i + '.astro'), value)
  const files = await migrateAstro(source)
  expect(files).toHaveLength(cases.length)
  for (const file of files) expect(file.reason).toBeTruthy()
})

test('inventory conflicts, dependencies and manual files without loading user code', async () => {
  const { source, target } = fixture()
  for (const file of [
    'astro.config.ts',
    'src/layouts/Base.astro',
    'src/components/Card.astro',
    'public/banner.png',
    'src/app.js',
    'src/base.css',
  ]) {
    await Bun.write(join(source, file), 'throw Error("never load")')
  }
  for (const file of [
    'about.astro',
    'about/index.astro',
    '[id].astro',
    '404.astro',
    '../bad.astro',
    'news.md',
    'news.astro',
    'index/index.astro',
    '..\\escape.astro',
  ]) {
    await Bun.write(join(source, 'src/pages', file), page())
  }
  await Bun.write(join(source, 'src/pages/index.astro'), page('<a href="/about/">About</a>'))
  symlinkSync(source, join(source, 'src/pages/loop'))
  const files = await migrateAstro(source, { target })
  expect(files).toEqual(await migrateAstro(source))
  expect(files.map((f) => f.path)).toEqual(files.map((f) => f.path).sort())
  expect(files).toHaveLength(17)
  for (const file of files) expect(file.reason).toBeTruthy()
  expect(files.find((f) => f.path.endsWith('/about.astro'))?.reason).toContain('conflict')
  expect(readdirSync(join(source, '..'))).toEqual(['source'])
})

test('refuse existing, overlapping, traversal and symlink destinations', async () => {
  const { root, source, target } = fixture()
  await Bun.write(join(source, 'src/pages/index.astro'), page())
  mkdirSync(target)
  symlinkSync(source, join(root, 'alias'))
  symlinkSync(target, join(root, 'outside'))
  for (const path of [
    source,
    root,
    target,
    join(source, 'new'),
    join(root, 'alias/new'),
    join(root, 'outside/new'),
    join(root, 'outside'),
    target + '/../new',
  ]) {
    await expect(migrateAstro(source, { target: path, write: true })).rejects.toThrow()
  }
  expect(readdirSync(target)).toEqual([])
  expect(readdirSync(source)).toEqual(['src'])
})

test('destination ancestors must be distinct directories even when case differs', async () => {
  const { root, source } = fixture()
  await Bun.write(join(source, 'src/pages/index.astro'), page())
  const other = join(root, 'SOURCE')
  const target = join(other, 'src/pages/new')
  if (existsSync(other)) {
    await expect(migrateAstro(source, { target, write: true })).rejects.toThrow('overlap')
  } else {
    mkdirSync(join(other, 'src/pages'), { recursive: true })
    await migrateAstro(source, { target, write: true })
    expect(existsSync(join(target, 'src/pages/index.html'))).toBe(true)
  }
  expect(readdirSync(join(source, 'src/pages'))).toEqual(['index.astro'])
  await expect(migrateAstro(source, { target: join(source, 'src/pages/new'), write: true })).rejects.toThrow('overlap')
})

test('write only supported pages once into a new starter and preserve source', async () => {
  const { source, target } = fixture()
  const home = join(source, 'src/pages/index.astro')
  const markup = page('<h1>News</h1><a href="/press/">Press</a>')
  await Bun.write(home, markup)
  await Bun.write(join(source, 'src/pages/press/index.astro'), page())
  await Bun.write(join(source, 'src/pages/skip.astro'), page('<Card />'))
  const plan = await migrateAstro(source, { target })
  expect(plan.filter((f) => !f.reason).map((f) => f.route)).toEqual(['/', '/press/'])
  expect(await migrateAstro(source, { target, write: true })).toEqual(plan)
  expect(readFileSync(home, 'utf8')).toBe(markup)
  expect(readFileSync(join(target, 'src/pages/index.html'), 'utf8')).toContain('<a href="/press/">Press</a>')
  expect(readdirSync(join(target, 'src/pages')).sort()).toEqual(['404.html', 'index.html', 'press.html'])
  await expect(migrateAstro(source, { target, write: true })).rejects.toThrow()
})

test('do not follow source symlinks or convert broken inputs and their dependents', async () => {
  const { root, source, target } = fixture()
  await Bun.write(join(root, 'outside.astro'), page())
  symlinkSync(join(root, 'outside.astro'), join(source, 'src/pages/link.astro'))
  await Bun.write(join(source, 'src/pages/a.astro'), page('<a href="/b/">B</a>'))
  await Bun.write(join(source, 'src/pages/b.astro'), page('<a href="/link/">Link</a>'))
  await Bun.write(join(source, 'src/pages/binary.astro'), new Uint8Array([255]))
  await Bun.write(join(source, 'src/pages/work/index/index.astro'), page())
  const files = await migrateAstro(source)
  expect(files.map((f) => f.reason)).toEqual([
    'Unconverted link to /b/',
    'Unconverted link to /link/',
    'Invalid UTF-8 page',
    'Skipped symlink or special file',
    'Reserved or ambiguous starter path',
  ])
  await expect(migrateAstro(source, { target, write: true })).rejects.toThrow('No supported pages')
  expect(readdirSync(root).sort()).toEqual(['outside.astro', 'source'])
})

for (const body of [
  '<h2>Price</h2><h2>Price</h2>',
  '<h1>C</h1><h2>C++</h2>',
  '<h1>Tabbed\t heading</h1>',
  '<h1>Wrapped\n heading</h1>',
  '<a href="/">A</a>\n<a href="/">B</a>',
]) {
  test('manual when a starter would fail or change text: ' + body, async () => {
    const { source } = fixture()
    await Bun.write(join(source, 'src/pages/index.astro'), page(body))
    expect((await migrateAstro(source))[0].reason).toBeTruthy()
  })
}

for (const ext of ['markdown', 'mdown', 'mkdn', 'mkd', 'mdwn']) {
  test('Markdown conflict .' + ext, async () => {
    const { source } = fixture()
    await Bun.write(join(source, 'src/pages/about.astro'), page())
    await Bun.write(join(source, 'src/pages/about.' + ext), '# About')
    for (const entry of await migrateAstro(source)) expect(entry.reason).toContain('conflict')
  })
}

for (const link of ['src/pages/about.md', 'public/about.html', 'src/pages/about', 'public/about', 'public']) {
  test('claim symlink paths without reading targets: ' + link, async () => {
    const { source, root } = fixture()
    await Bun.write(join(source, 'src/pages/about.astro'), page())
    await Bun.write(join(source, 'src/pages/about-us.astro'), page())
    if (link.startsWith('public/')) mkdirSync(join(source, 'public'))
    if (link === 'public' || link === 'public/about')
      await Bun.write(join(source, 'src/pages/about/news.astro'), page())
    symlinkSync(join(root, 'missing'), join(source, link))
    const files = await migrateAstro(source)
    expect(files.filter((f) => !f.reason).map((f) => f.route)).toEqual(link === 'public' ? [] : ['/about-us/'])
  })
}

test('refuse aliases of the source and nested directories without requiring mount privileges', async () => {
  const { root, source, target } = fixture()
  await Bun.write(join(source, 'src/pages/index.astro'), page())
  mkdirSync(join(root, 'alias/child'), { recursive: true })
  // Isolate the fs mock from other tests. Only directory identity changes.
  const script = `
    import fs from 'node:fs'
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { resolve } from 'node:path'
    const source = resolve('source')
    const alias = resolve('alias')
    const { lstatSync } = fs
    let original = source
    let mounted = alias
    mock.module('node:fs', () => ({
      ...fs,
      lstatSync: (path, options) => lstatSync(path === mounted ? original : path, options),
    }))
    const { migrateAstro } = await import(process.argv[1])
    const write = () => migrateAstro(source, { target: 'alias/child/new', write: true })
    await assert.rejects(write(), /overlap/)
    original = resolve('source/src/pages')
    await assert.rejects(write(), /overlap/)
    await migrateAstro(source, { target: 'target', write: true })
    mounted = resolve('source/src/pages')
    original = source
    await assert.rejects(migrateAstro(source), /Repeated source directory/)
  `
  const engine = join(import.meta.dir, '../build/astro-migration.ts')
  const proc = Bun.spawnSync([process.execPath, '-e', script, engine], { cwd: root })
  expect(proc.exitCode, proc.stderr.toString()).toBe(0)
  expect(readdirSync(join(root, 'alias/child'))).toEqual([])
  expect(existsSync(join(target, 'src/pages/index.html'))).toBe(true)
})
