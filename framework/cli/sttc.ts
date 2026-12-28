#!/usr/bin/env bun

import { spawn } from 'bun'
import { mkdir, readdir } from 'fs/promises'
import { diagnostic, printJsonResult } from '../build/errors'
import { exists } from '../build/paths'
import { basename, join, resolve, sep } from 'path'

const frameworkRoot = join(import.meta.dir, '..')
const packageRoot = join(frameworkRoot, '..')
const args = process.argv.slice(2)
const cmd = args[0]
const rest = args.slice(1)

const buildFlags = ['--json', '--profile', '--launch', '--allow-broken-links']
const checkFlags = [...buildFlags, '--skip-build']
const commands = new Map([
  ['dev', 'dev.ts'],
  ['preview', 'preview.ts'],
  ['build', 'build/index.ts'],
  ['check', 'build/check.ts'],
  ['doctor', 'build/check.ts'],
  ['new', 'build/scaffold.ts'],
  ['skills', 'build/skills.ts'],
])

const guide = `Usage: sttc <command> [options]

  sttc create <directory>     Create a site in an empty directory
  sttc dev                    Build and reload on save
  sttc preview                Serve the last build in dist/
  sttc new route pricing      Add src/pages/pricing.html
  sttc new component Hero [--demo]
  sttc new cms
  sttc new post hello-world
  sttc new collection projects [--route work/{slug}] [--template project] [--label Projects]
  sttc skills sync [--check]  Install or check project skills

  sttc build  [${buildFlags.join('] [')}]
  sttc check  [${checkFlags.join('] [')}]
  sttc doctor                 Same options as check

Pass --force to new only to replace existing source files.
Check rebuilds by default. --skip-build inspects existing output, which can be stale.
For launch, run bun run typecheck and bun run check --json --launch.
For a site walkthrough, see .agents/skills/snz-marketing/SKILL.md.`

function usage(): never {
  console.error(guide)
  process.exit(1)
}

function invalid(arg: string): never {
  const message = `Unexpected argument "${arg}" for sttc ${cmd}. Run sttc ${cmd} --help.`
  if (rest.includes('--json') && (cmd === 'build' || cmd === 'check' || cmd === 'doctor')) {
    printJsonResult(cmd === 'build' ? 'build' : 'check', [diagnostic(new Error(message))], [])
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

if (!cmd) usage()
if (cmd === 'help' || args.includes('--help') || args.includes('-h')) {
  const topic = cmd === 'help' ? rest[0] : cmd
  if (topic && !['--help', '-h', 'create'].includes(topic) && !commands.has(topic)) usage()
  console.log(guide)
  process.exit(0)
}

if (cmd === 'create') {
  if (rest.length > 1) invalid(rest[1])
  await createProject(rest[0])
  process.exit(0)
}

const entry = commands.get(cmd)
if (!entry) usage()
// Scaffolds and skills validate their own subcommands before writing.
if (cmd !== 'new' && cmd !== 'skills') {
  const flags = cmd === 'build' ? buildFlags : cmd === 'check' || cmd === 'doctor' ? checkFlags : []
  for (const arg of rest) if (arg !== '--' && !flags.includes(arg)) invalid(arg)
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
