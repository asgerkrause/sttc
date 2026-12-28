import { withSite } from './site'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { BuildError } from '../build/errors'
import { componentScriptBlocks, routeScriptBlocks, writeAppJs, type ScriptBlock } from '../build/extract-js'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'snz-app-bundle-'))
  tempDirs.push(dir)
  return dir
}

describe('app bundle writer', () => {
  test('bundles TypeScript app entry imports and appends generated route scripts', async () => {
    const root = await makeTempDir()
    const src = join(root, 'src')
    const dist = join(root, 'dist', 'assets', 'js')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'helper.ts'), 'export const value: string = "bundled"\n')
    await writeFile(join(src, 'app.ts'), 'import { value } from "./helper"\nwindow.__appValue = value\n')

    const blocks: ScriptBlock[] = [{ label: 'route:about', slug: 'about', code: 'window.__routeRan = true' }]
    const filename = await writeAppJs(join(src, 'app.ts'), dist, blocks)
    const bundled = await readFile(join(dist, filename), 'utf8')

    expect(filename).toMatch(/^app\.[a-f0-9]+\.js$/)
    expect(bundled).toContain('bundled')
    expect(bundled).toContain('window.snz?.onPage("about"')
    expect(bundled).toContain('window.__routeRan=!0')
  })

  test('keeps the exports of the app entry', async () => {
    const root = await makeTempDir()
    await writeFile(
      join(root, 'app.ts'),
      'export const answer = 42\nexport { answer as "my-widget" }\nexport default "demo"\n',
    )
    const filename = await writeAppJs(join(root, 'app.ts'), join(root, 'dist'), [])
    expect({ ...(await import(join(root, 'dist', filename))) }).toEqual({
      answer: 42,
      'my-widget': 42,
      default: 'demo',
    })
  })

  test('registers component lifecycle scripts against router runtime API', async () => {
    const root = await makeTempDir()
    const src = join(root, 'src')
    const dist = join(root, 'dist', 'assets', 'js')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'app.js'), 'window.__appLoaded = true\n')

    const blocks = componentScriptBlocks(
      new Map([['Counter', ['window.__mountedComponent = el.dataset.snzComponent']]]),
    )
    const filename = await writeAppJs(join(src, 'app.js'), dist, blocks)
    const bundled = await readFile(join(dist, filename), 'utf8')

    expect(bundled).toContain('window.snz?._registerComponent("Counter"')
    expect(bundled).toContain('window.__mountedComponent=')
    expect(bundled).toContain('.dataset.snzComponent')
  })

  test('names the component file when a lifecycle script does not parse', async () => {
    const root = await makeTempDir()
    const src = join(root, 'src')
    const dist = join(root, 'dist', 'assets', 'js')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'app.js'), 'window.__appLoaded = true\n')

    const blocks = componentScriptBlocks(
      new Map([
        ['Counter', ['window.__ok = 1']],
        ['Hero', ['const = 1']],
      ]),
    )
    let error: unknown
    try {
      await writeAppJs(join(src, 'app.js'), dist, blocks)
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(BuildError)
    expect((error as BuildError).file).toBe('src/components/Hero.html')
    expect((error as BuildError).message).toContain('component:Hero')
    expect((error as BuildError).message).not.toContain('.app-build')
  })

  test('names the app entry when it does not bundle', async () => {
    const root = await makeTempDir()
    const src = join(root, 'src')
    const dist = join(root, 'dist', 'assets', 'js')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'app.ts'), 'const = 1\n')
    let error: unknown
    try {
      await writeAppJs(join(src, 'app.ts'), dist, [])
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(BuildError)
    expect((error as BuildError).file).toBe(join(src, 'app.ts'))
  })

  test.each([
    [undefined, undefined, 'development', 'development'],
    ['', undefined, 'development', 'development'],
    ['development', undefined, 'development', 'development'],
    ['test', undefined, 'test', 'development'],
    ['staging', undefined, 'staging', 'development'],
    ['production', undefined, 'production', 'fallback'],
    ['production', 'test', 'test', 'development'],
  ])('browser bundles with NODE_ENV=%s and BUN_ENV=%s', async (NODE_ENV, BUN_ENV, mode, condition) => {
    const root = await makeTempDir()
    const pkg = join(root, 'node_modules/mode-package')
    await mkdir(pkg, { recursive: true })
    const exports = { development: './dev.js', production: './prod.js', default: './fallback.js' }
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports }))
    await writeFile(join(pkg, 'dev.js'), 'export default "development"')
    await writeFile(join(pkg, 'prod.js'), 'export default "production"')
    await writeFile(join(pkg, 'fallback.js'), 'export default "fallback"')

    const probe = (name: string) => `
      import value from "mode-package"
      window.record("${name}", process.env.NODE_ENV, value)
      window.secret = () => process.env.SECRET_TEST_VALUE
    `
    await writeFile(
      join(root, 'app.js'),
      `${probe('app')}window.record(process.env.PUBLIC_TEST_VALUE, import.meta.env.PUBLIC_TEST_VALUE)`,
    )
    await writeFile(join(root, 'router.js'), probe('router'))
    const blocks = [
      { label: 'shell', code: probe('shell') },
      ...componentScriptBlocks(new Map([['Probe', ['window.record("component", process.env.NODE_ENV)']]])),
      ...routeScriptBlocks('about', ['window.record("route", process.env.NODE_ENV)']),
    ]
    const writer = join(import.meta.dir, '../build/extract-js.ts')
    const script = `
      import { writeAppJs, writeRouterJs } from ${JSON.stringify(writer)}
      await writeAppJs('app.js', 'dist', ${JSON.stringify(blocks)})
      await writeRouterJs('router.js', 'dist')
    `
    const run = Bun.spawnSync([process.execPath, '-e', script], {
      cwd: root,
      env: { ...process.env, NODE_ENV, BUN_ENV, PUBLIC_TEST_VALUE: 'public-ok', SECRET_TEST_VALUE: 'secret-no' },
    })
    expect(run.exitCode, run.stderr.toString()).toBe(0)

    const mount = (_name: string, run: () => void) => run()
    const calls: string[][] = []
    const page = { record: (...args: string[]) => calls.push(args), snz: { _registerComponent: mount, onPage: mount } }
    for (const file of (await readdir(join(root, 'dist'))).sort()) {
      const code = await readFile(join(root, 'dist', file), 'utf8')
      expect(code).not.toContain('secret-no')
      new Function('window', 'process', code)(page, undefined)
    }
    expect(calls).toEqual([
      ['app', mode, condition],
      ['public-ok', 'public-ok'],
      ['shell', mode, condition],
      ['component', mode],
      ['route', mode],
      ['router', mode, condition],
    ])
  })
})

