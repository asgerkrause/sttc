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
