import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { build } from '../build/index'

const tempDirs: string[] = []
const packageRoot = join(import.meta.dir, '..')

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeProject(options: { siteJson?: string; body?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'snz-atomic-dist-'))
  tempDirs.push(dir)

  await mkdir(join(dir, 'src', 'components'), { recursive: true })
  await mkdir(join(dir, 'src', 'pages'), { recursive: true })
  await mkdir(join(dir, 'src', 'styles'), { recursive: true })
  await mkdir(join(dir, 'dist'), { recursive: true })

  await writeFile(
    join(dir, 'src', 'site.json'),
    options.siteJson ??
      JSON.stringify({
        name: 'Atomic Dist',
        url: 'https://example.com',
        description: 'Atomic build fixture.',
        locale: 'en',
      }),
  )
  await writeFile(
    join(dir, 'src', 'shell.html'),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="/assets/css/styles.css">
  <script src="/router.js" type="module"></script>
  <script src="/assets/js/app.js" type="module"></script>
</head>
<body>
  <main></main>
</body>
</html>
`,
  )
  await writeFile(join(dir, 'src', 'styles.css'), 'body{font-family:system-ui}\n')
  await writeFile(join(dir, 'src', 'app.ts'), 'window.__atomicDist = true\n')
  await writeFile(
    join(dir, 'src', 'pages', 'index.html'),
    `<head>
  <SEO title="Home" description="Home page." path="/" />
</head>
${options.body ?? '<h1>Home body</h1>'}
`,
  )
  await writeFile(join(dir, 'src', 'pages', '404.html'), '<h1>Not found</h1>\n')
  await writeFile(join(dir, 'dist', 'keep.txt'), 'old dist')
  await writeFile(join(dir, 'dist', 'stale.txt'), 'stale output')

  return dir
}

async function distSwapTemps(dir: string) {
  return (await readdir(dir)).filter((entry) => entry.startsWith('dist.__next-') || entry.startsWith('dist.__prev-'))
}

async function runBuild(dir: string, flags: string[] = [], preload?: string) {
  const proc = Bun.spawn(
    [process.execPath, ...(preload ? ['--preload', preload] : []), join(packageRoot, 'build', 'index.ts'), ...flags],
    {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

describe('atomic dist build', () => {
  test('rebuilds when a different aggregate section changes just before the staging read', async () => {
    const dir = await makeProject()
    const source = 'src/pages/docs.html'
    await writeFile(join(dir, source), '<p>First</p>')
    const probe = join(dir, 'drift.cjs')
    await writeFile(
      probe,
      `const fs = require('fs')
const read = fs.readFileSync
const full = require('path').resolve('dist/llms-full.txt')
fs.readFileSync = (path, ...args) => {
  if (path === full) {
    fs.readFileSync = read
    const original = read(full, 'utf8')
    fs.writeFileSync(full, original.replace('Home body', 'Bad bytes'))
    fs.writeFileSync('injected', read(full, 'utf8'))
  }
  return read(path, ...args)
}`,
    )
    let snapshot = ''
    const options = {
      cwd: dir,
      env: { ...process.env, SNZ_DEV: '1' },
    }
    const initial = Bun.spawn([process.execPath, join(packageRoot, 'build/index.ts'), '--dev-snapshot'], {
      ...options,
      stdout: 'pipe',
      ipc(message: unknown) {
        if (typeof message === 'string') snapshot = message
      },
    })
    expect(await initial.exited).toBe(0)
    expect(snapshot).toBeTruthy()
    const full = join(dir, 'dist/llms-full.txt')
    const original = await readFile(full, 'utf8')
    await writeFile(join(dir, source), '<p>After</p>')
    const messages: unknown[] = []
    const edit = Bun.spawn([process.execPath, '--preload', probe, join(packageRoot, 'dev.ts'), '--stage-page'], {
      ...options,
      stdout: 'pipe',
      stdin: 'pipe',
      ipc(message: unknown) {
        messages.push(typeof message === 'string' && message.startsWith('{') ? 'snapshot' : message)
        if (message === 'ready') {
          edit.stdin.write('p')
          edit.stdin.end()
        }
      },
    })
    edit.stdin.write(JSON.stringify({ source, snapshot: JSON.parse(snapshot) }) + '\n')
    await edit.stdin.flush()
    expect(await edit.exited).toBe(0)
    expect(messages).toEqual(['ready', 'snapshot', true])
    expect(await readFile(join(dir, 'injected'), 'utf8')).toContain('Bad bytes')
    expect(await readFile(full, 'utf8')).toBe(original.replace('First', 'After'))
    expect(await new Response(edit.stdout).text()).toContain('built 3 routes')
  })

  test('keeps previous dist when build fails before swap', async () => {
    const dir = await makeProject({ siteJson: '{ nope' })

    const result = await runBuild(dir)

    expect(result.code).not.toBe(0)
    expect(await readFile(join(dir, 'dist', 'keep.txt'), 'utf8')).toBe('old dist')
    expect(await Bun.file(join(dir, 'dist', 'index.html')).exists()).toBe(false)
    expect(await distSwapTemps(dir)).toEqual([])
  })

  test('keeps unchecked pages out of the live directory even during validation', async () => {
    const dir = await makeProject({ body: '<a href="/missing/">Missing</a>' })
    await writeFile(join(dir, '.pages.yml'), 'media:\n  input: src/images\n')
    const visible: boolean[] = []
    const logger = {
      log: () => {},
      warn(message: string) {
        if (message.includes('media.output missing')) visible.push(existsSync(join(dir, 'dist', 'index.html')))
      },
    }
    await expect(build({ rootDir: dir, logger })).rejects.toThrow('dist/index.html: broken route /missing/')
    expect(visible).toEqual([false])
  })

  for (const step of ['backup', 'publish']) {
    test(`keeps previous dist when the ${step} rename fails`, async () => {
      const dir = await makeProject()
      const probe = join(dir, 'rename.cjs')
      await writeFile(
        probe,
        `const fs = require('fs/promises')
const rename = fs.rename
fs.rename = (from, to) => {
  if (${step === 'backup' ? "to.includes('dist.__prev-')" : "from.includes('dist.__next-')"}) throw Error('rename failed')
  return rename(from, to)
}`,
      )
      const result = await runBuild(dir, ['--json'], probe)
      expect(result.code).toBe(1)
      expect(result.stdout).toContain('rename failed')
      expect(await readFile(join(dir, 'dist', 'keep.txt'), 'utf8')).toBe('old dist')
      expect(await distSwapTemps(dir)).toEqual([])
    })
  }

  test('keeps previous dist on strict check failure', async () => {
    const dir = await makeProject({ body: '<h1>Home body</h1><a href="/missing/">Missing</a>' })

    const result = await runBuild(dir)

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('broken route /missing/')
    expect(await readFile(join(dir, 'dist', 'keep.txt'), 'utf8')).toBe('old dist')
    expect(await readFile(join(dir, 'dist', 'stale.txt'), 'utf8')).toBe('stale output')
    expect(await distSwapTemps(dir)).toEqual([])
  })

  test('reuses image encodes across atomic stages and prunes deleted masters', async () => {
    const dir = await makeProject()
    const imageDir = join(dir, 'src', 'images')
    const imagePath = join(imageDir, 'hero.png')
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAADwAAABaCAIAAABrM6JiAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAPKADAAQAAAABAAAAWgAAAACdrWuxAAAA4klEQVRoBe3SwQkAIRDF0NH+e97tIKcgDMRr4CNPzzf7zt135Zku/erVkk4aBPoegKOmpFVOGEsacNSUtMoJY0kDjpqSVjlhLGnAUVPSKieMJQ04akpa5YSxpAFHTUmrnDCWNOCoKWmVE8aSBhw1Ja1ywljSgKOmpFVOGEsacNSUtMoJY0kDjpqSVjlhLGnAUVPSKieMJQ04akpa5YSxpAFHTUmrnDCWNOCoKWmVE8aSBhw1Ja1ywljSgKOmpFVOGEsacNSUtMoJY0kDjpqSVjlhLGnAUVPSKieMJQ04alop/QME/wGzn3VIjwAAAABJRU5ErkJggg=='
    await mkdir(imageDir, { recursive: true })
    await writeFile(imagePath, Buffer.from(png, 'base64'))

    const first = await runBuild(dir)
    const second = await runBuild(dir)
    expect(first.code).toBe(0)
    expect(first.stdout).toContain('image hero.png')
    expect(second.code).toBe(0)
    expect(second.stdout).not.toContain('image hero.png')
    expect(await Bun.file(join(dir, 'dist', 'assets', 'images', 'hero.webp')).exists()).toBe(true)

    const originalMtime = (await stat(imagePath)).mtime
    const recompressed = await new Bun.Image(Buffer.from(png, 'base64')).png({ compressionLevel: 9 }).bytes()
    await writeFile(imagePath, recompressed)
    await utimes(imagePath, originalMtime, originalMtime)
    expect((await stat(imagePath)).mtimeMs).toBe(originalMtime.getTime())
    const sameMtimeChange = await runBuild(dir)
    expect(sameMtimeChange.code).toBe(0)
    expect(sameMtimeChange.stdout).toContain('image hero.png')

    await rm(imagePath)
    const afterDelete = await runBuild(dir)
    expect(afterDelete.code).toBe(0)
    expect(await Bun.file(join(dir, 'dist', 'assets', 'images', 'hero.webp')).exists()).toBe(false)
  })

  test('removes stale output after successful swap', async () => {
    const dir = await makeProject()

    const result = await runBuild(dir)

    expect(result.code).toBe(0)
    expect(await Bun.file(join(dir, 'dist', 'stale.txt')).exists()).toBe(false)
    expect(await readFile(join(dir, 'dist', 'index.html'), 'utf8')).toContain('<h1 id="home-body">Home body</h1>')
    expect(await Bun.file(join(dir, 'dist', '404.html')).exists()).toBe(true)
    expect(await distSwapTemps(dir)).toEqual([])
  })
})

for (const failure of ['config', 'link']) {
  test('JSON failure preserves site artifacts and writes error page: ' + failure, async () => {
    const dir = await makeProject()
    expect((await runBuild(dir, ['--json'])).code).toBe(0)
    const paths = new Bun.Glob('**/*')
    const before = new Map<string, string>()
    for await (const path of paths.scan({ cwd: join(dir, 'dist'), onlyFiles: true })) {
      before.set(path, Bun.hash(await Bun.file(join(dir, 'dist', path)).arrayBuffer()).toString())
    }
    const source = failure === 'config' ? 'src/site.json' : 'src/pages/index.html'
    const original = await readFile(join(dir, source), 'utf8')
    await writeFile(join(dir, source), failure === 'config' ? '{ nope' : '<a href="/missing/">Missing</a>')
    const result = await runBuild(dir, ['--json'])
    expect(result.code).toBe(1)
    const envelope: unknown = JSON.parse(result.stdout)
    expect(envelope).toMatchObject({ version: 1, command: 'build', outcome: 'failure' })
    for (const [path, hash] of before)
      expect(Bun.hash(await Bun.file(join(dir, 'dist', path)).arrayBuffer()).toString()).toBe(hash)
    const after = []
    for await (const path of paths.scan({ cwd: join(dir, 'dist'), onlyFiles: true })) after.push(path)
    expect(after.sort()).toEqual([...before.keys(), '__build-error.html'].sort())
    expect(await distSwapTemps(dir)).toEqual([])
    await writeFile(join(dir, source), original)
    expect((await runBuild(dir, ['--json'])).code).toBe(0)
    expect(await Bun.file(join(dir, 'dist/__build-error.html')).exists()).toBe(false)
  })
}