test('shares lazy dependencies, invalidates the whole import chain and removes stale chunks', async () => {
  const root = await makeTempDir()
  const dist = join(root, 'dist')
  const app = join(root, 'app.ts')
  const shared = join(root, 'shared.ts')
  await writeFile(app, 'export default () => import("./left"); export const right = () => import("./right")')
  await writeFile(join(root, 'left.ts'), 'export { value } from "./shared"')
  await writeFile(join(root, 'right.ts'), 'export { value } from "./shared"')
  await writeFile(shared, 'export const value = { name: "heavy-one" }')
  const build = () => writeAppJs(app, dist, [])
  const entry = await build()
  const files = await readdir(dist)
  expect(await readFile(join(dist, entry), 'utf8')).not.toContain('heavy-one')
  expect(files).toHaveLength(4)
  for (const name of files) expect(name).toMatch(/\.[a-f0-9]{8,}\.js$/)
  const first = await import(join(dist, entry))
  expect((await first.default()).value).toBe((await first.right()).value)
  expect(await build()).toBe(entry)
  await writeFile(shared, 'export const value = { name: "heavy-two" }')
  const changed = await build()
  expect(changed).not.toBe(entry)
  const second = await import(join(dist, changed))
  expect((await second.default()).value.name).toBe('heavy-two')
  await writeFile(join(dist, 'other.js'), '')
  await writeFile(app, 'export {}')
  const empty = await build()
  expect((await readdir(dist)).sort()).toEqual([empty, 'other.js'])
})

test('reports the authored lazy module when it fails to parse', async () => {
  const root = await makeTempDir()
  const app = join(root, 'app.ts')
  const lazy = join(root, 'booking.ts')
  await writeFile(app, 'export const book = () => import("./booking")')
  await writeFile(lazy, 'export const fee = 1\nexport const = 2')
  await expect(writeAppJs(app, join(root, 'dist'), [])).rejects.toMatchObject({ file: lazy, line: 2 })
})

test.each(['widget', 'lazy'])('keeps static initialization order when importing %s on demand', async (target) => {
  const root = await makeTempDir()
  const app = join(root, 'app.ts')
  const dist = join(root, 'dist')
  await writeFile(join(root, 'config.ts'), 'globalThis.CFG = "set"')
  await writeFile(join(root, 'widget.ts'), 'export const w = globalThis.CFG ?? "unset"')
  await writeFile(join(root, 'lazy.ts'), 'export { w } from "./widget"')
  await writeFile(
    app,
    `
    import "./config"
    import { w } from "./widget"
    export const value = w
    export const load = () => import("./${target}")
  `,
  )
  const filename = await writeAppJs(app, dist, [])
  const run = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `
    const app = await import("./dist/${filename}")
    console.log(app.value, (await app.load()).w)
  `,
    ],
    { cwd: root },
  )
  expect(run.exitCode, run.stderr.toString()).toBe(0)
  expect(run.stdout.toString().trim()).toBe('set set')
})

