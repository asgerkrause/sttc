import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { version } from '../../package.json'

const cli = join(import.meta.dir, '../cli/sttc.ts')
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function diagnostics(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every((item: unknown) => record(item) && typeof item.message === 'string')
}
// Independent fixture consumer: never infer success from parseability or exit status alone.
function consume(stdout: string, code: number) {
  const value: unknown = JSON.parse(stdout)
  if (
    !stdout.endsWith('\n') ||
    !record(value) ||
    value.version !== 1 ||
    typeof value.command !== 'string' ||
    !['build', 'check', 'types', 'audit', 'inspect', 'impact'].includes(value.command) ||
    typeof value.outcome !== 'string' ||
    !['success', 'failure'].includes(value.outcome) ||
    !diagnostics(value.errors) ||
    !value.errors.every((error) => typeof error.name === 'string') ||
    !diagnostics(value.warnings) ||
    (value.outcome === 'success') !== (value.errors.length === 0) ||
    (code === 0) !== (value.outcome === 'success')
  )
    throw new Error('Invalid command result')
  return value
}
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'sttc-json-'))
  dirs.push(dir)
  for (const path of ['components', 'pages', 'styles', 'images'])
    await mkdir(join(dir, 'src', path), { recursive: true })
  await writeFile(
    join(dir, 'src/site.json'),
    JSON.stringify({
      name: 'JSON Fixture',
      url: 'https://fixture.test',
      description: 'Synthetic JSON protocol fixture.',
      locale: 'en',
    }),
  )
  await writeFile(
    join(dir, 'src/shell.html'),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><script src="/router.js" type="module"></script><script src="/assets/js/app.js" type="module"></script></head><body><main></main></body></html>',
  )
  await writeFile(join(dir, 'src/pages/index.html'), '<h1>Fixture</h1>')
  await writeFile(join(dir, 'src/pages/404.html'), '<h1>Not found</h1>')
  await writeFile(join(dir, 'src/styles.css'), 'body{margin:0}')
  await writeFile(join(dir, 'src/app.ts'), 'export {}')
  return dir
}
async function run(dir: string, command: string, flags: string[] = []) {
  const proc = Bun.spawn(['bun', cli, command, '--json', ...flags], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(stdout.trim().split('\n')).toHaveLength(1)
  return { result: consume(stdout, code), code, stdout, stderr }
}

test('packed JSON commands isolate loader writes and preserve diagnostics and loader passes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sttc-json-'))
  dirs.push(dir)
  await Bun.write(join(dir, 'package.json'), '{"private":true}')
  const pack = Bun.spawnSync(['bun', 'pm', 'pack', '--destination', dir, '--quiet'], {
    cwd: join(import.meta.dir, '../..'),
  })
  expect(pack.exitCode, pack.stderr.toString()).toBe(0)
  const add = Bun.spawnSync(['bun', 'add', join(dir, 'byak-sttc-' + version + '.tgz')], { cwd: dir })
  expect(add.exitCode, add.stderr.toString()).toBe(0)
  const bin = join(dir, 'node_modules/.bin/sttc')
  const cwd = join(dir, 'site')
  expect(Bun.spawnSync([bin, 'create', cwd], { cwd: dir }).exitCode).toBe(0)
  const write = (file: string, text: string) => Bun.write(join(cwd, file), text)
  await write(
    'content/collections.json',
    '[{"name":"cases","path":"content/cases","route":"cases/{slug}","template":"case.html","loader":true}]',
  )
  await write('content/cases/one.yaml', 'title: Case')
  await write(
    'src/templates/case.html',
    '<head><SEO title="Case record" description="Details of the selected case record." /></head><h1>{{title}}</h1>{{body}}',
  )
  await write(
    'src/site.json',
    '{"name":"Launch Site","url":"https://launch.example.org","description":"Launch-ready fixture for JSON output with trusted collection loaders.","image":"/assets/og.webp"}',
  )
  const home = 'src/pages/index.html'
  await write(home, (await Bun.file(join(cwd, home)).text()).replace('title="STTC"', 'title="Launch home"'))
  const og = join(cwd, 'src/images/og.png')
  await Bun.write(og, await new Bun.Image(og).resize(1200, 630, { fit: 'fill' }).png().bytes())
  const loader = (body: string) =>
    write(
      'src/collections/cases.ts',
      `
    import { appendFileSync, writeSync } from 'fs'
    export default () => {
      console.log('loader log')
      writeSync(1, 'direct write')
      appendFileSync('calls', 'x')
      ${body}
    }`,
    )
  async function report(command: string, code: number, calls: number, ...flags: string[]) {
    await write('calls', '')
    const proc = Bun.spawnSync([bin, command, '--json', '--profile', '--allow-broken-links', ...flags], {
      cwd,
      timeout: 10000,
      env: { PATH: process.env.PATH },
    })
    const stdout = proc.stdout.toString()
    expect(proc.exitCode, stdout + proc.stderr.toString()).toBe(code)
    const result = consume(stdout, proc.exitCode)
    expect(stdout).toMatch(/^[^\n]+\n$/)
    expect(result.command).toBe(command === 'build' ? 'build' : 'check')
    expect(await Bun.file(join(cwd, 'calls')).text()).toBe('x'.repeat(calls))
    if (code || flags.includes('--skip-build')) expect(result.profile).toBeUndefined()
    else expect(result.profile).toEqual({ timings: expect.any(Object), totalMs: expect.any(Number) })
    return result
  }
  for (const env of [false, true]) {
    if (env) {
      await write('.env', 'NODE_ENV=production\n')
      await write('.env.production', 'STTC_JSON_FIXTURE=loaded\n')
    }
    await loader(
      env ? 'if (process.env.STTC_JSON_FIXTURE !== "loaded") throw Error("missing env"); return {}' : 'return {}',
    )
    for (const command of ['build', 'check', 'doctor']) {
      await report(command, 0, 1)
      const launch = await report(command, 0, 2, '--launch')
      expect(launch.warnings).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('weak meta description') }),
      )
      if (command !== 'build') {
        await report(command, 0, 1, '--skip-build')
        await report(command, 0, 2, '--skip-build', '--launch')
      }
    }
    await loader('throw Error("loader diagnosis")')
    for (const command of ['build', 'check', 'doctor']) {
      if (command !== 'build') await report(command, 1, 1, '--skip-build')
      await report(command, 1, 1)
      const failure = await report(command, 1, 1, '--launch')
      expect(failure.errors).toMatchObject([
        { code: 'BUILD_ERROR', file: 'content/cases/one.yaml', line: 1, hint: 'Error: loader diagnosis' },
      ])
    }
  }
  await loader('return {}')
  const text = Bun.spawnSync([bin, 'build'], { cwd })
  expect(text.exitCode).toBe(0)
  expect(text.stdout.toString()).toContain('loader log')
  expect(text.stdout.toString()).toContain('direct write')
  for (const body of [
    'process.exit(0)',
    'process.send?.({sttcResult:"{}"}); process.exit(0)',
    'process.send?.({sttcResult:"{}"}); return {}',
    'process.exitCode = 1; return {}',
  ]) {
    await loader(body)
    const result = await report('check', 1, 1, '--skip-build')
    expect(result.errors).toMatchObject([{ code: 'UNEXPECTED_ERROR' }])
  }
}, 30000)

