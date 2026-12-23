import { mkdir, readdir, readFile, rm, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { buildErrorAt, BuildError } from './errors'
import { assetHash } from './hash'

export const INLINE_SCRIPT_RE =
  /<script(?![^>]*\bsrc=)(?![^>]*type=["']application\/ld\+json["'])[^>]*>([\s\S]*?)<\/script>/gi

export type ScriptBlock = { label: string; slug?: string; code: string; file?: string }
export type ExtractedScripts = { html: string; scripts: string[] }
export type RouteTopScripts = { body: string; scripts: string[] }
export type ShellHeadScripts = { html: string; blocks: ScriptBlock[] }

function indent(code: string, spaces = 2) {
  const pad = ' '.repeat(spaces)
  return code
    .split('\n')
    .map((line) => (line.trim() ? `${pad}${line}` : line))
    .join('\n')
}

export function extractInlineScripts(html: string): ExtractedScripts {
  const scripts: string[] = []
  const cleaned = html.replace(INLINE_SCRIPT_RE, (_, body: string) => {
    const trimmed = body.trim()
    if (trimmed) scripts.push(trimmed)
    return ''
  })
  return { html: cleaned.replace(/\n{3,}/g, '\n\n').trim(), scripts }
}

const ROUTE_SCRIPT_RE =
  /^<script(?![^>]*\bsrc=)(?![^>]*type=["']application\/ld\+json["'])[^>]*>([\s\S]*?)<\/script>\s*/i

/** Route: inline <script> only before SEO/body markup. */
export function extractRouteTopScripts(body: string, filename: string): RouteTopScripts {
  let rest = body.trim()
  const scripts: string[] = []

  while (true) {
    rest = rest.trimStart()
    const script = rest.match(ROUTE_SCRIPT_RE)
    if (!script) break
    const code = script[1]?.trim()
    if (code) scripts.push(code)
    rest = rest.slice(script[0].length)
  }

  rejectScriptInRouteBody(rest, filename)
  return { body: rest, scripts }
}

function rejectScriptInRouteBody(html: string, file: string) {
  const match = html.match(/<script\b/i)
  if (match?.index !== undefined) {
    throw buildErrorAt(`<script> only allowed at top of route file`, html, match.index, {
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
    const wrapped = `window.snz?._registerComponent('${name}', (el) => {\n${indent(body)}\n});`
    out.push({ label: `component:${name}`, code: wrapped, file: `src/components/${name}.html` })
  }
  return out
}

function generatedScriptCode(blocks: ScriptBlock[]) {
  let out = ''
  for (const block of blocks) {
    if (block.slug) {
      out += `\n// build: ${block.label}\nwindow.snz?.onPage('${block.slug}', () => {\n`
      out += `${indent(block.code)}\n});\n`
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

async function removeOldAppBundles(distAppDir: string, keep: string) {
  for (const entry of await readdir(distAppDir).catch(() => [])) {
    if (/^app(\.[a-f0-9]+)?\.js$/i.test(entry) && entry !== keep) {
      await rm(join(distAppDir, entry), { force: true })
    }
  }
}

/**
 * Bundles the author app entry with Bun.build, appends extracted shell/component/route scripts,
 * writes dist/assets/js/app.{hash}.js, and returns the hashed filename.
 */
export async function writeAppJs(srcAppPath: string, distAppDir: string, blocks: ScriptBlock[]): Promise<string> {
  await mkdir(distAppDir, { recursive: true })
  const tempDir = join(distAppDir, '.app-build')
  await rm(tempDir, { recursive: true, force: true })
  await mkdir(tempDir, { recursive: true })

  let appCode = ''
  if (await Bun.file(srcAppPath).exists()) {
    const result = await Bun.build({
      entrypoints: [srcAppPath],
      outdir: tempDir,
      target: 'browser',
      format: 'esm',
      minify: true,
      splitting: false,
      sourcemap: 'none',
      define: publicEnvDefines(),
      throw: false,
    })
    if (!result.success) {
      const message =
        result.logs
          .map((log) => log.message)
          .filter(Boolean)
          .join('\n') || `Could not bundle ${srcAppPath}`
      throw new BuildError(message, {
        file: srcAppPath,
        hint: 'Check imports from src/app.js or src/app.ts. Only PUBLIC_* env vars are inlined.',
      })
    }
    const output = result.outputs.find((file) => file.path.endsWith('.js'))
    appCode = output ? await output.text() : ''
  } else {
    appCode = await readFile(srcAppPath, 'utf8').catch(() => '')
  }

  let out = appCode.endsWith('\n') ? appCode : `${appCode}\n`
  out += generatedScriptCode(blocks)
  out = await minifyBrowserJs(out, join(tempDir, 'app.combined.js'), blocks, srcAppPath)

  const hash = assetHash(out)
  const filename = `app.${hash}.js`
  await writeFile(join(distAppDir, filename), out)
  await removeOldAppBundles(distAppDir, filename)
  await rm(tempDir, { recursive: true, force: true })
  return filename
}

export async function writeRouterJs(srcRouterPath: string, distJsDir: string): Promise<string> {
  await mkdir(distJsDir, { recursive: true })
  const tempDir = join(distJsDir, '.router-build')
  await rm(tempDir, { recursive: true, force: true })
  await mkdir(tempDir, { recursive: true })

  const result = await Bun.build({
    entrypoints: [srcRouterPath],
    outdir: tempDir,
    target: 'browser',
    format: 'esm',
    minify: true,
    splitting: false,
    sourcemap: 'none',
    throw: false,
  })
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
  const result = await Bun.build({
    entrypoints: [tempFile],
    outdir: dirname(tempFile),
    target: 'browser',
    format: 'esm',
    minify: true,
    splitting: false,
    sourcemap: 'none',
    naming: 'app.min.js',
    throw: false,
  })
  if (!result.success) {
    // Blame the authored block, never the temp file: the nearest `// build:` marker above the
    // failing line names it. Lines before the first marker are the bundled app entry.
    const failure = result.logs.find((log) => log.level === 'error') ?? result.logs[0]
    const line = failure?.position?.line ?? 0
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
  const output = result.outputs.find((file) => file.path.endsWith('.js'))
  return output ? await output.text() : code
}
