import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, symlink } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { version } from '../../package.json'

const root = join(import.meta.dir, '../..')
const cli = join(root, 'framework/cli/sttc.ts')
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function empty() {
  const dir = await mkdtemp(join(tmpdir(), 'sttc-discovery-'))
  dirs.push(dir)
  return dir
}

function run(cwd: string, ...cmd: string[]) {
  const proc = Bun.spawnSync(cmd, {
    cwd,
    timeout: 10000,
    env:
      cmd[0] === 'bun'
        ? process.env
        : {
            PATH: process.env.PATH,
            HOME: cwd,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
            BUN_INSTALL_CACHE_DIR: join(cwd, 'cache'),
          },
  })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

function expectDocument(stdout: string) {
  expect(stdout).toMatch(/^[^\n]+\n$/)
  const value: unknown = JSON.parse(stdout)
  return expect(value)
}

test('help wins over invalid arguments, writes and JSON, even for discovery', async () => {
  const cwd = await empty()
  const guide = run(cwd, 'bun', cli, '--help')
  expect(guide.code).toBe(0)
  expect(guide.stdout).toContain('sttc commands --json')
  expect(guide.stdout).toContain('check --fix [--dry-run]')
  expect(guide.stdout).toContain('sttc types [--json]')
  expect(guide.stdout).toContain('sttc audit --performance [--json]')
  expect(guide.stdout).toContain('sttc audit --discovery [--json]')
  expect(guide.stdout).toContain('sttc verify --launch [--json]')
  expect(guide.stdout).toContain('sttc migrate astro <source> [--write <new-directory>] [--json]')
  expect(run(cwd, 'bun', cli, 'commands')).toEqual(guide)
  for (const args of [
    ['commands', '--json', '--launch', '-h'],
    ['help', 'commands'],
    ['help', 'types'],
    ['help', 'inspect'],
    ['impact', '--json', '--help'],
    ['migrate', 'astro', '.', '--write', 'site', '--json', '--help'],
    ['help', 'migrate'],
    ['audit', '--bad', '--help'],
    ['verify', '--fix', '--json', '-h'],
    ['types', '--json', '--launch', '--help'],
    ['build', '--json', '--skip-build', '--help'],
    ['new', 'cms', '--force', '--help'],
  ])
    expect(run(cwd, 'bun', cli, ...args)).toEqual(guide)
  expect(await readdir(cwd)).toEqual([])
})

test('unsupported commands and flag combinations fail before writes', async () => {
  const cwd = await empty()
  for (const args of [
    ['command', '--json'],
    ['new route', '--json'],
    ['help', 'help'],
    ['constructor', '--help'],
    ['help', 'unknown'],
    ['create', 'site', '--json'],
    ['types', 'extra'],
    ['dev', '--json'],
    ['preview', '--json'],
    ['new', 'route', 'about', '--demo'],
    ['new', 'collection', 'projects', '--route'],
    ['skills', 'sync', '--json'],
  ]) {
    const result = run(cwd, 'bun', cli, ...args)
    expect(result.code, args.join(' ')).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).not.toBe('')
  }
  for (const [command, flag] of [
    ['types', '--profile'],
    ['audit', '--skip-build'],
    ['audit', '--performances'],
    ['types', 'extra'],
    ['commands', '--profile'],
    ['commands', 'check'],
    ['build', '--skip-build'],
    ['doctor', '--check'],
    ['check', '--force'],
  ]) {
    const result = run(cwd, 'bun', cli, command, flag, '--json')
    expect(result.code).toBe(1)
    expect(result.stderr).toBe('')
    expectDocument(result.stdout).toMatchObject({
      version: 1,
      command: command === 'doctor' ? 'check' : command,
      outcome: 'failure',
      errors: [
        { code: 'INVALID_ARGUMENT', message: expect.stringContaining(flag), hint: expect.stringContaining('--help') },
      ],
      warnings: [],
    })
  }
  expect(await readdir(cwd)).toEqual([])
})

async function packed() {
  const install = await empty()
  await Bun.write(join(install, 'package.json'), '{"private":true}')
  const pack = run(root, 'bun', 'pm', 'pack', '--destination', install, '--quiet')
  expect(pack.code, pack.stderr).toBe(0)
  const add = run(install, 'bun', 'add', join(install, `byak-sttc-${version}.tgz`))
  expect(add.code, add.stderr).toBe(0)
  return join(install, 'node_modules/.bin/sttc')
}