test('types isolates loader output and keeps structured warnings through a later error', async () => {
  const dir = await fixture()
  await Bun.write(
    join(dir, 'content/collections.json'),
    '[{"name":"cases","path":"content/cases","route":"work/{slug}","template":"case.html","loader":true}]',
  )
  await Bun.write(join(dir, 'content/cases/test.yaml'), 'title: Test')
  await Bun.write(
    join(dir, 'src/collections/cases.ts'),
    'import { appendFileSync } from "fs"; export default () => { console.log("loader"); appendFileSync("calls", "x"); return {} }',
  )
  const file = 'src/pages/index.html'
  const source = '{{site.names}}\n{{site.urls}}'
  await writeFile(join(dir, file), source)
  const warnings = [
    { code: 'WARNING', file, line: 1, hint: 'Did you mean "site.name"?' },
    { code: 'WARNING', file, line: 2, hint: 'Did you mean "site.url"?' },
  ]
  const success = await run(dir, 'types')
  expect(success.code).toBe(0)
  expect(success.stderr).toBe('')
  expect(await Bun.file(join(dir, 'calls')).text()).toBe('x')
  expect(success.result).toMatchObject({
    command: 'types',
    outcome: 'success',
    errors: [],
    warnings,
    outputs: ['.snz/template-types.d.ts', '.snz/html-custom-data.json'],
  })
  await writeFile(join(dir, file), source + '\n{{site.nmae}}')
  const failure = await run(dir, 'types')
  expect(failure.code).toBe(1)
  expect(failure.stderr).toBe('')
  expect(failure.result).toMatchObject({
    command: 'types',
    outcome: 'failure',
    warnings,
    errors: [{ code: 'BUILD_ERROR', file, line: 3, hint: 'Did you mean "site.name"?' }],
  })
  expect(failure.result.outputs).toBeUndefined()
  expect(await Bun.file(join(dir, 'calls')).text()).toBe('xx')
})

