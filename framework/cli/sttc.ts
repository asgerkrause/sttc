#!/usr/bin/env bun

import { spawn } from 'bun'
import { mkdir, readdir } from 'fs/promises'
import { commands, guide, printCommands } from './commands'
import { jsonVersion, printJsonResult } from '../build/errors'
import { exists } from '../build/paths'
import { basename, join, resolve, sep } from 'path'

const frameworkRoot = join(import.meta.dir, '..')
const packageRoot = join(frameworkRoot, '..')
const args = process.argv.slice(2)
const cmd = args[0]
const rest = args.slice(1)

const command = commands.get(cmd)
const delegated = new Map([
  ['new', 'build/scaffold.ts'],
  ['skills', 'build/skills.ts'],
])

function usage(): never {
  console.error(guide)
  process.exit(1)
}

function invalid(arg?: string): never {
  const message =
    cmd === 'verify'
      ? 'Use sttc verify --launch with optional --json, each once. Run sttc verify --help.'
      : arg === undefined || (cmd === 'audit' && rest.includes('--discovery'))
        ? 'Choose exactly one of --performance or --discovery with optional --json. Run sttc audit --help.'
        : `Unexpected argument "${arg}" for sttc ${cmd}. Run sttc ${cmd} --help.`
  const json = command?.output.json
  if (rest.includes('--json') && json) {
    printJsonResult(
      json.command,
      [{ name: 'Error', code: 'INVALID_ARGUMENT', message, hint: `Run sttc ${cmd} --help.` }],
      [],
    )
  } else console.error(message)
  process.exit(1)
}

function packageName(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'sttc-site'
  )
}

async function copyTemplate(source: string, target: string, prefix = ''): Promise<void> {
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const relative = prefix ? join(prefix, entry.name) : entry.name
    const normalized = relative.split(sep).join('/')
    const top = normalized.split('/')[0]
    if (entry.name === '.DS_Store' || ['dist', 'node_modules', 'bun.lock', '.snz'].includes(top ?? '')) continue
    const from = join(source, entry.name)
    // Packed tarballs drop .gitignore, so the template ships `gitignore` and create restores the dot.
    const to = join(target, !prefix && entry.name === 'gitignore' ? '.gitignore' : entry.name)
    if (entry.isDirectory()) await copyTemplate(from, to, relative)
    else if (entry.isFile()) await Bun.write(to, Bun.file(from))
  }
}

async function createProject(targetArg: string | undefined) {
  if (!targetArg || targetArg.startsWith('-')) usage()
  const target = resolve(process.cwd(), targetArg)
  if (await exists(target)) {
    const visible = (await readdir(target)).filter((entry) => entry !== '.DS_Store')
    if (visible.length) {
      console.error(`refusing to write into non-empty directory: ${target}`)
      process.exit(2)
    }
  }

  const template = join(packageRoot, 'templates', 'default')
  if (!(await exists(template))) throw new Error('The @byak/sttc package is missing templates/default.')
  await copyTemplate(template, target)

  const rootPackage = JSON.parse(await Bun.file(join(packageRoot, 'package.json')).text())
  const targetPackagePath = join(target, 'package.json')
  const targetPackage = JSON.parse(await Bun.file(targetPackagePath).text())
  const packaged = process.env.STTC_CREATE_MODE === 'packaged' || !(await exists(join(packageRoot, '.git')))
  targetPackage.name = packageName(basename(target) || 'sttc-site')
  targetPackage.dependencies = {
    ...targetPackage.dependencies,
    '@byak/sttc': packaged ? `^${rootPackage.version}` : `file:${packageRoot}`,
  }
  await Bun.write(targetPackagePath, `${JSON.stringify(targetPackage, null, 2)}\n`)

  console.log(`Created ${targetPackage.name}`)
  console.log('')
  if (target !== process.cwd()) console.log(`  cd ${targetArg}`)
  console.log('  bun install')
  console.log('  bun run dev')
  console.log('  Site walkthrough in .agents/skills/snz-marketing/SKILL.md')
}

// A second Bun startup can load a different mode after .env sets NODE_ENV.
async function hasEnvFiles() {
  try {
    return (await readdir(process.cwd())).some((name) => /^\.env(?:\.|$)/i.test(name))
  } catch {
    return true
  }
}

function discoverySummary(value: unknown) {
  return (
    value !== null &&
    typeof value === 'object' &&
    'routes' in value &&
    typeof value.routes === 'number' &&
    Number.isSafeInteger(value.routes) &&
    value.routes >= 0 &&
    'posts' in value &&
    typeof value.posts === 'number' &&
    Number.isSafeInteger(value.posts) &&
    value.posts >= 0
  )
}

function completedReport(report: string, command: string, status: number) {
  try {
    const value: unknown = JSON.parse(report)
    return (
      value !== null &&
      typeof value === 'object' &&
      'version' in value &&
      value.version === jsonVersion &&
      'command' in value &&
      value.command === command &&
      'errors' in value &&
      Array.isArray(value.errors) &&
      'warnings' in value &&
      Array.isArray(value.warnings) &&
      'outcome' in value &&
      (command !== 'verify' ||
        value.errors.length ||
        ('published' in value &&
          value.published === true &&
          'discovery' in value &&
          discoverySummary(value.discovery))) &&
      (value.errors.length ? status === 1 && value.outcome === 'failure' : status === 0 && value.outcome === 'success')
    )
  } catch {
    return false
  }
}

