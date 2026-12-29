import { migrationGuidance } from './commands'
import { migrateAstro } from '../build/astro-migration'
import { diagnostic, jsonVersion, printJsonResult } from '../build/errors'

function pathArgument(value: string | undefined) {
  return value?.trim() && !value.startsWith('-')
}

export async function runMigration(args: string[]) {
  const json = args.includes('--json')
  function fail(detail: ReturnType<typeof diagnostic> & { code?: string; hint: string }): never {
    if (json) printJsonResult('migrate', [detail], [])
    else console.error(detail.message + '\n' + detail.hint)
    process.exit(1)
  }

  const [kind, source, ...flags] = args
  function invalid(): never {
    fail({
      name: 'Error',
      message: 'Expected sttc migrate astro <source> [--write <new-directory>] [--json].',
      hint: migrationGuidance + ' Run sttc migrate --help.',
      code: 'INVALID_ARGUMENT',
    })
  }
  if (kind !== 'astro' || !pathArgument(source)) invalid()
  let target: string | undefined
  let seenJson = false
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--json' && !seenJson) seenJson = true
    else if (flags[i] === '--write' && target === undefined && pathArgument(flags[i + 1])) target = flags[++i]
    else invalid()
  }

  try {
    const files = await migrateAstro(source, { target, write: target !== undefined })
    const next = target
      ? 'Port manual files and replace starter defaults before launch. In the new directory run bun install, bun run build and bun run check --json --launch.'
      : files.some((file) => !file.reason)
        ? 'Review manual files, then repeat with --write <new-directory>.'
        : 'No supported pages. Port the listed files manually.'
    if (json)
      console.log(
        JSON.stringify({
          version: jsonVersion,
          command: 'migrate',
          outcome: 'success',
          errors: [],
          warnings: [],
          dryRun: !target,
          target,
          files,
          next,
        }),
      )
    else {
      console.log(target ? 'Created ' + JSON.stringify(target) : 'Dry run')
      for (const file of files)
        console.log(JSON.stringify(file.path), file.reason ? 'Manual: ' + file.reason : file.route)
      console.log(next)
    }
  } catch (error) {
    fail({
      ...diagnostic(error),
      hint: 'Check the source and use a new, separate destination under an existing directory without symlinks.',
    })
  }
}