test('a misspelled launch option fails in the requested envelope without starting a build', async () => {
  const dir = await fixture()
  for (const command of ['build', 'check', 'doctor']) {
    const { code, result, stderr } = await run(dir, command, ['--lauch'])
    expect(code).toBe(1)
    expect(result).toMatchObject({ command: command === 'build' ? 'build' : 'check', outcome: 'failure' })
    expect(JSON.stringify(result.errors)).toContain('--lauch')
    expect(stderr).toBe('')
  }
  expect(await Bun.file(join(dir, 'dist/index.html')).exists()).toBe(false)
  expect(await Bun.file(join(dir, 'dist/__build-error.html')).exists()).toBe(false)
})

test('consumer accepts extensions and rejects malformed, unsupported, missing and truncated results', () => {
  const valid = { version: 1, command: 'build', outcome: 'success', errors: [], warnings: [] }
  expect(consume(JSON.stringify({ ...valid, future: true }) + '\n', 0).outcome).toBe('success')
  for (const value of [
    { ...valid, version: 2 },
    { ...valid, errors: 'none' },
    { ...valid, warnings: [null] },
    { ...valid, command: 1 },
    { ...valid, command: ['build'] },
    { ...valid, errors: [{ message: 'bad' }] },
  ]) {
    expect(() => consume(JSON.stringify(value) + '\n', 0)).toThrow()
  }
  for (const text of ['', '{"version":1', JSON.stringify(valid), JSON.stringify(valid) + '\n{}\n'])
    expect(() => consume(text, 0)).toThrow()
  expect(() => consume(JSON.stringify(valid) + '\n', 1)).toThrow()
})

test('build and nested/skip-build check emit one success envelope with warnings and profiles', async () => {
  const dir = await fixture()
  const build = await run(dir, 'build')
  expect(build.code).toBe(0)
  expect(build.result.command).toBe('build')
  expect(build.result.warnings).toEqual([
    expect.objectContaining({ code: 'WARNING', message: expect.stringContaining('no OG source') }),
  ])
  for (const flags of [[], ['--profile'], ['--skip-build'], ['--skip-build', '--profile']]) {
    const check = await run(dir, 'check', flags)
    expect(check.code).toBe(0)
    expect(check.result.command).toBe('check')
    if (flags.includes('--profile') && !flags.includes('--skip-build'))
      expect(check.result.profile).toEqual({ timings: expect.any(Object), totalMs: expect.any(Number) })
    else expect(check.result.profile).toBeUndefined()
  }
  await writeFile(join(dir, 'vercel.json'), '{')
  const warning = await run(dir, 'check', ['--skip-build'])
  expect(warning.code).toBe(0)
  expect(warning.result.warnings).toEqual([
    expect.objectContaining({ message: expect.stringContaining('vercel.json: invalid JSON') }),
  ])
  const doctor = await run(dir, 'doctor', ['--skip-build'])
  expect(doctor.code).toBe(0)
  expect(doctor.result.command).toBe('check')
})

