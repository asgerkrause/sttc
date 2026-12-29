import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { join } from 'path'
import { createBuildContext } from './build-context'
import { checkBuildPaths } from './performance-audit'
import { BuildError, diagnostic, jsonResult, lineOf } from './errors'
import { htmlTokens, matchesMalformedCall, readAttrs, validComponentAttrs, type HtmlToken } from './tags'

// Prove the context from literal markup alone. Even a preceding sibling component
// can leave an attribute, comment or text element open without a diagnostic frame.
const LITERAL_ELEMENT = /^(?:p|h[1-6]|div|span|a|strong|em|ul|ol|li|section|article|aside|header|footer|nav)$/
const LITERAL_ATTRS = /^(?:[ \t\r\n]+[\w-]+(?:="[^"<>]*"|='[^'<>]*')?)*[ \t\r\n]*$/
const STARTER_HEAD = /^\s*<head>\s*<SEO(?:[ \t\r\n]+[\w-]+="[^"<>]*")*[ \t\r\n]*\/>\s*<\/head>/

function authoredCall(error: BuildError, source: string) {
  if (error.frames.length || /\{[#{:/]/.test(source)) return
  let end = source.match(STARTER_HEAD)?.[0].length ?? 0
  let call: HtmlToken | undefined
  const stack: string[] = []
  // One continuous stream. With no other components or inert markup, the
  // renderer and the authored document see exactly the same closing tags.
  for (const token of htmlTokens(source, end)) {
    if (token.index < end || source.slice(end, token.index).includes('<')) return
    end = token.end
    if (token.kind === 'close') {
      if (stack.pop() !== token.name || !/^[ \t\r\n]*$/.test(token.attrs)) return
      continue
    }
    if (token.kind !== 'open') return
    if (LITERAL_ELEMENT.test(token.name)) {
      if (!LITERAL_ATTRS.test(token.attrs)) return
    } else {
      if (call || stack.length || !/^[A-Z][A-Za-z0-9]*$/.test(token.name) || token.name === 'SEO') return
      const opening = source.slice(token.index, end)
      if (!matchesMalformedCall(error, opening) || lineOf(source, token.index) !== error.line) return
      if (source.indexOf(opening) !== source.lastIndexOf(opening)) return
      call = token
    }
    if (!token.selfClosing) stack.push(token.name)
  }
  if (!stack.length && !source.slice(end).includes('<')) return call
}

/** Zero-based UTF-16 offsets into the unchanged page, one-based lines and columns. */
export function planComponentQuotes(error: unknown, source: string, components?: ReadonlySet<string>) {
  if (!(error instanceof BuildError) || !error.file?.startsWith('src/pages/') || !error.file.endsWith('.html')) return
  if (/[\\\0?#%]/.test(error.file) || error.file.split('/').some((part) => !part || part === '.' || part === '..'))
    return
  const call = authoredCall(error, source)
  if (!call || (components && !components.has(call.name + '.html'))) return
  const attrs = call.selfClosing ? call.attrs.slice(0, -1) : call.attrs
  if (/[{}<>]/.test(attrs)) return
  const offsets: number[] = []
  const corrected = attrs.replace(/"[^"]*"|'[^']*'/g, (value: string, index: number) => {
    if (value.includes('"')) return value
    const start = call.index + 1 + call.name.length + index
    offsets.push(start, start + value.length - 1)
    return `"${value.slice(1, -1)}"`
  })
  if (!offsets.length || !validComponentAttrs(corrected)) return
  const names = new Set<string>()
  for (const [name] of readAttrs(corrected)) {
    if (names.has(name)) return
    names.add(name)
  }
  let line = 1
  let start = 0
  let newline = source.indexOf('\n')
  const edits = offsets.map((offset) => {
    while (newline >= 0 && newline < offset) {
      line++
      start = newline + 1
      newline = source.indexOf('\n', start)
    }
    return { offset, line, column: offset - start + 1, replacement: '"' }
  })
  return { file: error.file, edits }
}

type Plan = NonNullable<ReturnType<typeof planComponentQuotes>>
export type QuoteFix = { file: string } & Plan['edits'][number]

class UnsafeInput extends BuildError {
  constructor() {
    super('Unsafe or changed repair input.', {
      hint: 'Check file links and permissions, stop concurrent edits and retry.',
    })
  }
}

function snapshot(file: string) {
  const stat = lstatSync(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || stat.mode & 0o7000n || !(stat.mode & 0o222n)) throw new UnsafeInput()
  const bytes = readFileSync(file)
  const source = bytes.toString('utf8')
  if (!Buffer.from(source).equals(bytes)) throw new UnsafeInput()
  return { source, stat }
}

function componentFiles() {
  const names = new Set<string>()
  const dir = lstatSync('src/components', { throwIfNoEntry: false })
  if (!dir) return names
  if (!dir.isDirectory()) throw new UnsafeInput()
  for (const name of readdirSync('src/components')) {
    if (!name.endsWith('.html')) continue
    const stat = lstatSync('src/components/' + name)
    if (!stat.isFile() || stat.nlink !== 1) throw new UnsafeInput()
    names.add(name)
  }
  return names
}

// Capture before waiting for the build lock or normalizing route paths.
function inputs() {
  checkBuildPaths()
  const pages = new Map<string, ReturnType<typeof snapshot>>()
  function visit(dir: string, authored: boolean) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (/[\\\p{Cc}]/u.test(entry.name)) throw new UnsafeInput()
      const path = dir + '/' + entry.name
      if (entry.isDirectory()) visit(path, authored)
      else if (authored) {
        if (entry.name.endsWith('.html')) pages.set(path, snapshot(path))
      } else if (!entry.isFile() || lstatSync(path).nlink !== 1) throw new UnsafeInput()
    }
  }
  visit('src/pages', true)
  // A writable catalog or image sidecar must not alias authored or published files.
  visit('.snz', false)
  visit('node_modules/.cache/sttc', false)
  return { pages, components: componentFiles() }
}

function repair(error: unknown, before: ReturnType<typeof inputs>, dryRun: boolean): QuoteFix[] {
  if (!(error instanceof BuildError) || !error.file) throw error
  const file = error.file
  const page = before.pages.get(file)
  if (!page) throw error
  const { source, stat } = page
  const plan = planComponentQuotes(error, source, before.components)
  if (!plan) throw error
  const fixes = plan.edits.map((edit) => ({ file, ...edit }))
  function unchanged() {
    checkBuildPaths()
    const names = componentFiles()
    for (const name of before.components) if (!names.has(name)) throw new UnsafeInput()
    const current = snapshot(file)
    if (
      current.source !== source ||
      current.stat.dev !== stat.dev ||
      current.stat.ino !== stat.ino ||
      current.stat.ctimeNs !== stat.ctimeNs ||
      current.stat.mode !== stat.mode
    )
      throw new UnsafeInput()
  }
  unchanged()
  if (dryRun) return fixes
  const chars = source.split('')
  for (const { offset, replacement } of fixes) {
    if (chars[offset] !== "'") throw new UnsafeInput()
    chars[offset] = replacement
  }
  const temp = file + '.' + crypto.randomUUID() + '.tmp'
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, chars.join(''))
      fchmodSync(fd, Number(stat.mode & 0o777n))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    unchanged()
    renameSync(temp, file)
  } catch (cause) {
    unlinkSync(temp)
    throw cause
  }
  return fixes
}

