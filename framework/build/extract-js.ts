import { mkdir, readdir, readFile, rm, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { writeAppBundles } from './chunks'
import { buildErrorAt, BuildError } from './errors'
import { assetHash } from './hash'
import { htmlTokens, rawElements, readAttr, type HtmlToken } from './tags'

// The JavaScript MIME types of the HTML standard. Any other type marks data, such as speculation rules.
const JAVASCRIPT_TYPE_RE =
  /^(?:|module|(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i

export const HEAD_WRAPPER_RE = /^<head[^>]*>([\s\S]*?)<\/head>\s*/i

export type ScriptBlock = { label: string; slug?: string; code: string; file?: string }
export type ExtractedScripts = { html: string; scripts: string[] }
export type RouteTopScripts = { body: string; scripts: string[] }
export type ShellHeadScripts = { html: string; blocks: ScriptBlock[] }

/**
 * Removes each script or style element that `take` accepts, with all but one of the blank lines around it.
 * Commented-out elements and all other text stay as written.
 */
export function cutRawElements(html: string, take: (element: HtmlToken) => boolean) {
  const kept: string[] = []
  let cursor = 0
  // Elements shown in a <textarea> are taken too, as they always were.
  for (const token of rawElements(html, true)) {
    if (!take(token)) continue
    kept.push(html.slice(cursor, token.index))
    cursor = token.end
  }
  return kept
    .reduceRight((after, before) => {
      const above = before.replace(/\n+$/, '')
      const below = after.replace(/^\n+/, '')
      const newlines = before.length - above.length + after.length - below.length
      return above + '\n'.repeat(Math.min(newlines, 2)) + below
    }, html.slice(cursor))
    .trim()
}

function isScript(token: HtmlToken) {
  return token.kind === 'raw' && token.name.toLowerCase() === 'script'
}

function isJavaScript(token: HtmlToken) {
  return isScript(token) && JAVASCRIPT_TYPE_RE.test((readAttr(token.attrs, 'type') ?? '').trim())
}

/** A script with a source stays in the page, also one that a loader reads from `data-src=` or `:src=`. */
function isInlineJavaScript(token: HtmlToken) {
  return isJavaScript(token) && readAttr(token.attrs, 'src') === undefined && !/\bsrc=/i.test(token.attrs)
}

export function extractInlineScripts(html: string): ExtractedScripts {
  const scripts: string[] = []
  const cleaned = cutRawElements(html, (token) => {
    if (!isInlineJavaScript(token)) return false
    const code = token.body.trim()
    if (code) scripts.push(code)
    return true
  })
  return { html: cleaned, scripts }
}

/** Route: inline <script> only before SEO/body markup. Data scripts between them stay, as the start of the body. */
export function extractRouteTopScripts(body: string, filename: string): RouteTopScripts {
  let rest = body.trim()
  let data = ''
  const scripts: string[] = []

  while (true) {
    const [first] = htmlTokens(rest)
    if (first?.index !== 0 || !isScript(first)) break
    const after = rest.slice(first.end).trimStart()
    if (!isJavaScript(first)) data += rest.slice(0, rest.length - after.length)
    else if (isInlineJavaScript(first)) {
      const code = first.body.trim()
      if (code) scripts.push(code)
    } else break
    rest = after
  }

  rejectScriptInRouteBody(rest, filename)
  // The composer reads the <head> wrapper only at the very start.
  const head = rest.match(HEAD_WRAPPER_RE)?.[0] ?? ''
  return { body: head + data + rest.slice(head.length), scripts }
}

function rejectScriptInRouteBody(html: string, file: string) {
  for (const token of rawElements(html)) {
    if (!isJavaScript(token)) continue
    throw buildErrorAt(`<script> only allowed at top of route file`, html, token.index, {
      file,
      hint: 'Move route logic into src/app.ts and use snz.onPage(...) or the snz:page event.',
    })
  }
}

export function extractShellHeadScripts(raw: string): ShellHeadScripts {
  const headMatch = raw.match(/<head[^>]*>([\s\S]*?)<\/head>/i)
  if (!headMatch) return { html: raw, blocks: [] }

  const headInner = headMatch[1]
  const { html: cleanedHead, scripts } = extractInlineScripts(headInner)
  const html = raw.replace(headMatch[0], () => `<head>\n${cleanedHead}\n</head>`)
  const blocks = scripts.map((code) => ({ label: 'shell', code, file: 'src/shell.html' }))
  return { html, blocks }
}

export function routeScriptBlocks(slug: string, scripts: string[], file = `src/pages/${slug}.html`): ScriptBlock[] {
  return scripts.map((code) => ({ label: `route:${slug}`, slug, code, file }))
}

/**
 * Build per-component mount registrations.
 * Each component's <script> body is wrapped in `(el) => { ... }` and registered with snz._registerComponent.
 * Author writes against `el` (the instance root). Returning a function from the script is treated as cleanup.
 */
export function componentScriptBlocks(byComponent: Map<string, string[]>): ScriptBlock[] {
  const out: ScriptBlock[] = []
  for (const [name, blocks] of byComponent) {
    const body = blocks.map((b, i) => `// block ${i + 1}\n${b}`).join('\n\n')
    const wrapped = `window.snz?._registerComponent('${name}', (el) => {\n${body}\n});`
    out.push({ label: `component:${name}`, code: wrapped, file: `src/components/${name}.html` })
  }
  return out
}

function generatedScriptCode(blocks: ScriptBlock[]) {
  let out = ''
  for (const block of blocks) {
    if (block.slug) {
      out += `\n// build: ${block.label}\nwindow.snz?.onPage('${block.slug}', () => {\n`
      out += `${block.code}\n});\n`
    } else {
      out += `\n// build: ${block.label}\n${block.code}\n`
    }
  }
  return out
}

function publicEnvDefines() {
  const define: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('PUBLIC_')) continue
    define[`process.env.${key}`] = JSON.stringify(value ?? '')
    define[`import.meta.env.${key}`] = JSON.stringify(value ?? '')
  }
  return define
}

async function buildBrowserJs(
  entrypoint: string,
  outdir: string,
  options: Pick<Bun.BuildConfig, 'define' | 'splitting'> & { naming?: string } = {},
) {
  // Bun 1.5 defaults to production. Keep 1.4's mode and development export condition for every browser bundle.
  const mode = (process.env.BUN_ENV ?? process.env.NODE_ENV) || 'development'
  const config: Bun.BuildConfig = {
    entrypoints: [entrypoint],
    outdir,
    target: 'browser',
    format: 'esm',
    minify: true,
    splitting: options.splitting,
    metafile: options.splitting,
    // A preload table from the first pass would point at temporary chunk names.
    modulePreload: false,
    sourcemap: 'none',
    naming: options.splitting ? { entry: options.naming, chunk: 'app-chunk.[hash].[ext]' } : undefined,
    define: { ...options.define, 'process.env.NODE_ENV': JSON.stringify(mode) },
    conditions: mode === 'production' ? [] : ['development'],
    throw: false,
  }
  const result = await Bun.build(config)
  if (!result.success || !options.splitting) return result

  if (result.metafile && needsUnsplitBundle(result.metafile)) {
    return Bun.build({ ...config, splitting: false, metafile: false })
  }
  return result
}

function needsUnsplitBundle({ inputs, outputs }: Bun.BuildMetafile) {
  for (const [path, output] of Object.entries(outputs)) {
    // Bun 1.4 turns import('./x.css') into a URL for a temporary stylesheet.
    if (path.startsWith('./app-chunk.') && path.endsWith('.css')) return true
    const sources = Object.keys(output.inputs)
    const shared = output.imports.filter(
      (item) => item.kind === 'import-statement' && Object.hasOwn(outputs, item.path),
    )
    // Static chunk imports run first and in a fixed order for every importer.
    if (shared.length > 1) return true
    if (shared.length && (sources.length > 1 || Object.keys(outputs[shared[0].path].inputs).length > 1)) return true
    for (const source of sources) {
      for (const item of inputs[source]?.imports ?? []) {
        // Bun lists external imports only on inputs, and can hoist shared code ahead of them.
        if (shared.length && item.kind === 'import-statement' && item.external) return true
        // A dynamic edge back into this output can become an undefined require_* call.
        if (item.kind === 'dynamic-import' && Object.hasOwn(output.inputs, item.entryPoint ?? item.path)) return true
      }
    }
  }
  return false
}

/**
 * Bundles the author app entry with Bun.build, adds extracted shell/component/route scripts,
 * writes dist/assets/js/app.{hash}.js, and returns the hashed filename.
 */
export async function writeAppJs(srcAppPath: string, distAppDir: string, blocks: ScriptBlock[]): Promise<string> {
  await mkdir(distAppDir, { recursive: true })
  const tempDir = join(distAppDir, '.app-build')
  // The app gets a folder of its own, away from the scripts that still resolve imports through the project.
  const appDir = join(tempDir, 'app')
  await rm(tempDir, { recursive: true, force: true })
  await mkdir(appDir, { recursive: true })

  let appImport = ''
  if (await Bun.file(srcAppPath).exists()) {
    const result = await buildBrowserJs(srcAppPath, appDir, { define: publicEnvDefines(), splitting: true })
    if (!result.success) {
      const message =
        result.logs
          .map((log) => log.message)
          .filter(Boolean)
          .join('\n') || `Could not bundle ${srcAppPath}`
      const position = result.logs.find((log) => log.level === 'error')?.position
      throw new BuildError(message, {
        file: position?.file || srcAppPath,
        line: position?.line,
        hint: 'Check imports from src/app.js or src/app.ts. Only PUBLIC_* env vars are inlined.',
      })
    }
    // The app stays a module of its own: its minified names and the scripts below cannot capture each other.
    const output = result.outputs.find((file) => file.kind === 'entry-point' && file.path.endsWith('.js'))
    if (output) {
      const path = `'./app/${basename(output.path)}'`
      const { exports } = new Bun.Transpiler().scan(await output.text())
      // `*` keeps every name, also a quoted one, but leaves out the default.
      appImport = `${exports.length ? 'export * from' : 'import'} ${path}\n`
      if (exports.includes('default')) appImport += `export { default } from ${path}\n`
    }
  }

  // Shields the app from a project package.json with "sideEffects": false, which would drop the import.
  await writeFile(join(appDir, 'package.json'), '{}')
  const outputs = await minifyBrowserJs(
    appImport + generatedScriptCode(blocks),
    join(tempDir, 'app.combined.js'),
    blocks,
    srcAppPath,
  )

  const filename = await writeAppBundles(outputs, distAppDir)
  await rm(tempDir, { recursive: true, force: true })
  return filename
}

export async function writeRouterJs(srcRouterPath: string, distJsDir: string): Promise<string> {
  await mkdir(distJsDir, { recursive: true })
  const tempDir = join(distJsDir, '.router-build')
  await rm(tempDir, { recursive: true, force: true })
  await mkdir(tempDir, { recursive: true })

  const result = await buildBrowserJs(srcRouterPath, tempDir)
  if (!result.success) {
    const message =
      result.logs
        .map((log) => log.message)
        .filter(Boolean)
        .join('\n') || `Could not bundle ${srcRouterPath}`
    throw new BuildError(message, {
      file: srcRouterPath,
      hint: 'Check framework/runtime/router.js and its lib/paths.js import.',
    })
  }
  const output = result.outputs.find((file) => file.path.endsWith('.js'))
  const code = output ? await output.text() : await readFile(srcRouterPath, 'utf8')
  const hash = assetHash(code)
  const filename = `router.${hash}.js`
  await writeFile(join(distJsDir, filename), code)
  for (const entry of await readdir(distJsDir).catch(() => [])) {
    if (/^router(\.[a-f0-9]+)?\.js$/i.test(entry) && entry !== filename) {
      await rm(join(distJsDir, entry), { force: true })
    }
  }
  await rm(tempDir, { recursive: true, force: true })
  return filename
}

async function minifyBrowserJs(code: string, tempFile: string, blocks: ScriptBlock[], appFile: string) {
  await writeFile(tempFile, code)
  const result = await buildBrowserJs(tempFile, dirname(tempFile), {
    splitting: true,
    naming: 'app.min.[ext]',
  })
  if (!result.success) {
    // Blame the authored block, never the temp file: the nearest `// build:` marker above the
    // failing line names it. A failure in any other file belongs to the app entry.
    const failure = result.logs.find((log) => log.level === 'error') ?? result.logs[0]
    const line = failure?.position?.file.endsWith(basename(tempFile)) ? failure.position.line : 0
    const marker = code
      .split('\n', line)
      .reverse()
      .find((text) => text.startsWith('// build: '))
    const block = marker ? blocks.find((candidate) => candidate.label === marker.slice('// build: '.length)) : undefined
    const where = failure?.position?.lineText ? `\n  ${failure.position.lineText.trim()}` : ''
    throw new BuildError(`${failure?.message ?? 'Could not bundle scripts'} in ${block?.label ?? 'app'}${where}`, {
      file: block?.file ?? appFile,
      hint: block ? `Fix the <script> in ${block.file ?? block.label}.` : 'Check the bundled output of src/app.ts.',
    })
  }
  return result.outputs
}