test('cold image and OG conversion plus profile keep stdout parseable', async () => {
  const dir = await fixture()
  const image = Bun.file(join(import.meta.dir, '../../templates/default/src/images/og.png'))
  for (const name of ['hero', 'og']) await Bun.write(join(dir, `src/images/${name}.png`), image)
  const result = await run(dir, 'build', ['--profile'])
  expect(result.code).toBe(0)
  expect(result.result.profile).toEqual({ timings: expect.any(Object), totalMs: expect.any(Number) })
  expect(await Bun.file(join(dir, 'dist/assets/images/hero.webp')).exists()).toBe(true)
  expect(await Bun.file(join(dir, 'dist/assets/og.png')).exists()).toBe(true)
  const launch = await run(dir, 'check', ['--launch', '--allow-broken-links', '--profile'])
  expect(launch.code).toBe(1)
  expect(launch.stdout).toContain('placeholder')
})

test('malformed config and unexpected caught filesystem failures produce useful diagnostics', async () => {
  const dir = await fixture()
  await writeFile(join(dir, 'src/site.json'), '{ nope')
  for (const command of ['build', 'check', 'types']) {
    const result = await run(dir, command)
    expect(result.code).toBe(1)
    expect(result.result.errors).toEqual([
      expect.objectContaining({
        code: 'BUILD_ERROR',
        name: 'BuildError',
        file: 'src/site.json',
        message: expect.any(String),
      }),
    ])
  }
  const unexpected = await fixture()
  await writeFile(join(unexpected, '.snz'), 'not a directory')
  for (const command of ['build', 'check', 'types']) {
    const result = await run(unexpected, command)
    expect(result.code).toBe(1)
    expect(result.result.errors).toEqual([
      expect.objectContaining({ name: expect.any(String), message: expect.stringMatching(/directory|EEXIST|ENOTDIR/) }),
    ])
    expect(result.stdout).not.toContain('"file"')
  }
})

test('fresh checks locate literal links in pages, components and Markdown without guessing a source', async () => {
  const dir = await fixture()
  const checkLink = async (target: string, file: string, line: number) => {
    const { code, result } = await run(dir, 'check')
    expect(code).toBe(1)
    expect(result.errors).toMatchObject([{ file, line, message: expect.stringContaining(`broken route ${target}`) }])
    const human = Bun.spawnSync(['bun', cli, 'build'], { cwd: dir })
    expect(human.exitCode).toBe(1)
    expect(human.stderr.toString()).toContain(`${file}:${line}`)
  }
  const home = join(dir, 'src/pages/index.html')
  await writeFile(
    home,
    `<script>console.log('fixture')</script>
<head><SEO title="Home" /></head>
<!-- <a href="/page/">decoy</a> -->
<h1>Fixture</h1>
<a href="/page/?x=1#about">Page</a>`,
  )
  await checkLink('/page/', 'src/pages/index.html', 5)
  await writeFile(home, '<h1>Home</h1><Card />')
  await writeFile(
    join(dir, 'src/components/Card.html'),
    '<!--\n  @desc Useful links.\n-->\n<nav>\n<a href="/card/">Card</a>\n</nav>',
  )
  await checkLink('/card/', 'src/components/Card.html', 5)
  await writeFile(home, '<h1>Home</h1>')
  await mkdir(join(dir, 'src/templates'))
  await mkdir(join(dir, 'content/posts'), { recursive: true })
  await writeFile(join(dir, 'src/templates/post.html'), '<h1>{{title}}</h1>\n{{body}}')
  await writeFile(join(dir, 'src/templates/posts-index.html'), '<h1>Posts</h1>')
  const post = join(dir, 'content/posts/story.md')
  await writeFile(post, '---\ntitle: Story\ndescription: Report\ndate: 2026-03-01\n---\nFirst line\n\n[Story](/story/)')
  await checkLink('/story/', 'content/posts/story.md', 8)
  await writeFile(home, '<Card />')
  const multiple = await run(dir, 'check')
  expect(multiple.result.errors).toMatchObject([
    {
      frames: expect.arrayContaining([
        { file: 'src/components/Card.html', line: 5, label: '/card/' },
        { file: 'content/posts/story.md', line: 8, label: '/story/' },
      ]),
    },
  ])
  await writeFile(post, '---\ntitle: Story\ndescription: Report\ndate: 2026-03-01\n---\n## [Start](/)')
  await writeFile(home, '<h1>Home</h1>')
  expect((await run(dir, 'build')).code).toBe(0)
  expect(await Bun.file(join(dir, 'dist/insights/story/index.html')).text()).toContain(
    '<h2 id="start"><a href="/">Start</a></h2>',
  )
  await writeFile(join(dir, 'src/components/Hidden.html'), '<div><!-- {{slot}} --></div>')
  await writeFile(join(dir, 'src/components/Generated.html'), '<a href="{{path}}">Generated</a>')
  const data = '<script type="application/json" data-snz>{"path":"/hidden/"}</script>'
  for (const html of [
    `${data}<a href=/hidden/>Unquoted</a>\n<a href="{{path}}">From data</a>`,
    `${data}<Hidden><a href="/hidden/">Comment</a></Hidden>\n<a href="{{path}}">From data</a>`,
    '<Generated path="/dynamic/" />',
    '<a href="/twice/">One</a>\n<a href="/twice/">Two</a>',
    '<script type="application/json" data-snz>{"path":"/mix/"}</script><a href="/mix/">One</a><a href="{{path}}">Two</a>',
    '<script type="application/json" data-snz>{"path":"/generated/"}</script><a href="{{path}}">From data</a>',
  ]) {
    await writeFile(home, html)
    const ambiguous = await run(dir, 'build')
    expect(ambiguous.code).toBe(1)
    expect(ambiguous.stdout).toContain('broken route')
    expect(ambiguous.stdout).not.toContain('"file"')
  }
})