export async function runCheckFix(json: boolean, dryRun: boolean) {
  const { buildForRepair } = await import('./index')
  const context = createBuildContext()
  const warnings: string[] = []
  const logger = { log: () => {}, warn: () => warnings.push('Build warning. Run sttc check for details.') }
  const build = () => buildForRepair({ context, logger }, inputs)
  let fixes: QuoteFix[] = []
  let preview: string | undefined
  let failure: BuildError | undefined
  let profile
  try {
    const before = inputs()
    if (dryRun) {
      preview = mkdtempSync(join(context.rootDir, '.sttc-preview-'))
      context.distDir = join(preview, 'dist')
    }
    let result
    try {
      result = await build()
    } catch (error) {
      fixes = repair(error, before, dryRun)
      if (dryRun) throw error
      warnings.length = 0
      result = await build()
    }
    if (process.argv.includes('--profile')) profile = { timings: result.timings, totalMs: result.totalMs }
  } catch (error) {
    // Parser messages and other build diagnostics can contain attribute values.
    const page = error instanceof BuildError && error.file?.startsWith('src/pages/') ? error : undefined
    failure =
      error instanceof UnsafeInput
        ? error
        : new BuildError(
            fixes.length && dryRun
              ? 'Component attributes need double quotes.'
              : fixes.length
                ? 'Check failed after repair.'
                : 'Check failed. No safe repair available.',
            {
              file: page?.file,
              line: page?.line,
              hint:
                fixes.length && dryRun
                  ? 'Run sttc check --fix to apply.'
                  : 'Run sttc check for details and correct the source manually.',
            },
          )
    process.exitCode = 1
  } finally {
    if (preview) rmSync(preview, { recursive: true, force: true })
  }
  const send = process.send ?? console.log
  if (json)
    send(
      jsonResult('check', failure ? [diagnostic(failure)] : [], warnings, profile, undefined, undefined, {
        dryRun,
        fixes,
      }),
    )
  else {
    for (const { file, line, column, replacement } of fixes)
      send(`${dryRun ? 'Proposed' : 'Applied'} ${file}:${line}:${column} replace ' with ${replacement}`)
    for (const warning of warnings) console.warn(warning)
    if (failure) console.error(failure.toPretty())
    else
      send((context.flags.launch ? 'launch check ok' : 'check ok') + (profile ? ' in ' + profile.totalMs + 'ms' : ''))
  }
}
