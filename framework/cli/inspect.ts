import { lstatSync } from 'fs'
import { buildWithDependencies } from '../build/index'
import { checkBuildPaths } from '../build/performance-audit'
import { BuildError, diagnostic, jsonResult, jsonVersion } from '../build/errors'
import { publicPath } from '../runtime/lib/paths.js'

const [, , command, ...args] = process.argv
if (command !== 'inspect' && command !== 'impact') throw new Error('Use sttc inspect or sttc impact.')
const json = args.includes('--json')
const warnings: string[] = []
const next = 'Consumers can be incomplete. Never skip checks. Run sttc check after every edit.'

function validSegments(path: string) {
  return (
    path.trim() === path &&
    !/[\\\p{Cc}]/u.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
  )
}

function query() {
  const values = args.filter((arg) => arg !== '--json')
  const [value] = values
  if (args.length !== values.length + Number(json) || values.length > 1) return null
  if (command === 'inspect') {
    if (value === undefined || value === '/') return value
    return value.startsWith('/') && !/[?#%]/.test(value) && validSegments(value.slice(1).replace(/\/$/, ''))
      ? publicPath(value)
      : null
  }
  if (
    !value ||
    value.startsWith('-') ||
    !validSegments(value) ||
    /^[a-z]:/i.test(value) ||
    (process.platform === 'win32' && value.includes(':'))
  )
    return null

  // Check each segment before the build can follow a linked input, including paths outside src/.
  let path = ''
  for (const part of value.split('/')) {
    path = path ? path + '/' + part : part
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink() || !(path === value ? stat.isFile() : stat.isDirectory())) {
      throw new BuildError('Unsafe impact path.', {
        file: path,
        hint: 'Choose a regular project file without symlinks.',
      })
    }
  }
  return value
}

async function inspect(target: string | undefined) {
  delete process.env.SNZ_DEV
  checkBuildPaths()
  const { dependencies } = await buildWithDependencies({
    logger: { log: () => {}, warn: () => warnings.push('Build warning. Run sttc build for details.') },
  })
  const { routes, lookup, uncertainImages } = dependencies
  const route = command === 'inspect' && target ? routes.find((item) => item.path === target) : undefined
  if (command === 'inspect' && target && !route)
    throw new BuildError('Unknown route ' + target, { hint: 'Run sttc inspect to list public paths.' })
  const file = command === 'impact' ? target : route?.kind === 'generated' ? undefined : route?.source
  const impact = file ? { file, ...lookup(file) } : undefined
  if (impact && impact.status !== 'known' && impact.status !== 'new-or-unknown')
    throw new BuildError('Cannot determine impact (' + impact.status + ').', {
      file,
      hint: 'Check the file path or restore the source. Run a full build after edits.',
    })
  const effects = impact?.effects ?? lookup('src/site.json').effects
  const consumers = new Set(impact?.direct.concat(impact.potential))
  const owners = command === 'impact' ? routes.filter((owner) => consumers.has(owner.path)) : route ? [route] : routes
  if (json)
    return JSON.stringify({
      version: jsonVersion,
      command,
      outcome: 'success',
      errors: [],
      warnings: warnings.map((message) => ({ code: 'WARNING', message })),
      routes: owners,
      impact,
      effects,
      uncertainImages,
      next,
    })
  const lines = owners.map((owner) => [owner.path, owner.kind, owner.source].join('  '))
  if (impact) {
    lines.push(
      impact.file + ' (' + impact.status + ')',
      'Direct: ' + (impact.direct.join(', ') || 'none observed'),
      'Possible: ' + (impact.potential.join(', ') || 'none observed'),
    )
    if (impact.shell) lines.push('Shared shell: ' + impact.shell)
    if (impact.global) lines.push('Global: all routes')
    if (impact.style) lines.push('Styles: ' + impact.style)
    if (impact.descendants.length) lines.push('Descendants: ' + impact.descendants.join(', '))
    if (impact.linkedFrom.length) lines.push('Linked from: ' + impact.linkedFrom.join(', '))
  }
  if (uncertainImages.length) lines.push('Uncertain images: ' + uncertainImages.join(', '))
  return [...lines, 'Effects: ' + effects.join(', '), ...warnings, next].join('\n')
}

try {
  const target = query()
  if (target === null) {
    const message =
      command === 'inspect'
        ? 'Expected at most one public path such as /work/.'
        : 'Expected one project-relative file such as src/shell.html.'
    const hint = 'Use forward slashes without dot segments. Run sttc ' + command + ' --help.'
    if (json) process.send?.(jsonResult(command, [{ name: 'Error', code: 'INVALID_ARGUMENT', message, hint }], []))
    else console.error(message, hint)
    process.exitCode = 1
  } else process.send?.(await inspect(target))
} catch (error) {
  const detail = diagnostic(error)
  const hint =
    (error instanceof BuildError && error.hint) ||
    'Fix the build and retry from the project root. Discard earlier results.'
  if (json) process.send?.(jsonResult(command, [{ ...detail, hint }], warnings))
  else {
    console.error(error instanceof BuildError ? error.toPretty() : detail.message)
    if (!(error instanceof BuildError && error.hint)) console.error(hint)
  }
  process.exitCode = 1
}