test('broken links fail unless allowed, including skip-build and launch combinations', async () => {
  const dir = await fixture()
  await writeFile(join(dir, 'src/pages/index.html'), '<h1>Fixture</h1><a href="/missing/">Missing</a>')
  for (const command of ['build', 'check']) {
    expect((await run(dir, command)).code).toBe(1)
    expect((await run(dir, command, ['--allow-broken-links', '--profile'])).code).toBe(0)
  }
  const failure = await run(dir, 'check', ['--skip-build'])
  expect(failure.code).toBe(1)
  expect(failure.stdout).toContain('broken route /missing/')
  expect(failure.stdout).not.toContain('"file"')
  expect((await run(dir, 'check', ['--skip-build', '--allow-broken-links'])).code).toBe(0)
  // Launch retains its additional checks even when links are allowed.
  await writeFile(
    join(dir, 'src/site.json'),
    JSON.stringify({ name: 'Your Site', url: 'https://example.com', description: 'Fixture', locale: 'en' }),
  )
  expect((await run(dir, 'check', ['--skip-build', '--allow-broken-links', '--launch'])).code).toBe(1)
})

test('skip-build catches unexpected checker errors without leaking a stack', async () => {
  const dir = await fixture()
  expect((await run(dir, 'build')).code).toBe(0)
  // A JSON null deploy config reaches the existing checker as an unexpected TypeError.
  await writeFile(join(dir, 'vercel.json'), 'null')
  const result = await run(dir, 'check', ['--skip-build', '--profile'])
  expect(result.code).toBe(1)
  expect(result.result.errors).toEqual([
    expect.objectContaining({ code: 'UNEXPECTED_ERROR', name: 'TypeError', message: expect.any(String) }),
  ])
  expect(result.stdout).not.toContain('"stack"')
})

