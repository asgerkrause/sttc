import { version } from '../../package.json'
import { jsonVersion, repairSafety } from '../build/errors'

export const migrationGuidance =
  'Run from a trusted directory outside the source. Bun can load preloads before STTC starts.'

const buildFlags = ['--json', '--profile', '--launch', '--allow-broken-links']
const checkFlags = [...buildFlags, '--skip-build']
const buildFiles =
  'Rebuilds dist/ and updates .snz/. Caches images in node_modules/.cache/sttc/ and stages output in dist.__next-* and dist.__prev-*.'
const inspectionFiles = buildFiles + ' Runs trusted project loaders in a fresh checked production build.'
const checkFiles = buildFiles + ' With --skip-build only reads existing output.'
const verifyFiles =
  'Runs trusted project loaders, checks launch, publishes dist/ locally, then audits discovery and feeds.'

type Command = {
  name: string
  entry?: string
  argument?: string
  options?: string[]
  files: string
  example: string
  json?: 'commands' | 'build' | 'check' | 'types' | 'audit' | 'verify' | 'migrate' | 'inspect' | 'impact'
}

// The scaffold and skill parsers own their arguments. Describe each runnable form separately.
const definitions: Command[] = [
  { name: 'commands', options: ['--json'], files: 'None', example: 'commands --json', json: 'commands' },
  { name: 'help', argument: '[command]', files: 'None', example: 'help check' },
  {
    name: 'create',
    argument: '<directory>',
    files: 'Copies the starter into an empty or new directory.',
    example: 'create my-site',
  },
  { name: 'dev', entry: 'dev.ts', files: buildFiles + ' Watches for edits and serves the site.', example: 'dev' },
  { name: 'preview', entry: 'preview.ts', files: 'Serves existing dist/ without writing.', example: 'preview' },
  {
    name: 'new route',
    argument: '<slug>',
    options: ['--force'],
    files: 'Writes src/pages/<slug>.html.',
    example: 'new route pricing',
  },
  {
    name: 'new component',
    argument: '<Name>',
    options: ['--force', '--demo'],
    files: 'Writes src/components/<Name>.html. --demo can append to src/pages/styles.html.',
    example: 'new component Hero --demo',
  },
  {
    name: 'new cms',
    options: ['--force'],
    files: 'Writes .pages.yml, content scaffolding, an image placeholder and the post template.',
    example: 'new cms',
  },
  {
    name: 'new post',
    argument: '<slug>',
    options: ['--force'],
    files: 'Writes content/posts/<slug>.md.',
    example: 'new post hello-world',
  },
  {
    name: 'new collection',
    argument: '<name>',
    options: ['--force', '--route <pattern>', '--template <name>', '--label <label>'],
    files: 'Updates content/collections.json and .pages.yml. Writes content/<name>/ and a template in src/templates/.',
    example: 'new collection projects --route work/{slug} --template project --label Projects',
  },
  {
    name: 'skills sync',
    options: ['--check'],
    files: 'Installs managed .agents/skills/ files. --check only reads.',
    example: 'skills sync --check',
  },
  {
    name: 'migrate astro',
    argument: '<source>',
    options: ['--write <new-directory>', '--json'],
    files: migrationGuidance + ' Dry run by default. --write creates a separate starter with supported pages only.',
    example: 'migrate astro ./old-site --json',
    json: 'migrate',
  },
  {
    name: 'types',
    entry: 'build/editor-types.ts',
    options: ['--json'],
    files: 'Runs project loaders and writes .snz/template-types.d.ts and .snz/html-custom-data.json.',
    example: 'types --json',
    json: 'types',
  },
  {
    name: 'inspect',
    entry: 'cli/inspect.ts',
    argument: '[/route/]',
    options: ['--json'],
    files: inspectionFiles,
    example: 'inspect / --json',
    json: 'inspect',
  },
  {
    name: 'impact',
    entry: 'cli/inspect.ts',
    argument: '<project/relative/file>',
    options: ['--json'],
    files: inspectionFiles,
    example: 'impact src/shell.html --json',
    json: 'impact',
  },
  {
    name: 'audit',
    entry: 'build/audit.ts',
    argument: '--performance|--discovery',
    options: ['--json'],
    files: inspectionFiles + ' Only --performance reads optional performance.json and its baseline.',
    example: 'audit --performance --json',
    json: 'audit',
  },
  {
    name: 'verify',
    entry: 'cli/json-worker.ts',
    argument: '--launch',
    options: ['--json'],
    files: buildFiles + ' ' + verifyFiles,
    example: 'verify --launch --json',
    json: 'verify',
  },
  {
    name: 'build',
    entry: 'build/index.ts',
    options: buildFlags,
    files: buildFiles,
    example: 'build --json --profile',
    json: 'build',
  },
  {
    name: 'check',
    entry: 'build/check.ts',
    options: [...checkFlags, '--fix', '--dry-run'],
    files:
      checkFiles +
      ' check --fix repairs one component call and rechecks. check --fix --dry-run preserves source and dist. Both run trusted loaders. ' +
      repairSafety,
    example: 'check --json --launch',
    json: 'check',
  },
  {
    name: 'doctor',
    entry: 'build/check.ts',
    options: checkFlags,
    files: checkFiles,
    example: 'doctor --json',
    json: 'check',
  },
]

