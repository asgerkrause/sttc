import { lstatSync, readFileSync, readdirSync } from 'fs'
import { publicPathFromSlug } from '../runtime/lib/paths.js'
import { cssTokens } from './css-tokens'
import { BuildError } from './errors'
import { decodeEntities } from './html'
import { htmlTokens, readAttr } from './tags'

type Kind = 'html' | 'css' | 'js' | 'media'
type Reference = { url: string; kind: Kind; deferred?: boolean; responsive?: boolean; embedded?: boolean }
type Contribution = {
  path: string
  kind: Kind
  raw: number
  gzip?: number
  shared: boolean
  deferred: boolean
  responsive: boolean
}

function safeStat(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink())
    throw new BuildError('Cannot audit through a symlink.', { file, hint: 'Use a regular project file or directory.' })
  return stat
}

// The checked build seeds its image cache from the previous output.
export function checkBuildPaths() {
  function inspect(file: string) {
    if (safeStat(file)?.isDirectory())
      for (const entry of readdirSync(file, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.isDirectory()) inspect(file + '/' + entry.name)
      }
  }
  inspect('src')
  inspect('content')
  inspect('dist')
  inspect('.snz')
  safeStat('node_modules')
  safeStat('node_modules/.cache')
  inspect('node_modules/.cache/sttc')
}