if (!cmd) usage()
if (cmd === 'help' || args.includes('--help') || args.includes('-h')) {
  const topic = cmd === 'help' ? rest[0] : cmd
  if (topic && !['--help', '-h'].includes(topic) && !delegated.has(topic) && !commands.has(topic)) usage()
  console.log(guide)
  process.exit(0)
}

if (cmd === 'migrate') {
  const { runMigration } = await import('./migrate')
  await runMigration(rest)
  process.exit(0)
}

if (cmd === 'create') {
  if (rest.length > 1) invalid(rest[1])
  await createProject(rest[0])
  process.exit(0)
}

const inspection = cmd === 'inspect' || cmd === 'impact'
const verify = cmd === 'verify'
if (verify && (!rest.includes('--launch') || rest.includes('--'))) invalid()
if (command && !inspection) {
  for (const arg of rest) if (arg !== '--' && !command.flags.includes(arg)) invalid(arg)
}
const fix = cmd === 'check' && rest.includes('--fix')
if (cmd === 'check' && rest.includes('--dry-run') && !fix) invalid('--dry-run')
if (fix && rest.includes('--skip-build')) invalid('--skip-build')
if (fix || cmd === 'audit' || verify) {
  const duplicate = rest.find((flag, i) => rest.indexOf(flag) !== i)
  if (duplicate) invalid(duplicate)
  if (cmd === 'audit' && rest.includes('--performance') === rest.includes('--discovery')) invalid()
}
if (cmd === 'commands') {
  if (rest.includes('--json')) printCommands()
  else console.log(guide)
  process.exit(0)
}
const entry = command?.entry ?? delegated.get(cmd)
if (!entry) usage()
const discovery = cmd === 'audit' && rest.includes('--discovery')
if (fix || inspection || cmd === 'types' || (cmd === 'audit' && !discovery)) {
  // Trusted collection loaders may write to stdout. Only forward the command's result.
  const proc = spawn([process.execPath, join(frameworkRoot, entry), ...(inspection ? args : rest)], {
    stdout: fix || inspection || rest.includes('--json') ? 'ignore' : 'inherit',
    stderr: 'inherit',
    ipc(message: unknown) {
      if (typeof message === 'string') console.log(message)
    },
  })
  process.exit(await proc.exited)
}
if (verify || discovery || ((cmd === 'build' || cmd === 'check' || cmd === 'doctor') && rest.includes('--json'))) {
  // Keep the normal entry and Bun environment reload, but reserve stdout for one completed report.
  const reports: string[] = []
  // The worker removes this marker before loading project code. Ignore unrelated loader IPC.
  const marker = verify ? crypto.randomUUID() : undefined
  let discoveryText: string | undefined
  const proc = spawn([process.execPath, join(frameworkRoot, entry), '--sttc-json-ipc', ...rest], {
    stdin: 'inherit',
    stdout: 'ignore',
    stderr: discovery || verify ? 'ignore' : 'inherit',
    env: marker ? { ...process.env, STTC_VERIFY_MARKER: marker } : process.env,
    ipc(message: unknown) {
      if (
        !message ||
        typeof message !== 'object' ||
        !('sttcResult' in message) ||
        typeof message.sttcResult !== 'string'
      )
        return
      if (verify && (!('marker' in message) || message.marker !== marker)) return
      if (discovery || verify) {
        if (!('discoveryText' in message) || typeof message.discoveryText !== 'string') return
        discoveryText = message.discoveryText
      }
      reports.push(message.sttcResult)
    },
  })
  const status = await proc.exited
  const expected = verify ? 'verify' : discovery ? 'audit' : cmd === 'build' ? 'build' : 'check'
  const [report] = reports
  if (reports.length !== 1 || !completedReport(report, expected, status)) {
    if (discovery || verify) {
      const message = verify ? 'Launch verification worker failed.' : 'Discovery worker failed.'
      const hint = verify
        ? 'Inspect project loaders and rerun sttc verify --launch.'
        : 'Check project loaders and rerun the audit.'
      if (rest.includes('--json')) printJsonResult(expected, [{ name: 'Error', message, hint }], [])
      else console.error(message, hint)
      process.exit(1)
    }
    printJsonResult(expected, [{ name: 'Error', message: 'Expected one completed JSON report.' }], [])
    process.exit(status || 1)
  }
  console.log((discovery || verify) && !rest.includes('--json') ? discoveryText : report)
  process.exit(status)
}
if (cmd === 'build' && !(await hasEnvFiles())) {
  const { runBuildCli } = await import('../build/index')
  await runBuildCli()
} else {
  const proc = spawn(['bun', join(frameworkRoot, entry), ...rest], {
    cwd: process.cwd(),
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
    env: process.env,
  })
  process.exit(await proc.exited)
}