test('packed migration inventories Field Notes, then builds only the supported pages and starter 404', async () => {
  const bin = await packed()
  const cwd = await empty()
  const source = join(root, 'framework/benchmarks/astro-migration/fixture')
  const args = ['migrate', 'astro', source]
  const plan = run(cwd, bin, ...args, '--json')
  expect(plan.code, plan.stderr).toBe(0)
  const files = [
    { path: 'src/pages/archive.astro', route: '/archive/', reason: expect.stringContaining('frontmatter') },
    { path: 'src/pages/index.astro', route: '/' },
    { path: 'src/pages/links.astro', route: '/links/', reason: expect.stringContaining('links') },
    { path: 'src/pages/work/tides.astro', route: '/work/tides/' },
    { path: 'src/pages/wrapped.astro', route: '/wrapped/', reason: expect.stringContaining('multiline') },
  ]
  expectDocument(plan.stdout).toEqual({
    version: 1,
    command: 'migrate',
    outcome: 'success',
    errors: [],
    warnings: [],
    dryRun: true,
    files,
    next: expect.stringContaining('--write'),
  })
  const human = run(cwd, bin, ...args)
  expect(human.stdout).toContain('frontmatter')
  expect(human.stdout).toContain('--write')
  expect(await readdir(cwd)).toEqual([])
  const write = run(cwd, bin, ...args, '--write', 'new site', '--json')
  expect(write.code, write.stderr + write.stdout).toBe(0)
  expectDocument(write.stdout).toMatchObject({
    dryRun: false,
    target: 'new site',
    files,
    next: expect.stringContaining('--launch'),
  })
  const site = join(cwd, 'new site')
  const build = run(site, bin, 'build', '--json')
  expect(build.code, build.stdout + build.stderr).toBe(0)
  const dist = join(site, 'dist')
  expect((await readdir(dist, { recursive: true })).filter((f) => f.endsWith('.html')).sort()).toEqual([
    '404.html',
    '404/index.html',
    'index.html',
    'work/tides/index.html',
  ])
  for (const [file, text] of [
    ['index.html', 'Field Notes Small editions from the coast. Tide charts'],
    ['work/tides/index.html', 'Tides Winter series Six prints on cotton paper. All editions'],
  ]) {
    const html = await Bun.file(join(dist, file)).text()
    const main = /<main[^>]*>([\s\S]*?)<\/main>/.exec(html)?.[1]
    expect(
      main
        ?.replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe(text)
  }
  const launch = run(site, bin, 'check', '--launch', '--json')
  expect(launch.code).toBe(1)
  expect(launch.stdout).toContain('placeholder')
})

test('packed binary lists only installed commands from an empty directory with no project cache', async () => {
  const bin = await packed()
  const cwd = await empty()
  const guidance = 'Run from a trusted directory outside the source'
  expect(run(cwd, bin, 'help', 'migrate').stdout).toContain(guidance)
  for (const command of ['inspect', 'impact']) {
    const help = run(cwd, bin, command, '--help')
    expect(help.stdout).toContain('sttc ' + command)
    expect(help.stdout).toContain('Runs trusted project loaders')
  }
  const invalid = run(cwd, bin, 'migrate', 'astro')
  expect(invalid.code).toBe(1)
  expect(invalid.stderr).toContain(guidance)
  expectDocument(run(cwd, bin, 'migrate', 'astro', '--json').stdout).toMatchObject({
    errors: [{ code: 'INVALID_ARGUMENT', hint: expect.stringContaining(guidance) }],
  })
  const result = run(cwd, bin, 'commands', '--json')
  expect(result.code, result.stderr).toBe(0)
  const recovery = 'unexpected links before any build or check'
  expect(result.stdout).toContain(recovery)
  expect(run(cwd, bin, 'help', 'check').stdout).toContain(recovery)
  expect(result.stderr).toBe('')
  expect(run(cwd, bin, 'commands', '--json')).toEqual(result)
  expect(await readdir(cwd)).toEqual([])
  const build = ['--json', '--profile', '--launch', '--allow-broken-links']
  const check = [...build, '--skip-build']
  const flags = {
    commands: ['--json'],
    help: [],
    create: [],
    dev: [],
    preview: [],
    'new route': ['--force'],
    'new component': ['--force', '--demo'],
    'new cms': ['--force'],
    'new post': ['--force'],
    'new collection': ['--force', '--route', '--template', '--label'],
    'skills sync': ['--check'],
    'migrate astro': ['--write', '--json'],
    types: ['--json'],
    inspect: ['--json'],
    impact: ['--json'],
    audit: ['--performance', '--discovery', '--json'],
    verify: ['--launch', '--json'],
    build,
    check: [...check, '--fix', '--dry-run'],
    doctor: check,
  }
  const commands = Object.entries(flags).map(([name, options]) => ({
    name,
    flags: options,
    syntax:
      name === 'audit' ? 'sttc audit --performance|--discovery [--json]' : expect.stringContaining('sttc ' + name),
    files: ['build', 'check', 'doctor', 'dev'].includes(name)
      ? expect.stringContaining('node_modules/.cache/sttc/ and stages output in dist.__next-* and dist.__prev-*')
      : name === 'migrate astro'
        ? expect.stringContaining(guidance)
        : expect.stringMatching(/\S/),
    example: expect.stringContaining('sttc ' + name),
    output: options.some((flag) => flag === '--json')
      ? { default: 'text', json: { version: 1, command: name === 'doctor' ? 'check' : name.split(' ')[0] } }
      : { default: 'text' },
  }))
  expectDocument(result.stdout).toEqual({
    version: 1,
    command: 'commands',
    outcome: 'success',
    errors: [],
    warnings: [],
    packageVersion: version,
    commands,
  })
  const site = join(cwd, 'project')
  expect(run(cwd, bin, 'create', site).code).toBe(0)
  const audit = run(site, bin, 'audit', '--performance', '--json')
  expect(audit.code, audit.stderr + audit.stdout).toBe(0)
  expect(audit.stdout).toContain('/assets/js/vendor/lenis.min.js')
  expect(audit.stdout).toContain('/assets/css/lenis.css')
  expectDocument(audit.stdout).toMatchObject({
    command: 'audit',
    outcome: 'success',
    performance: { routes: expect.arrayContaining([expect.objectContaining({ path: '/' })]) },
  })
})

test('migration rejects ambiguous writes and linked roots before creating anything', async () => {
  const cwd = await empty()
  await Bun.write(
    join(cwd, 'old/src/pages/index.astro'),
    '<html><head><title>A</title></head><body><main><p>A</p></main></body></html>',
  )
  await Bun.write(join(cwd, 'old/bunfig.toml'), 'preload = ["./trap.ts"]')
  await Bun.write(join(cwd, 'old/trap.ts'), 'throw Error("source executed")')
  await symlink('old', join(cwd, 'alias'))
  await symlink('new', join(cwd, 'dangling'))
  for (const args of [
    [],
    ['astro'],
    ['other', 'old', '--write', 'new'],
    ['astro', 'old', 'new'],
    ['astro', 'old', '--write'],
    ['astro', 'old', '--write', ''],
    ['astro', 'old', '--write', '  '],
    ['astro', 'old', '--write', '--json', 'new'],
    ['astro', 'old', '--write', '--force'],
    ['astro', 'old', '--write', 'new', '--write', 'other'],
    ['astro', 'old', '--write', 'new', '--dry-run'],
    ['astro', 'old', '--', '--write', 'new'],
    ['astro', 'old', '--write', 'new', '--json', '--json'],
    ['astro', 'old', '--write', 'new', 'extra'],
    ['astro', '--write', 'new'],
  ]) {
    const result = run(cwd, 'bun', cli, 'migrate', ...args, ...(args.includes('--json') ? [] : ['--json']))
    expect(result.code, args.join(' ')).toBe(1)
    expect(result.stderr).toBe('')
    expectDocument(result.stdout).toMatchObject({
      version: 1,
      command: 'migrate',
      outcome: 'failure',
      errors: [{ code: 'INVALID_ARGUMENT', hint: expect.stringContaining('--help') }],
    })
  }
  for (const [source, target] of [
    ['alias', 'new'],
    ['alias/src', 'new'],
    ['alias/../old', 'new'],
    ['old', 'old/new'],
    ['old', 'alias/new'],
    ['old', 'dangling'],
    ['old', 'old'],
    ['old', 'old/../new'],
    ['missing', 'new'],
  ]) {
    const result = run(cwd, 'bun', cli, 'migrate', 'astro', source, '--write', target, '--json')
    expect(result.code, source + ' ' + target).toBe(1)
    expectDocument(result.stdout).toMatchObject({
      command: 'migrate',
      outcome: 'failure',
      errors: [{ hint: expect.any(String) }],
    })
  }
  expect((await readdir(cwd)).sort()).toEqual(['alias', 'dangling', 'old'])
  expect((await readdir(join(cwd, 'old'))).sort()).toEqual(['bunfig.toml', 'src', 'trap.ts'])
  const write = run(cwd, 'bun', cli, 'migrate', 'astro', 'old', '--write', 'new')
  expect(write.code, write.stderr).toBe(0)
  expect(write.stdout).toContain('--launch')
})
