import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'fs/promises'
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
  expect(guide.stdout).toContain('sttc types [--json]')
  expect(guide.stdout).toContain('sttc audit --performance [--json]')
  expect(run(cwd, 'bun', cli, 'commands')).toEqual(guide)
  for (const args of [
    ['commands', '--json', '--launch', '-h'],
    ['help', 'commands'],
    ['help', 'types'],
    ['audit', '--bad', '--help'],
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

test('packed binary lists only installed commands from an empty directory with no project cache', async () => {
  const install = await empty()
  const cwd = await empty()
  await Bun.write(join(install, 'package.json'), '{"private":true}')
  const pack = run(root, 'bun', 'pm', 'pack', '--destination', install, '--quiet')
  expect(pack.code, pack.stderr).toBe(0)
  const add = run(install, 'bun', 'add', join(install, `byak-sttc-${version}.tgz`))
  expect(add.code, add.stderr).toBe(0)
  const bin = join(install, 'node_modules/.bin/sttc')
  const result = run(cwd, bin, 'commands', '--json')
  expect(result.code, result.stderr).toBe(0)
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
    types: ['--json'],
    audit: ['--performance', '--json'],
    build,
    check,
    doctor: check,
  }
  const commands = Object.entries(flags).map(([name, options]) => ({
    name,
    flags: options,
    syntax: expect.stringContaining('sttc ' + name),
    files: ['build', 'check', 'doctor', 'dev'].includes(name)
      ? expect.stringContaining('node_modules/.cache/sttc/ and stages output in dist.__next-* and dist.__prev-*')
      : expect.stringMatching(/\S/),
    example: expect.stringContaining('sttc ' + name),
    output: options.some((flag) => flag === '--json')
      ? { default: 'text', json: { version: 1, command: name === 'doctor' ? 'check' : name } }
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