test('build needs no second PATH lookup and releases the project lock after failure and retry', async () => {
  const dir = await fixture()
  const lock = join(dir, '.snz/build.lock')
  const build = (...flags: string[]) => {
    // Only the initial Bun executable is available. A second PATH lookup would fail.
    const proc = Bun.spawnSync([process.execPath, cli, 'build', '--json', '--', ...flags], {
      cwd: dir,
      env: { ...process.env, PATH: dir },
      timeout: 5000,
    })
    expect(proc.stderr.toString()).toBe('')
    expect(existsSync(lock)).toBe(false)
    return consume(proc.stdout.toString(), proc.exitCode)
  }
  await Bun.write(
    join(dir, 'src/images/og.png'),
    Bun.file(join(import.meta.dir, '../../templates/default/src/images/og.png')),
  )
  const launch = build('--launch')
  expect(launch.outcome).toBe('failure')
  expect(JSON.stringify(launch.errors)).toContain('placeholder')
  const retry = build('--profile')
  expect(retry.outcome).toBe('success')
  expect(retry.profile).toEqual({ timings: expect.any(Object), totalMs: expect.any(Number) })
  expect(existsSync(join(dir, 'dist/index.html'))).toBe(true)
  expect(existsSync(join(dir, 'dist/__build-error.html'))).toBe(false)
})

test('build and check inline the same public values after Bun reloads environment files', async () => {
  const dir = await fixture()
  await writeFile(join(dir, 'src/app.ts'), 'console.log("L=" + process.env.PUBLIC_L)')
  const bundle = async (command: string, ...options: string[]) => {
    const proc = Bun.spawnSync([process.execPath, ...options, cli, command, '--json'], {
      cwd: dir,
      env: { PATH: process.env.PATH },
    })
    expect(consume(proc.stdout.toString(), proc.exitCode).outcome).toBe('success')
    const js = join(dir, 'dist/assets/js')
    const app = (await readdir(js)).find((name) => name.startsWith('app.'))
    if (!app) throw new Error('Missing app bundle')
    return Bun.file(join(js, app)).text()
  }
  await writeFile(join(dir, '.env'), 'NODE_ENV=production\nPUBLIC_K=base\n')
  await writeFile(join(dir, '.env.production'), 'PUBLIC_L=prod\n')
  const production = await bundle('build')
  expect(production).toContain('"L=prod"')
  expect(production).toBe(await bundle('check'))

  await rm(join(dir, '.env'))
  await writeFile(join(dir, '.env.development'), 'PUBLIC_L=dev\n')
  const development = await bundle('build', '--no-env-file')
  expect(development).toContain('"L=dev"')
  expect(development).toBe(await bundle('check', '--no-env-file'))
})

test('audit requires one mode and reports a fresh failed build without stale measurements', async () => {
  const dir = await fixture()
  for (const flags of [[], ['--performance', '--performance'], ['--performance', '--json']]) {
    const invalid = await run(dir, 'audit', flags)
    expect(invalid.code).toBe(1)
    expect(invalid.result.errors).toMatchObject([{ code: 'INVALID_ARGUMENT' }])
  }
  expect(existsSync(join(dir, 'dist'))).toBe(false)
  expect((await run(dir, 'audit', ['--performance'])).code).toBe(0)
  await Bun.write(join(dir, 'src/pages/index.html'), '<h1>Broken</h1>\n<a href="/missing/">Link</a>')
  const failure = await run(dir, 'audit', ['--performance'])
  expect(failure.code).toBe(1)
  expect(failure.result).toMatchObject({
    command: 'audit',
    errors: [{ code: 'BUILD_ERROR', file: expect.stringContaining('index.html'), line: 2, hint: expect.any(String) }],
  })
  expect(failure.result).not.toHaveProperty('performance')
})

test('inspection rejects malformed source even with previously checked output', async () => {
  const dir = await fixture()
  expect((await run(dir, 'inspect')).code).toBe(0)
  await writeFile(join(dir, 'src/site.json'), '{')
  for (const [command, flags] of [['inspect'], ['impact', 'src/site.json']]) {
    const { result, code } = await run(dir, command, flags ? [flags] : [])
    expect(code).toBe(1)
    expect(result).toMatchObject({ command, errors: [{ code: 'BUILD_ERROR', hint: expect.any(String) }] })
    expect(result).not.toHaveProperty('routes')
    expect(result).not.toHaveProperty('impact')
  }
})