const descriptions = definitions.map(({ name, argument, options = [], files, example, json, entry }) => ({
  name,
  entry,
  files: options.includes('--force') ? files + ' --force permits replacement.' : files,
  syntax: ['sttc', name, argument, ...options.map((option) => `[${option}]`)].filter(Boolean).join(' '),
  flags: [...(argument?.startsWith('--') ? argument.split('|') : []), ...options.map((option) => option.split(' ')[0])],
  example: 'sttc ' + example,
  output: { default: 'text', json: json && { version: jsonVersion, command: json } },
}))

export const commands = new Map(
  descriptions
    .filter((item) => item.name !== 'help' && (!item.name.includes(' ') || item.name === 'migrate astro'))
    .map((item) => [item.name.split(' ')[0], item]),
)

export function printCommands() {
  console.log(
    JSON.stringify({
      version: jsonVersion,
      command: 'commands',
      outcome: 'success',
      errors: [],
      warnings: [],
      packageVersion: version,
      commands: descriptions.map(({ entry: _entry, ...description }) => description),
    }),
  )
}

export const guide = `Usage: sttc <command> [options]

  sttc commands --json        List installed commands and output contracts
  sttc create <directory>     Create a site in an empty directory
  sttc dev                    Build and reload on save
  sttc preview                Serve the last build in dist/
  sttc new route pricing      Add src/pages/pricing.html
  sttc new component Hero [--demo]
  sttc new cms
  sttc new post hello-world
  sttc new collection projects [--route work/{slug}] [--template project] [--label Projects]
  sttc skills sync [--check]  Install or check project skills

  sttc migrate astro <source> [--write <new-directory>] [--json]  Dry run unless --write is given
    ${migrationGuidance}
  sttc types [--json]         Generate TypeScript declarations and HTML completions
  sttc inspect [/route/] [--json]  List route owners or inspect one route
  sttc impact <project/relative/file> [--json]  Show direct and possible consumers
    ${inspectionFiles}
  Choose exactly one audit mode:
  sttc audit --discovery [--json]  Compare published metadata, route text and feeds
  sttc audit --performance [--json]  Measure local route files and check performance.json
  sttc verify --launch [--json]
    ${verifyFiles}
  sttc build  [${buildFlags.join('] [')}]
  sttc check  [${checkFlags.join('] [')}]
  sttc check --fix [--dry-run]  Repair one component call and recheck. Preview preserves source and dist.
    Runs trusted project loaders. Cannot combine with --skip-build.
    ${repairSafety}
  sttc doctor [${checkFlags.join('] [')}]

Pass --force to new only to replace existing source files.
Check rebuilds by default. --skip-build inspects existing output, which can be stale.
For launch, run bun run typecheck and sttc verify --launch --json.
For a site walkthrough, see .agents/skills/snz-marketing/SKILL.md.`