test('keeps a dynamic CSS import callable after removing temporary files', async () => {
  const root = await makeTempDir()
  const app = join(root, 'app.ts')
  const dist = join(root, 'dist')
  await writeFile(join(root, 'x.css'), 'body { color: red }')
  await writeFile(app, 'export const load = () => import("./x.css")')
  const filename = await writeAppJs(app, dist, [])
  const bundled = await import(join(dist, filename))
  expect((await bundled.load()).default).toEqual({})
})

test.each(['sibling', 'nested'])('preserves setup inside a lazy module with a %s import', async (kind) => {
  const root = await makeTempDir()
  const dist = join(root, 'dist')
  const app = join(root, 'app.ts')
  await writeFile(
    app,
    'export const a = () => import("./lazy")' + (kind === 'sibling' ? ';export const b = () => import("./other")' : ''),
  )
  await writeFile(join(root, 'other.ts'), 'export {w} from "./widget"')
  await writeFile(
    join(root, 'lazy.ts'),
    'import "./config"; import {w} from "./widget"; export const v = w' +
      (kind === 'nested' ? ';export const b = () => import("./widget")' : ''),
  )
  await writeFile(join(root, 'config.ts'), 'globalThis.CFG = "set"')
  await writeFile(join(root, 'widget.ts'), 'export const w = globalThis.CFG ?? "unset"')
  const filename = await writeAppJs(app, dist, [])
  const run = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `
    const app = await import("./dist/${filename}")
    const lazy = await app.a()
    console.log(lazy.v, (await (app.b ?? lazy.b)()).w)
  `,
    ],
    { cwd: root },
  )
  expect(run.exitCode, run.stderr.toString()).toBe(0)
  expect(run.stdout.toString().trim()).toBe('set set')
})

test('an external static import leaves independent features lazy', async () => {
  const root = await makeTempDir()
  const dist = join(root, 'dist')
  const app = join(root, 'app.ts')
  await writeFile(app, 'import "https://example.com/script.js";export const load = () => import("./lazy")')
  await writeFile(join(root, 'lazy.ts'), 'export const v="deferred"')
  const entry = await writeAppJs(app, dist, [])
  const code = await readFile(join(dist, entry), 'utf8')
  expect(code).toContain('https://example.com/script.js')
  expect(code).not.toContain('deferred')
  expect(code).toContain('import("./app-chunk.')
})

test('full builds keep lazy URLs stable until a transitive dependency changes', async () => {
  await withSite(
    {
      'src/app.ts': 'export const load = () => import("./lazy")',
      'src/lazy.ts': 'export const load = () => import("./leaf")',
      'src/leaf.ts': 'export const value = "before"',
    },
    async (site) => {
      const dir = join(site.dir, 'dist/assets/js')
      async function files() {
        await site.build()
        return (await readdir(dir)).filter((name) => name.startsWith('app')).sort()
      }
      const first = await files()
      expect(first).toHaveLength(3)
      expect(await files()).toEqual(first)
      await site.write({ 'src/leaf.ts': 'export const value = "after"' })
      const changed = await files()
      expect(changed).toHaveLength(3)
      for (const name of changed) expect(first).not.toContain(name)
      const entry = changed.find((name) => name.startsWith('app.'))
      if (!entry) throw new Error('Missing app entry')
      const app = await import(join(dir, entry))
      expect((await (await app.load()).load()).value).toBe('after')
    },
  )
})

test('a static helper can dynamically import its own entry through another module', async () => {
  const root = await makeTempDir()
  const dist = join(root, 'dist')
  const app = join(root, 'app.ts')
  await writeFile(app, 'export const value = 42; export {again} from "./middle"')
  await writeFile(join(root, 'middle.ts'), 'export {again} from "./helper"')
  await writeFile(join(root, 'helper.ts'), 'export const again = () => import("./app")')
  const entry = await writeAppJs(app, dist, [])
  const bundled = await import(join(dist, entry))
  expect((await bundled.again()).value).toBe(42)
})

test('a cycle across separate lazy chunks stays split and reuses the module', async () => {
  const root = await makeTempDir()
  const dist = join(root, 'dist')
  const app = join(root, 'app.ts')
  await writeFile(app, 'export const load = () => import("./first")')
  await writeFile(join(root, 'first.ts'), 'export const next = () => import("./second")')
  await writeFile(join(root, 'second.ts'), 'export const next = () => import("./first")')
  const entry = await writeAppJs(app, dist, [])
  expect(await readdir(dist)).toHaveLength(3)
  const bundled = await import(join(dist, entry))
  const first = await bundled.load()
  expect(await (await first.next()).next()).toBe(first)
})