function cssReferences(css: string) {
  const refs: Reference[] = []
  let imported = false
  let previous = ''
  const functions: string[] = []
  for (const { kind, text } of cssTokens(css)) {
    if (kind === 'space' || kind === 'comment') continue
    if (text === '(') functions.push(previous)
    if (text === ')') functions.pop()
    // Only direct strings are candidates. A nested type("image/png") is a descriptor.
    const responsive = /^(?:-webkit-)?image-set$/i.test(functions.at(-1) ?? '')
    if (kind === 'url' || ((imported || responsive) && kind === 'string')) {
      const value = kind === 'url' ? text.slice(4, -1).trim() : text
      const url = /^['"]/.test(value) ? value.slice(1, -1) : value
      refs.push({ url, kind: imported ? 'css' : 'media', responsive })
    }
    previous = text
    imported = kind === 'at' && text.toLowerCase() === '@import'
  }
  return refs
}

function scriptReferences(script: string, path: string) {
  const refs: Reference[] = []
  // The optional scroll bootstrap loads these files only when motion is enabled.
  if (path === '/assets/js/scroll.js') {
    for (const url of ['/assets/js/vendor/lenis.min.js', '/assets/css/lenis.css']) {
      if (script.includes(url)) refs.push({ url, kind: url.endsWith('.css') ? 'css' : 'js', deferred: true })
    }
  }
  return { refs, modules: hasImports(script) }
}

function hasImports(script: string) {
  if (!/\b(?:import|export)\b/.test(script)) return false
  // A computed import can have no literal specifier for the scanner to return.
  if (/\bimport\s*\(/.test(script)) return true
  try {
    return new Bun.Transpiler().scan(script).imports.length > 0
  } catch {
    return true
  }
}

const svgUrlAttributes = [
  'mask',
  'filter',
  'clip-path',
  'fill',
  'stroke',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
]

function htmlReferences(html: string) {
  let picture: Reference[] | undefined
  let modules = false
  let srcdoc = false
  let speculation = false
  const contexts: string[] = []
  const refs: Reference[] = []
  let base: string | undefined
  for (const token of htmlTokens(html)) {
    const name = token.name.toLowerCase()
    const svg = name === 'svg' || contexts.at(-1) === 'svg'
    if ((name === 'svg' || name === 'foreignobject') && !token.selfClosing) {
      if (token.kind === 'open') contexts.push(name)
      else if (token.kind === 'close' && contexts.at(-1) === name) contexts.pop()
    }
    if (name === 'picture') picture = token.kind === 'open' ? [] : undefined
    if (token.kind !== 'open' && token.kind !== 'raw') continue
    const attr = (key: string) => decodeEntities(readAttr(token.attrs, key) ?? '').trim()
    if (name === 'base' && readAttr(token.attrs, 'href') !== undefined) base ??= attr('href')
    if (name === 'style') refs.push(...cssReferences(token.body))
    if (attr('style')) refs.push(...cssReferences(attr('style')))
    if (svg && token.attrs) {
      for (const key of svgUrlAttributes) {
        const value = attr(key)
        if (value) refs.push(...cssReferences(value))
      }
    }
    if (
      ['body', 'table', 'col', 'colgroup', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'].includes(name) &&
      attr('background')
    )
      refs.push({ url: attr('background'), kind: 'media' })
    if (name === 'script' && attr('type').toLowerCase() === 'speculationrules') speculation = true
    const lazy = attr('loading').toLowerCase() === 'lazy'
    if (name === 'img' && picture) for (const source of picture) source.deferred = lazy
    if (
      name === 'script' &&
      !attr('src') &&
      (!attr('type') || /^(module|(application|text)\/javascript)$/i.test(attr('type')))
    )
      modules ||= hasImports(token.body)
    if (name === 'use' || name === 'image' || name === 'feimage')
      refs.push({ url: attr('href') || attr('xlink:href'), kind: 'media' })
    if (name === 'object') refs.push({ url: attr('data'), kind: 'media', embedded: true })
    if (name === 'iframe' && readAttr(token.attrs, 'srcdoc') !== undefined) srcdoc = true
    else if (name === 'iframe' || name === 'embed' || name === 'frame')
      refs.push({ url: attr('src'), kind: 'media', deferred: lazy, embedded: true })
    if (name === 'script' && attr('src'))
      refs.push({
        url: attr('src'),
        kind: 'js',
        deferred: readAttr(token.attrs, 'defer') !== undefined || attr('type').toLowerCase() === 'module',
      })
    if (name === 'link' && attr('href')) {
      const rel = attr('rel').toLowerCase().split(/\s+/)
      const as = attr('as').toLowerCase()
      if (
        rel.includes('stylesheet') ||
        rel.includes('preload') ||
        rel.includes('prefetch') ||
        rel.includes('modulepreload') ||
        rel.includes('icon')
      ) {
        const url = attr('href')
        const infer = !as && (rel.includes('prefetch') || rel.includes('preload'))
        const pathname = url.split(/[?#]/)[0]
        const kind =
          rel.includes('stylesheet') || as === 'style' || (infer && /\.css$/i.test(pathname))
            ? 'css'
            : rel.includes('modulepreload') || as === 'script' || (infer && /\.[cm]?js$/i.test(pathname))
              ? 'js'
              : 'media'
        refs.push({ url, kind })
      }
    }
    if (['video', 'audio', 'source', 'img', 'track', 'input'].includes(name) && attr('src'))
      refs.push({ url: attr('src'), kind: 'media', deferred: lazy })
    if (name === 'video' && attr('poster')) refs.push({ url: attr('poster'), kind: 'media' })
    if (['link', 'img', 'source'].includes(name)) {
      const set = attr(name === 'link' ? 'imagesrcset' : 'srcset')
      // As in check.ts, commas inside a URL (including a data URL) belong to that URL.
      for (const [, candidate] of set.matchAll(/([^\t\n\f\r ,][^\t\n\f\r ]*)(?:(?<=,)|(?:[^,(]|\([^)]*(?:\)|$))*)/g)) {
        const source: Reference = { url: candidate.replace(/,+$/, ''), kind: 'media', deferred: lazy, responsive: true }
        if (name === 'source') picture?.push(source)
        refs.push(source)
      }
    }
  }
  return { refs, base, modules, srcdoc, speculation }
}

function totals(files: Contribution[]) {
  const bytes = { html: 0, htmlGzip: 0, css: 0, cssGzip: 0, js: 0, jsGzip: 0, media: 0 }
  for (const file of files) {
    bytes[file.kind] += file.raw
    if (file.kind !== 'media') bytes[`${file.kind}Gzip`] += file.gzip ?? 0
  }
  return bytes
}

// Check each ancestor before looking through it, including directory route aliases.
function outputFile(local: string, parts: string[]) {
  let file = 'dist'
  safeStat(file)
  for (const part of parts.slice(0, -1)) {
    file += '/' + part
    safeStat(file)
  }
  file += '/' + parts.at(-1)
  let stat = safeStat(file)
  if (stat?.isDirectory() && !local.endsWith('/index.html')) {
    local += '/index.html'
    file += '/index.html'
    stat = safeStat(file)
  }
  return { local, file, stat }
}

export function measure(slugs: string[], site: string) {
  const origin = new URL(site).origin
  const cache = new Map<
    string,
    {
      raw: number
      gzip?: number
      refs: Reference[]
      base?: string
      modules?: boolean
      srcdoc?: boolean
      speculation?: boolean
    }
  >()
  const first = new Map<string, Contribution>()
  const outputs = new Map<string, ReturnType<typeof outputFile>>()
  return slugs
    .map(publicPathFromSlug)
    .sort()
    .map((path) => {
      const files = new Map<string, Contribution>()
      const unknown = new Set<string>()
      function visit(ref: Reference, base: URL) {
        if (ref.embedded && /^data:/i.test(ref.url)) unknown.add('embedded dependencies: data URL')
        if (!ref.url || ref.url.startsWith('#') || /^data:/i.test(ref.url)) return
        const url = URL.parse(ref.url, base)
        if (!url || url.origin !== origin || !/^https?:$/.test(url.protocol)) {
          unknown.add(url?.origin && url.origin !== 'null' ? url.origin : 'invalid or non-HTTP reference')
          return
        }
        let local: string
        try {
          local = decodeURIComponent(url.pathname)
        } catch {
          throw new BuildError('Malformed asset URL.', { file: path, hint: 'Check percent escapes in ' + url.pathname })
        }
        if (local.endsWith('/')) local += 'index.html'
        const parts = local.slice(1).split('/')
        if (
          parts.some(
            (part) =>
              !part ||
              part === '..' ||
              part === '.' ||
              /[\\\0]/.test(part) ||
              (process.platform === 'win32' && part.includes(':')),
          )
        )
          throw new BuildError('Unsafe asset path.', { file: path, hint: 'Use a local file URL: ' + url.pathname })
        let output = outputs.get(local)
        if (!output) {
          output = outputFile(local, parts)
          outputs.set(local, output)
        }
        local = output.local
        if (ref.embedded) unknown.add('embedded dependencies: ' + local)
        const prior = files.get(local)
        if (prior) {
          if (prior.kind === 'html') return
          if (prior.kind !== ref.kind)
            throw new BuildError('Conflicting asset types on ' + path, {
              file: 'dist' + local,
              hint: 'Check preload, script, stylesheet and media references.',
            })
          prior.deferred &&= !!ref.deferred
          prior.responsive ||= !!ref.responsive
          return
        }
        const kind = ref.kind
        const key = kind + ':' + local
        let asset = cache.get(key)
        if (!asset) {
          const { file, stat } = output
          if (!stat && kind !== 'html' && !local.startsWith('/assets/')) {
            unknown.add('host path: ' + url.pathname)
            return
          }
          if (!stat?.isFile())
            throw new BuildError('Missing local file for ' + path, {
              file,
              hint: 'Fix its URL or include the file in the build.',
            })
          if (kind === 'media') asset = { raw: stat.size, refs: [] }
          else {
            const data = readFileSync(file)
            const references =
              kind === 'html'
                ? htmlReferences(data.toString())
                : kind === 'js'
                  ? scriptReferences(data.toString(), local)
                  : { refs: cssReferences(data.toString()) }
            asset = { raw: data.length, gzip: Bun.gzipSync(data).length, ...references }
          }
          cache.set(key, asset)
        }
        if (asset.speculation) unknown.add('speculative navigation: speculationrules')
        if (asset.srcdoc) unknown.add('embedded dependencies: iframe srcdoc')
        if (asset.modules) unknown.add('module dependencies: ' + local)
        const shared = first.get(local)
        const item = {
          path: local,
          kind,
          raw: asset.raw,
          gzip: asset.gzip,
          shared: !!shared,
          deferred: !!ref.deferred,
          responsive: !!ref.responsive,
        }
        if (shared) shared.shared = true
        else first.set(local, item)
        files.set(local, item)
        const relative = kind === 'html' ? new URL(asset.base ?? path, origin + path) : url
        for (const child of asset.refs) visit(child, relative)
      }
      visit({ url: path + 'index.html', kind: 'html' }, new URL(origin))
      const list = [...files.values()]
      return { path, bytes: totals(list), files: list, unknown: [...unknown].sort() }
    })
}

const config = 'performance.json'
type Bytes = ReturnType<typeof totals>
type Metric = keyof Bytes
function metric(key: string): key is Metric {
  return Object.hasOwn(totals([]), key)
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function size(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function invalid(file: string, detail: string): never {
  throw new BuildError('Invalid performance evidence: ' + detail, {
    file,
    hint:
      file === config
        ? 'Use defaults, exact routes or a baseline filename. Set limits in whole bytes.'
        : 'Save a successful sttc audit --performance --json report.',
  })
}

function read(file: string) {
  if (!safeStat(file)?.isFile()) invalid(file, 'expected a regular file configured by ' + config)
  const text = readFileSync(file, 'utf8')
  try {
    // JSON.parse keeps only the last member with a given name. Reject lost keys.
    let members = 0
    const parsed: unknown = JSON.parse(text, (_, value: unknown) => {
      if (object(value)) members += Object.keys(value).length
      return value
    })
    let keys = 0
    for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)) if (token[0].endsWith(':')) keys++
    if (members !== keys) invalid(file, 'duplicate JSON key')
    if (!object(parsed)) invalid(file, 'expected a JSON object')
    return parsed
  } catch (error) {
    if (error instanceof BuildError) throw error
    invalid(file, 'expected valid JSON')
  }
}

function limits(value: unknown, label: string) {
  if (!object(value) || !Object.keys(value).length) invalid(config, label)
  const result = new Map<Metric, number>()
  for (const [key, n] of Object.entries(value)) {
    if (!metric(key) || !size(n)) invalid(config, label + '.' + key)
    result.set(key, n)
  }
  return result
}

function contribution(item: unknown): item is Contribution {
  return (
    object(item) &&
    typeof item.path === 'string' &&
    item.path.startsWith('/') &&
    size(item.raw) &&
    typeof item.shared === 'boolean' &&
    typeof item.deferred === 'boolean' &&
    typeof item.responsive === 'boolean' &&
    (item.kind === 'media'
      ? item.gzip === undefined
      : (item.kind === 'html' || item.kind === 'css' || item.kind === 'js') && size(item.gzip) && item.gzip > 0)
  )
}

function baseline(file: string) {
  if (!/^[\w.-]+\.json$/.test(file) || file === config) invalid(config, 'baseline must name a project-root JSON report')
  const report = read(file)
  if (
    report.version !== 1 ||
    report.command !== 'audit' ||
    report.outcome !== 'success' ||
    !Array.isArray(report.errors) ||
    report.errors.length ||
    !Array.isArray(report.warnings) ||
    !report.warnings.every((w: unknown) => object(w) && typeof w.message === 'string') ||
    !object(report.performance) ||
    typeof report.performance.scope !== 'string' ||
    !Array.isArray(report.performance.routes) ||
    !report.performance.routes.length
  )
    invalid(file, 'expected a successful v1 audit')
  if (report.performance.bunVersion !== Bun.version)
    invalid(file, 'Bun version mismatch. Regenerate the baseline with Bun ' + Bun.version)
  const routes = new Map<string, Bytes>()
  const rows: unknown[] = report.performance.routes
  for (const route of rows) {
    if (
      !object(route) ||
      typeof route.path !== 'string' ||
      !/^\/(?:[^/?#\\]+\/)*$/.test(route.path) ||
      route.path.split('/').some((part) => part === '.' || part === '..') ||
      routes.has(route.path) ||
      !object(route.bytes) ||
      !Array.isArray(route.files) ||
      !Array.isArray(route.unknown) ||
      !route.unknown.every((x: unknown) => typeof x === 'string')
    )
      invalid(file, 'missing or duplicate route data')
    const seen = new Set<string>()
    const files: unknown[] = route.files
    if (!files.every(contribution)) invalid(file, 'invalid file on ' + route.path)
    for (const item of files) {
      if (seen.has(item.path) || (item.kind === 'html' && item.path !== route.path + 'index.html'))
        invalid(file, 'duplicate or mismatched file on ' + route.path)
      seen.add(item.path)
    }
    const bytes = totals(files)
    if (!bytes.html) invalid(file, 'missing HTML on ' + route.path)
    for (const [key, n] of Object.entries(bytes))
      if (!size(n) || route.bytes[key] !== n) invalid(file, route.path + ' ' + key)
    routes.set(route.path, bytes)
  }
  return routes
}

export function budgets() {
  const value = safeStat(config) ? read(config) : undefined
  let defaults = new Map<Metric, number>()
  const overrides = new Map<string, Map<Metric, number>>()
  let previous: Map<string, Bytes> | undefined
  if (value !== undefined) {
    if (!Object.keys(value).length) invalid(config, 'empty configuration')
    for (const [key, setting] of Object.entries(value)) {
      if (key === 'defaults') defaults = limits(setting, key)
      else if (key === 'routes' && object(setting) && Object.keys(setting).length)
        for (const [path, rules] of Object.entries(setting)) overrides.set(path, limits(rules, path))
      else if (key === 'baseline' && typeof setting === 'string') previous = baseline(setting)
      else invalid(config, key)
    }
  }
  return (routes: ReturnType<typeof measure>) => {
    const errors: BuildError[] = []
    const paths = new Set(routes.map((route) => route.path))
    for (const path of overrides.keys()) if (!paths.has(path)) invalid(config, 'no built route matches ' + path)
    const added: string[] = []
    const deltas: ({ path: string } & Bytes)[] = []
    for (const { path, bytes } of routes) {
      for (const [key, n] of new Map([...defaults, ...(overrides.get(path) ?? [])])) {
        if (bytes[key] > n)
          errors.push(
            new BuildError(`${path} ${key}: ${bytes[key]} bytes exceeds limit ${n}`, {
              file: config,
              hint: 'Reduce the contributing files or revise the route limit.',
            }),
          )
      }
      if (!previous) continue
      const before = previous.get(path)
      if (!before) added.push(path)
      else {
        const delta = totals([])
        for (const [key, n] of Object.entries(bytes)) if (metric(key)) delta[key] = n - before[key]
        deltas.push({ path, ...delta })
      }
    }
    const comparison = previous
      ? { added, removed: [...previous.keys()].filter((path) => !paths.has(path)).sort(), deltas }
      : undefined
    return {
      errors,
      performance: {
        bunVersion: Bun.version,
        routes,
        comparison,
        scope:
          'Local file bytes including all responsive candidates and deferred files. External and runtime requests unknown. No network or LCP measurement.',
      },
    }
  }
}

export type PerformanceReport = ReturnType<ReturnType<typeof budgets>>['performance']
