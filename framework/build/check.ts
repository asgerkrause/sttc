// Strict validation. Runs at the end of `bun run build` automatically (skippable with
// --allow-broken-links). Also runnable as `bun run check` for an out-of-band scan.

import { readdir, readFile, stat } from 'fs/promises'
import { basename, join, sep } from 'path'
import { packageRoot, root } from './paths'
import { discoverSourceRoutes } from './source-files'
import { BuildError, lineOf, diagnostic, printJsonResult } from './errors'
import { compileContentFrom, loadCustomContentCollections, type ContentRoute } from './content'
import {
  assertUniqueImageNames,
  imageSourceRoots,
  parsePagesCmsMediaInputs,
  parsePagesCmsMediaOutputs,
  sourceOgImagePath,
} from './images'
import { createBuildContext, type BuildContext, type BuildLogger } from './build-context'
import { loadSiteConfig } from './site-config'
import { IO_CONCURRENCY, mapConcurrent } from './concurrency'
import { INLINE_SCRIPT_RE } from './extract-js'
import { decodeEntities } from './html'
import { absoluteUrl } from './seo'
import {
  publicPathFromSlug,
  publicMarkdownPathFromSlug,
  routeJsonPathFromSlug,
  routeMarkdownPathFromSlug,
} from '../runtime/lib/paths.js'

export type CheckReport = { errors: string[]; warnings: string[] }

type CheckOptions = {
  allowBrokenLinks?: boolean
  launch?: boolean
  context?: BuildContext
  validatedBuildInputs?: boolean
}

export async function runChecks(opts: CheckOptions = {}): Promise<CheckReport> {
  const context = opts.context ?? createBuildContext()
  const errors: string[] = []
  const warnings: string[] = []
  const fail = (m: string) => errors.push(m)
  const warn = (m: string) => warnings.push(m)

  await checkSiteJson(context.srcDir, fail)
  await checkSourceContracts(context, fail, warn, !!opts.validatedBuildInputs)
  await checkSeoFiles(context.distDir, fail)
  // Keep the emitted page facts and diagnostics, then release the HTML before reading another page.
  const pages = await scanPublicPages(context.distDir, (file, html, readFailure) => ({
    readFailure,
    ...inspectBuiltPage(file, html, !!opts.allowBrokenLinks),
    emitted: inspectEmittedPage(file, html),
    discovery: readDiscoveryHead(html),
    launch: opts.launch ? inspectLaunchPage(file, html) : undefined,
  }))
  await checkBuiltFiles(context.distDir, fail, pages)
  await checkEmittedFiles(context.distDir, context.srcDir, fail, opts.launch ? warn : () => {}, pages)
  await checkDiscoveryArtifacts(context, fail, pages)
  if (opts.launch) await checkLaunchReadiness(context, fail, warn, pages)

  return { errors, warnings }
}

async function collectFilesByExtension(dir: string, extension: string): Promise<string[]> {
  try {
    if (!(await stat(dir)).isDirectory()) return []
  } catch {
    return []
  }
  const out: string[] = []
  const glob = new Bun.Glob(`**/*${extension}`)
  for await (const rel of glob.scan({ cwd: dir, onlyFiles: true })) {
    out.push(join(dir, rel))
  }
  return out
}

async function collectHtmlFiles(dir: string): Promise<string[]> {
  return collectFilesByExtension(dir, '.html')
}

function isComposedPublicPage(distDir: string, file: string) {
  const rel = file.slice(distDir.length).replace(/\\/g, '/').replace(/^\//, '')
  if (rel === 'index.html' || rel.startsWith('assets/')) return false
  return rel.endsWith('/index.html')
}

/** dist/index.html plus every composed `{slug}/index.html`; raw public HTML under assets/ is excluded. */
async function collectPublicPages(distDir: string) {
  const index = join(distDir, 'index.html')
  return (await collectHtmlFiles(distDir))
    .filter((file) => file === index || isComposedPublicPage(distDir, file))
    .sort()
}

type PageReadFailure = { cause: unknown }

async function scanPublicPages<T>(
  distDir: string,
  inspect: (file: string, html: string, readFailure?: PageReadFailure) => T,
) {
  return mapConcurrent(await collectPublicPages(distDir), IO_CONCURRENCY, (file) =>
    readFile(file, 'utf8').then(
      // Bun regex captures can share the entire input's backing store. Detach the compact facts.
      (html) => structuredClone(inspect(file, html)),
      (cause: unknown) => inspect(file, '', { cause }),
    ),
  )
}

function extractLdJson(html: string) {
  const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi
  const blocks: string[] = []
  for (const m of html.matchAll(re)) blocks.push(m[1].trim())
  return blocks
}

async function checkSeoFiles(distDir: string, fail: (m: string) => void) {
  const robots = await readFile(join(distDir, 'robots.txt'), 'utf8').catch(() => null)
  if (!robots) fail('missing dist/robots.txt')
  else if (!robots.includes('Sitemap:')) fail('robots.txt missing Sitemap line')

  const sitemap = await readFile(join(distDir, 'sitemap.xml'), 'utf8').catch(() => null)
  if (!sitemap) fail('missing dist/sitemap.xml')
  else if (!sitemap.includes('<urlset')) fail('sitemap.xml invalid')
}

async function routeExists(distDir: string, href: string) {
  return assetExists(distDir, `${href.replace(/\/$/, '')}/index.html`)
}

// Refs are percent-encoded (my%20doc.pdf); files on disk keep their spaces.
function decodeRef(ref: string) {
  try {
    const decoded = decodeURIComponent(ref)
    // Encoded dot segments must not step outside dist.
    return decoded.split('/').includes('..') ? ref : decoded
  } catch {
    return ref
  }
}

async function assetExists(distDir: string, href: string) {
  const rel = decodeRef(href.endsWith('/') ? `${href}index.html` : href).replace(/^\//, '')
  return stat(join(distDir, rel))
    .then(() => true)
    .catch(() => false)
}

const PUBLIC_ASSET_RE = /\/assets\/(images|videos|files)\/[^"'`\s<>)\\]+/g

function cleanAssetRef(ref: string) {
  return ref.replace(/[.,;:]+$/g, '').replace(/[?#].*$/, '')
}

function placeholderErrors(file: string, html: string) {
  const errors: string[] = []
  for (const match of html.matchAll(/\{\{[\w.-]+(?::[\w.-]+)?\}\}/g)) {
    errors.push(
      `${file}:${lineOf(html, match.index ?? 0)}: unresolved template placeholder "${match[0]}"\n  hint: Set a default in the composer, pass the attr, or let optional attrs/classes be pruned by the renderer.`,
    )
  }
  for (const match of html.matchAll(/<slot\b[^>]*>/gi)) {
    errors.push(
      `${file}:${lineOf(html, match.index ?? 0)}: stray <slot> tag "${match[0]}" in output\n  hint: Named slots resolve only inside a component whose template declares {{slot:name}}; check the enclosing component and its children.`,
    )
  }
  return errors
}

function inspectBuiltPage(file: string, html: string, allowBrokenLinks: boolean) {
  const errors: string[] = []
  if (!html) return { file, errors: [`missing ${file}`], assets: [], links: [] }
  const blocks = extractLdJson(html)
  if (blocks.length === 0) errors.push(`${file}: no application/ld+json`)
  for (const raw of blocks) {
    try {
      const data = JSON.parse(raw)
      if (!data['@context']) errors.push(`${file}: JSON-LD missing @context`)
    } catch {
      errors.push(`${file}: invalid JSON-LD`)
    }
  }
  errors.push(...placeholderErrors(file, html))
  const links = allowBrokenLinks ? [] : [...html.matchAll(/href="(\/[^"#?]*)"/g)].map((match) => match[1])
  return { file, errors, assets: extractBuiltPublicAssetRefs(html), links }
}

export async function checkBuiltOutput(distDir: string, fail: (m: string) => void, allowBrokenLinks: boolean) {
  const pages = await scanPublicPages(distDir, (file, html) => inspectBuiltPage(file, html, allowBrokenLinks))
  await checkBuiltFiles(distDir, fail, pages)
}

async function checkBuiltFiles(
  distDir: string,
  fail: (m: string) => void,
  pages: ReturnType<typeof inspectBuiltPage>[],
) {
  const routeHtmlSet = new Set(pages.map((page) => page.file))
  if (!(await assetExists(distDir, '/404.html'))) {
    fail('missing dist/404.html\n  hint: Add src/pages/404.html. Hosts serve dist/404.html for unmatched paths.')
  }

  const assetOwners = new Map<string, string>()
  const linkOwners = new Map<string, string>()
  for (const { file, errors, assets, links } of pages) {
    for (const error of errors) fail(error)
    for (const ref of assets) if (!assetOwners.has(ref)) assetOwners.set(ref, file)
    for (const href of links) if (!linkOwners.has(href)) linkOwners.set(href, file)
  }

  // Other HTML (raw public files, the root 404.html copy) is scanned for unresolved placeholders only.
  const extraHtml = (await collectHtmlFiles(distDir)).filter((file) => !routeHtmlSet.has(file)).sort()
  const extraResults = await mapConcurrent(extraHtml, IO_CONCURRENCY, async (file) => {
    const html = await readFile(file, 'utf8').catch(() => null)
    return html ? placeholderErrors(file, html) : []
  })
  for (const errors of extraResults) {
    for (const error of errors) fail(error)
  }

  const otherFiles = [
    ...(await collectFilesByExtension(distDir, '.json')),
    ...(await collectFilesByExtension(join(distDir, 'assets'), '.css')),
    ...(await collectFilesByExtension(join(distDir, 'assets'), '.js')),
  ].sort()
  const otherRefs = await mapConcurrent(otherFiles, IO_CONCURRENCY, async (file) => ({
    file,
    refs: extractBuiltPublicAssetRefs(await readFile(file, 'utf8').catch(() => '')),
  }))
  for (const { file, refs } of otherRefs) {
    for (const ref of refs) if (!assetOwners.has(ref)) assetOwners.set(ref, file)
  }

  const assetErrors = await mapConcurrent([...assetOwners], IO_CONCURRENCY, async ([ref, file]) => {
    if (await builtAssetExists(distDir, ref)) return null
    return `${file}: missing public asset ${ref}\n  hint: ${missingPublicAssetHint(ref)}`
  })
  for (const error of assetErrors.filter((value): value is string => !!value).sort()) fail(error)

  const linkErrors = await mapConcurrent([...linkOwners], IO_CONCURRENCY, async ([href, file]) => {
    if (href.startsWith('/assets/') || href.startsWith('/media/') || href.startsWith('/lib/')) {
      if (!(await assetExists(distDir, href))) return `${file}: broken asset ${href}`
    } else if (href.endsWith('.html') || href.endsWith('.json') || href.endsWith('.md') || href.endsWith('.txt')) {
      if (!(await assetExists(distDir, href))) return `${file}: broken link ${href}`
    } else if (!(await routeExists(distDir, href))) {
      return `${file}: broken route ${href}`
    }
    return null
  })
  for (const error of linkErrors.filter((value): value is string => !!value).sort()) fail(error)
}

export function extractBuiltPublicAssetRefs(text: string) {
  const refs = new Set<string>()
  for (const match of text.matchAll(PUBLIC_ASSET_RE)) {
    const ref = cleanAssetRef(match[0])
    if (ref.includes('{') || ref.includes('}')) continue
    refs.add(ref)
  }
  return [...refs].sort()
}

async function builtAssetExists(distRoot: string, ref: string) {
  const rel = decodeRef(ref.startsWith('/') ? ref.slice(1) : ref)
  return stat(join(distRoot, rel))
    .then(() => true)
    .catch(() => false)
}

function missingPublicAssetHint(ref: string) {
  if (ref.startsWith('/assets/images/')) {
    const name = basename(ref).replace(/\.webp$/i, '')
    return `Add an image master named ${name}.{jpg,png,webp} in src/images or PagesCMS media.input, then rebuild. CMS /src/images/* refs publish as /assets/images/*.webp.`
  }
  if (ref.startsWith('/assets/videos/')) return 'Add the public video source file under src/videos, then rebuild.'
  if (ref.startsWith('/assets/files/')) return 'Add the public file under src/files, then rebuild.'
  return 'Add the public source file, then rebuild.'
}

async function checkSiteJson(srcDir: string, fail: (m: string) => void) {
  try {
    await loadSiteConfig(join(srcDir, 'site.json'))
  } catch (error) {
    if (error instanceof BuildError) fail(error.toPretty())
    else fail(error instanceof Error ? error.message : String(error))
  }
}

async function checkSourceContracts(
  context: BuildContext,
  fail: (m: string) => void,
  warn: (m: string) => void,
  validatedBuildInputs: boolean,
) {
  await checkVercelConfig(context.rootDir, warn)

  const imageRoots = validatedBuildInputs
    ? []
    : await imageSourceRoots(context.rootDir).catch((err) => {
        if (err instanceof BuildError) {
          fail(err.hint ? `${err.message}\n  hint: ${err.hint}` : err.message)
          return []
        }
        fail(err instanceof Error ? err.message : String(err))
        return []
      })
  if (!validatedBuildInputs)
    await assertUniqueImageNames(...imageRoots).catch((err) => {
      if (err instanceof BuildError) {
        fail(err.hint ? `${err.message}\n  hint: ${err.hint}` : err.message)
        return
      }
      fail(err instanceof Error ? err.message : String(err))
    })

  if (!validatedBuildInputs) {
    const routeSlugs = new Map<string, string>()
    for (const route of await discoverSourceRoutes({ srcDir: context.srcDir })) {
      routeSlugs.set(route.slug, route.sourceRel)
    }

    const contentRoutes = await compileContentFrom({ rootDir: context.rootDir, srcDir: context.srcDir }).catch(
      (err) => {
        fail(err instanceof Error ? err.message : String(err))
        return []
      },
    )
    for (const route of contentRoutes) {
      const existing = routeSlugs.get(route.slug)
      if (existing) fail(`${route.source}: content route collides with ${existing} at /${route.slug}/`)
    }
  }

  for (const template of ['post.html']) {
    const rel = `src/templates/${template}`
    const raw = await readFile(join(context.srcDir, 'templates', template), 'utf8').catch(() => '')
    if (!raw) continue
    if (!raw.includes('{{body}}')) fail(`${rel}: missing {{body}} placeholder`)
    if (!raw.includes('{{title}}')) warn(`${rel}: missing {{title}} placeholder`)
  }

  const customCollections = await loadCustomContentCollections(context.rootDir).catch((err) => {
    fail(err instanceof Error ? err.message : String(err))
    return []
  })
  for (const collection of customCollections) {
    const rel = `src/templates/${collection.template}`
    const raw = await readFile(join(context.srcDir, 'templates', collection.template), 'utf8').catch(() => '')
    if (!raw) {
      fail(`${rel}: missing custom collection template for "${collection.name}"`)
      continue
    }
    if (!raw.includes('{{body}}')) fail(`${rel}: missing {{body}} placeholder`)
    if (!raw.includes('{{title}}')) warn(`${rel}: missing {{title}} placeholder`)
  }

  const pages = await readFile(join(context.rootDir, '.pages.yml'), 'utf8').catch(() => '')
  if (pages) {
    try {
      checkPagesCmsConfig(pages, warn)
    } catch (err) {
      if (err instanceof BuildError) fail(err.hint ? `${err.message}\n  hint: ${err.hint}` : err.message)
      else fail(err instanceof Error ? err.message : String(err))
    }
  }

  await checkComponentActiveScripts(context.componentsDir, warn)
}

const COMPONENT_SCRIPT_RE = INLINE_SCRIPT_RE

function hasRecursiveRaf(code: string) {
  for (const match of code.matchAll(
    /function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*{[\s\S]*?requestAnimationFrame\(\s*\1\s*\)/g,
  )) {
    if (match[1]) return true
  }
  return false
}

function activeScriptNeedsGuard(code: string) {
  if (
    /snz\?\.on(?:Active|Visible)|snz\.on(?:Active|Visible)|window\.snz\?\.on(?:Active|Visible)|window\.snz\.on(?:Active|Visible)/.test(
      code,
    )
  )
    return false
  if (/new\s+IntersectionObserver\b/.test(code)) return false
  return (
    hasRecursiveRaf(code) ||
    /\bsetInterval\s*\(/.test(code) ||
    /\.play\s*\(/.test(code) ||
    /addEventListener\(\s*['"]scroll['"]/.test(code)
  )
}

async function checkComponentActiveScripts(componentsDir: string, warn: (m: string) => void) {
  let entries: string[]
  try {
    entries = await readdir(componentsDir)
  } catch {
    return
  }
  for (const file of entries.filter((entry) => entry.endsWith('.html')).sort()) {
    const rel = `src/components/${file}`
    const raw = await readFile(join(componentsDir, file), 'utf8').catch(() => '')
    for (const match of raw.matchAll(COMPONENT_SCRIPT_RE)) {
      const code = match[1] ?? ''
      if (activeScriptNeedsGuard(code))
        warn(`${rel}: component script appears to run active work without snz.onActive/onVisible`)
    }
  }
}

export function checkPagesCmsConfig(pages: string, warn: (m: string) => void) {
  if (parsePagesCmsMediaInputs(pages).length === 0) {
    warn('.pages.yml: media.input missing; build defaults CMS image input to src/images')
  }

  const outputs = parsePagesCmsMediaOutputs(pages)
  if (outputs.length === 0) {
    warn('.pages.yml: media.output missing; set it to /assets/images so editor previews match optimized build output')
    return
  }

  for (const output of outputs) {
    if (output !== '/assets/images')
      warn(
        `.pages.yml: media.output "${output}" should be /assets/images because CMS images publish as optimized assets`,
      )
  }
}

type VercelHeader = { key?: unknown; value?: unknown }
type VercelHeaderRule = { source?: unknown; headers?: unknown }

type VercelConfig = {
  framework?: unknown
  installCommand?: unknown
  buildCommand?: unknown
  devCommand?: unknown
  outputDirectory?: unknown
  bunVersion?: unknown
  cleanUrls?: unknown
  trailingSlash?: unknown
  headers?: unknown
}

// The build names hashed assets `name.{8 hex}.ext` (framework/build/hash.ts). An immutable rule must match only those.
const HASH_GROUP_RE = /\[(?:a-f0-9|0-9a-f)\]\{8/

function hasCacheHeader(rule: VercelHeaderRule, valueIncludes: string) {
  if (!Array.isArray(rule.headers)) return false
  return rule.headers.some(
    (header: VercelHeader) =>
      header?.key === 'Cache-Control' && typeof header.value === 'string' && header.value.includes(valueIncludes),
  )
}

const STYLESHEET_TAG_RE = /<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi
const SCRIPT_TAG_RE = /<script\b([^>]*)>/gi
const HREF_RE = /\bhref=("([^"]*)"|'([^']*)'|([^\s>]+))/i
const SRC_RE = /\bsrc=("([^"]*)"|'([^']*)'|([^\s>]+))/i

function tagAttr(tag: string, re: RegExp) {
  const match = tag.match(re)
  return match ? (match[2] ?? match[3] ?? match[4] ?? '') : ''
}

function inspectEmittedPage(file: string, html: string) {
  const messages: { kind: 'error' | 'warning'; message: string }[] = []
  const fail = (message: string) => messages.push({ kind: 'error', message })
  const warn = (message: string) => messages.push({ kind: 'warning', message })
  if (html.includes('/__snz/hmr')) {
    fail(
      `${file}: HMR client leaked into production HTML\n  hint: HMR is injected only by the dev server. Rebuild without the dev injector.`,
    )
  }

  const stylesheets: string[] = []
  for (const match of html.matchAll(STYLESHEET_TAG_RE)) {
    const tag = match[0]
    if (/\bdata-snz-route-css\b/i.test(tag)) continue
    if (/\bmedia=["']print["']/i.test(tag)) continue
    const href = tagAttr(tag, HREF_RE)
    if (href) stylesheets.push(href)
  }
  if (stylesheets.length > 2) {
    warn(
      `${file}: ${stylesheets.length} render-blocking stylesheets\n  hint: Keep project CSS and component CSS as the only head stylesheets. Route CSS may use data-snz-route-css.`,
    )
  }

  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? html
  for (const match of head.matchAll(SCRIPT_TAG_RE)) {
    const attrs = match[1] ?? ''
    const src = tagAttr(attrs, SRC_RE) || tagAttr(match[0], SRC_RE)
    if (!src) continue
    if (src === '/router.js') {
      fail(`${file}: unhashed /router.js\n  hint: The build should emit /assets/js/router.[hash].js.`)
    }
    const deferred = /\btype=["']module["']/i.test(attrs) || /\bdefer\b/i.test(attrs) || /\basync\b/i.test(attrs)
    if (!deferred) {
      warn(
        `${prettyFileLine(file, html, match.index ?? 0)}: render-blocking script ${src}\n  hint: Use type="module", defer, or async for head scripts.`,
      )
    }
  }

  return messages
}

export async function checkEmitContracts(
  distDir: string,
  srcDir: string,
  fail: (m: string) => void,
  warn: (m: string) => void,
) {
  const pages = await scanPublicPages(distDir, (file, html) => ({ emitted: inspectEmittedPage(file, html) }))
  await checkEmittedFiles(distDir, srcDir, fail, warn, pages)
}

async function checkEmittedFiles(
  distDir: string,
  srcDir: string,
  fail: (m: string) => void,
  warn: (m: string) => void,
  pages: { emitted: ReturnType<typeof inspectEmittedPage> }[],
) {
  const stylesDir = join(srcDir, 'styles')
  for (const file of [
    ...(await collectFilesByExtension(stylesDir, '.ttf')),
    ...(await collectFilesByExtension(stylesDir, '.otf')),
  ]) {
    fail(
      `${file}: TTF and OTF fonts are not emitted\n  hint: Commit WOFF or WOFF2 under src/styles and point @font-face at those files.`,
    )
  }

  for (const { emitted } of pages) {
    for (const { kind, message } of emitted) {
      if (kind === 'error') fail(message)
      else warn(message)
    }
  }

  const cssFiles = (await collectFilesByExtension(join(distDir, 'assets', 'css'), '.css'))
    .filter((file) => !file.includes(`${sep}routes${sep}`) && !file.endsWith(`${sep}lenis.css`))
    .sort()
  for (const file of cssFiles) {
    const css = await readFile(file, 'utf8').catch(() => '')
    if (!css) continue
    if (/@import\b/.test(css)) {
      warn(
        `${file}: emitted CSS still contains @import\n  hint: The build flattens src/styles.css. Avoid remote @import in project CSS.`,
      )
    }
    if (/url\([^)]*\.(ttf|otf)(\?|#|["')])/i.test(css)) {
      fail(
        `${file}: emitted CSS still references TTF/OTF\n  hint: Point @font-face at WOFF or WOFF2 files under src/styles.`,
      )
    }
  }
}

export async function checkVercelConfig(projectRoot: string, warn: (m: string) => void) {
  const rel = 'vercel.json'
  const path = join(projectRoot, rel)
  const raw = await readFile(path, 'utf8').catch(() => null)
  if (!raw) return

  let config: VercelConfig
  try {
    config = JSON.parse(raw)
  } catch {
    warn(`${rel}: invalid JSON; Vercel deploys may ignore framework defaults`)
    return
  }

  const expected: [keyof VercelConfig, unknown, string][] = [
    ['framework', null, 'null'],
    ['installCommand', 'bun install', '"bun install"'],
    ['buildCommand', 'bun run build', '"bun run build"'],
    ['devCommand', 'bun run dev', '"bun run dev"'],
    ['outputDirectory', 'dist', '"dist"'],
    ['bunVersion', '1.x', '"1.x"'],
    ['cleanUrls', true, 'true'],
    ['trailingSlash', true, 'true'],
  ]
  for (const [key, value, label] of expected) {
    if (config[key] !== value) warn(`${rel}: ${key} should be ${label} for sttc Bun static deploys`)
  }

  const headers = Array.isArray(config.headers) ? (config.headers as VercelHeaderRule[]) : []
  for (const rule of headers) {
    if (typeof rule.source !== 'string' || !hasCacheHeader(rule, 'immutable') || HASH_GROUP_RE.test(rule.source))
      continue
    warn(
      `${rel}: immutable Cache-Control on "${rule.source}" is not limited to hashed assets; replaced media would stay cached. Match the hash group, e.g. /assets/(css|js)/(.*)\\.([a-f0-9]{8,})\\.(css|js|woff2?)`,
    )
  }
  if (
    !headers.some(
      (rule) =>
        typeof rule.source === 'string' &&
        rule.source.includes('llms') &&
        rule.source.includes('robots') &&
        rule.source.includes('sitemap') &&
        hasCacheHeader(rule, 'max-age=3600'),
    )
  ) {
    warn(`${rel}: discovery files should use short Cache-Control headers`)
  }
}

function htmlText(value: string) {
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function attrValue(attrs: string, name: string) {
  const re = new RegExp(`\\s${name}=("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const m = attrs.match(re)
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : undefined
}

function prettyFileLine(file: string, html: string, index: number) {
  return `${file}:${lineOf(html, index)}`
}

function weakDescription(description: string) {
  const text = description.trim()
  return !text || text.length < 50 || /^(\.\.\.|todo|tbd|description|home page\.?|page\.?|coming soon\.?)$/i.test(text)
}

function inspectLaunchPage(file: string, html: string) {
  const errors: string[] = []
  const warnings: string[] = []
  if (!html) return { errors, warnings, title: '', desc: '', privateUrl: undefined }

  const titleMatches = [...html.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)]
  const titles = titleMatches.map((m) => htmlText(m[1]))
  if (titles.length === 0 || !titles[0])
    errors.push(
      `${file}: missing page title\n  hint: Add <SEO title="Meaningful title" description="..." /> to the route head.`,
    )
  if (titles.length > 1) errors.push(`${file}: multiple page titles\n  hint: Keep one <SEO /> entry per route.`)

  const descMatches = [...html.matchAll(/<meta\s+[^>]*name=["']description["'][^>]*>/gi)]
  const descriptions = descMatches.map((m) => attrValue(m[0], 'content') ?? '')
  if (descriptions.length === 0)
    errors.push(
      `${file}: missing meta description\n  hint: Add <SEO description="Specific 50–160 character summary" />.`,
    )
  if (descriptions.length > 1) errors.push(`${file}: multiple meta descriptions\n  hint: Keep one route description.`)
  if (descriptions[0] !== undefined && weakDescription(descriptions[0]))
    warnings.push(
      `${file}: weak meta description\n  hint: Use a specific 50–160 character summary; do not ship placeholders.`,
    )

  const h1Matches = [...html.matchAll(/<h1\b[^>]*>/gi)]
  if (h1Matches.length === 0) errors.push(`${file}: missing H1\n  hint: Add one visible <h1> that names the page.`)
  if (h1Matches.length > 1)
    errors.push(`${file}: multiple H1s\n  hint: Keep one primary <h1>; demote section headings to <h2>.`)

  for (const m of html.matchAll(/<img\b([^>]*)>/gi)) {
    const attrs = m[1]
    const alt = attrValue(attrs, 'alt')
    if (alt === undefined)
      errors.push(
        `${prettyFileLine(file, html, m.index)}: image missing alt\n  hint: Add descriptive alt text, or alt="" for decorative images.`,
      )
  }

  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1]
    const text = htmlText(m[2]).toLowerCase()
    const aria = attrValue(attrs, 'aria-label')?.trim()
    const title = attrValue(attrs, 'title')?.trim()
    const accessible = aria || text || title
    if (!accessible)
      errors.push(
        `${prettyFileLine(file, html, m.index)}: link has no accessible name\n  hint: Add visible text or aria-label for icon-only links.`,
      )
    if (/^(click here|read more|learn more|more|here)$/i.test(text) && !aria)
      warnings.push(
        `${prettyFileLine(file, html, m.index)}: vague link text "${text}"\n  hint: Make link text specific, or add aria-label with context.`,
      )
  }
  return {
    errors,
    warnings,
    title: titles[0] ?? '',
    desc: descriptions[0] ?? '',
    privateUrl: privateOutputUrl(file, html),
  }
}

async function checkLaunchSiteConfig(context: BuildContext, fail: (m: string) => void) {
  const rel = 'src/site.json'
  const raw = await readFile(join(context.srcDir, 'site.json'), 'utf8').catch(() => '')
  let site: Record<string, unknown>
  try {
    site = JSON.parse(raw)
  } catch {
    return
  }
  const url = typeof site.url === 'string' ? site.url : ''
  if (
    !/^https:\/\/[^\s/$.?#].[^\s]*$/i.test(url) ||
    /localhost|127\.0\.0\.1|0\.0\.0\.0|\.local\b|example\.com/i.test(url)
  ) {
    fail(
      `${rel}: launch site.url must be a public https URL\n  hint: Set site.url to the production origin before launch.`,
    )
  }
  const image = typeof site.image === 'string' ? site.image : typeof site.ogImage === 'string' ? site.ogImage : ''
  if (!image) fail(`${rel}: launch image missing\n  hint: Set image to a real social preview image path.`)

  const master = sourceOgImagePath(context.rootDir)
  const og = await readFile(master)
    .then((bytes) => new Bun.Image(bytes).metadata())
    .catch(() => null)
  if (!og) fail(`${master}: launch OG master missing or unreadable\n  hint: Add a 1200×630 og.png under src/images.`)
  else if ((og.width ?? 0) < 600 || (og.height ?? 0) < 315)
    fail(
      `${master}: launch OG master is ${og.width}×${og.height}; needs at least 600×315\n  hint: Replace the placeholder with a real 1200×630 social image.`,
    )

  const starter = join(packageRoot, '..', 'templates', 'default', 'src')
  const starterSite = JSON.parse(await readFile(join(starter, 'site.json'), 'utf8').catch(() => '{}'))
  for (const key of ['name', 'description']) {
    if (site[key] && site[key] === starterSite[key])
      fail(
        `${rel}: launch ${key} is the starter's placeholder "${site[key]}"\n  hint: Set site.${key} for the real site.`,
      )
  }
  const seoTitle = async (file: string) =>
    (await readFile(file, 'utf8').catch(() => '')).match(/<SEO\b[^>]*\stitle=["']([^"']*)["']/)?.[1]
  const indexTitle = await seoTitle(join(context.srcDir, 'pages', 'index.html'))
  if (indexTitle && indexTitle === (await seoTitle(join(starter, 'pages', 'index.html')))) {
    fail(
      `src/pages/index.html: launch title is the starter's placeholder "${indexTitle}"\n  hint: Give the home page its own title.`,
    )
  }
}

function privateOutputUrl(file: string, text: string) {
  const privateUrl = /https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|[^\s"'<>]+\.local\b)/i
  const match = text.match(privateUrl)
  if (match?.index !== undefined)
    return `${prettyFileLine(file, text, match.index)}: private URL in output\n  hint: Replace localhost/private URLs with production URLs before launch.`
}

// Production builds skip drafts, so a draft's output in dist means it leaked, unless a source page
// owns that same slug. A draft that duplicates a published content slug fails the draft compile,
// and an SNZ_DEV build would fail the same way, so that case is reported as skipped.
async function checkDraftLeakage(context: BuildContext, fail: (m: string) => void, warn: (m: string) => void) {
  let content: ContentRoute[]
  try {
    content = await compileContentFrom({ rootDir: context.rootDir, srcDir: context.srcDir, includeDrafts: true })
  } catch (err) {
    warn(`draft leak check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  const owned = new Set((await discoverSourceRoutes({ srcDir: context.srcDir })).map((route) => route.slug))
  for (const route of content) {
    if (!route.draft || owned.has(route.slug)) continue
    const outputs = [
      `${publicPathFromSlug(route.slug)}index.html`,
      publicMarkdownPathFromSlug(route.slug),
      routeMarkdownPathFromSlug(route.slug),
      routeJsonPathFromSlug(route.slug),
    ]
    for (const output of outputs) {
      if (!(await Bun.file(join(context.distDir, output)).exists())) continue
      fail(
        `${route.source}: draft content emitted to dist${output}\n  hint: Rebuild without SNZ_DEV, or set draft: false to publish it.`,
      )
    }
  }
}

async function checkLaunchReadiness(
  context: BuildContext,
  fail: (m: string) => void,
  warn: (m: string) => void,
  pages: { file: string; launch?: ReturnType<typeof inspectLaunchPage> }[],
) {
  await checkLaunchSiteConfig(context, fail)
  const titleOwners = new Map<string, string>()
  const descOwners = new Map<string, string>()
  for (const { file, launch } of pages) {
    if (!launch) continue
    for (const error of launch.errors) fail(error)
    for (const warning of launch.warnings) warn(warning)
    const { title, desc } = launch
    if (title) {
      const existing = titleOwners.get(title)
      if (existing && title !== 'Not found')
        fail(`${file}: duplicate page title also used by ${existing}\n  hint: Give each launch route a unique title.`)
      else titleOwners.set(title, file)
    }
    if (desc) {
      const existing = descOwners.get(desc)
      if (existing)
        warn(
          `${file}: duplicate meta description also used by ${existing}\n  hint: Give each launch route a route-specific description.`,
        )
      else descOwners.set(desc, file)
    }
  }
  for (const { launch } of pages) if (launch?.privateUrl) fail(launch.privateUrl)
  for (const file of await collectFilesByExtension(context.distDir, '.json')) {
    const error = privateOutputUrl(file, await readFile(file, 'utf8').catch(() => ''))
    if (error) fail(error)
  }
  const published = await compileContentFrom({
    rootDir: context.rootDir,
    srcDir: context.srcDir,
    includeDrafts: false,
  }).catch(() => [])
  await checkDraftLeakage(context, fail, warn)
  checkPostAuthors(published, warn)
}

function checkPostAuthors(content: ContentRoute[], warn: (m: string) => void) {
  for (const route of content) {
    if (route.collection !== 'posts' || route.draft) continue
    if (route.data.author?.trim()) continue
    warn(
      `${route.source}: public post has no author\n  hint: Set front-matter author and a matching site.author or site.authors entry.`,
    )
  }
}

function jsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function discoveryJson(distDir: string, rel: string, fail: (m: string) => void) {
  try {
    const value: unknown = JSON.parse(await readFile(join(distDir, rel), 'utf8'))
    if (jsonObject(value)) return value
  } catch {
    /* Report malformed and missing input through the check report. */
  }
  fail(`${rel}: invalid JSON object`)
  return undefined
}

function discoveryRoute(value: unknown, file: string, fail: (m: string) => void) {
  if (jsonObject(value)) {
    const { slug, id, path, canonical, title, description, lastModified, representations } = value
    if (
      typeof slug === 'string' &&
      typeof id === 'string' &&
      typeof path === 'string' &&
      typeof canonical === 'string' &&
      typeof title === 'string' &&
      typeof description === 'string' &&
      (lastModified === undefined || typeof lastModified === 'string') &&
      jsonObject(representations) &&
      typeof representations.html === 'string' &&
      typeof representations.markdown === 'string' &&
      typeof representations.metadata === 'string'
    ) {
      return {
        slug,
        id,
        path,
        canonical,
        title,
        description,
        lastModified,
        representations: {
          html: representations.html,
          markdown: representations.markdown,
          metadata: representations.metadata,
        },
      }
    }
  }
  fail(`${file}: route ${jsonObject(value) ? String(value.slug) : '(unknown)'} metadata or representations incomplete`)
  return undefined
}

function readDiscoveryHead(html: string) {
  const links = new Map<string, string[]>()
  let unlisted = false
  let markedSlug = ''
  let modified: string | undefined
  let title = ''
  let description = ''
  new HTMLRewriter()
    .on('html', {
      element(el) {
        markedSlug = decodeEntities(el.getAttribute('data-snz-route') ?? '')
      },
    })
    .on('head title', {
      text(chunk) {
        title += chunk.text
      },
    })
    .on('head meta', {
      element(el) {
        const content = decodeEntities(el.getAttribute('content') ?? '')
        if (el.getAttribute('name') === 'description' && !description) description = content
        if (el.getAttribute('name') === 'robots' && content.split(/[\s,]+/).includes('noindex')) unlisted = true
        if (el.getAttribute('property') === 'article:modified_time') modified = content
      },
    })
    .on('head link', {
      element(el) {
        const key = `${el.getAttribute('rel')}:${el.getAttribute('type') ?? ''}`
        links.set(key, [...(links.get(key) ?? []), decodeEntities(el.getAttribute('href') ?? '')])
      },
    })
    .transform(html)
  return { links, unlisted, markedSlug, modified, title, description }
}

async function checkDiscoveryArtifacts(
  context: BuildContext,
  fail: (m: string) => void,
  pages: { file: string; discovery: ReturnType<typeof readDiscoveryHead>; readFailure?: PageReadFailure }[],
) {
  const { distDir, srcDir } = context
  for (const rel of ['llms.txt', 'llms-full.txt', 'site.manifest.json', 'site.jsonld']) {
    if (!(await assetExists(distDir, `/${rel}`))) fail(`missing dist/${rel}`)
  }
  const manifest = await discoveryJson(distDir, 'site.manifest.json', fail)
  if (!manifest) return
  if (!Array.isArray(manifest.components)) fail('site.manifest.json: components array missing')
  if (manifest.schemaVersion !== 2) fail('site.manifest.json: unsupported schemaVersion')
  if (!Array.isArray(manifest.routes)) {
    fail('site.manifest.json: routes array missing')
    return
  }
  const routes = manifest.routes
    .map((value: unknown) => discoveryRoute(value, 'site.manifest.json', fail))
    .filter((route) => route !== undefined)
  const site = await loadSiteConfig(join(srcDir, 'site.json')).catch(() => undefined)
  if (!site) return // checkSiteJson already reports the source error.
  const publicSlugs = new Set<string>()
  const sitemap = await readFile(join(distDir, 'sitemap.xml'), 'utf8').catch(() => '')
  const sitemapEntries = [...sitemap.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/g)].map((match) => ({
    canonical: decodeEntities(match[1].match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/)?.[1]?.trim() ?? ''),
    lastModified: match[1].match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/)?.[1]?.trim(),
  }))
  const sameText = (value: string) => value.replace(/\s+/g, ' ').trim()
  const sameDate = (a: string | undefined, b: string | undefined) =>
    a === b || (a !== undefined && b !== undefined && Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b))
  const routesBySlug = Map.groupBy(routes, (route) => route.slug)
  const entriesByCanonical = Map.groupBy(sitemapEntries, (entry) => entry.canonical)
  const pageErrors = await mapConcurrent(pages, IO_CONCURRENCY, async ({ file, discovery, readFailure }) => {
    if (readFailure) throw readFailure.cause
    const errors: string[] = []
    const fail = (message: string) => errors.push(message)
    const rel = file.slice(distDir.length + 1).replace(/\\/g, '/')
    const slug = rel === 'index.html' ? 'index' : rel.slice(0, -'/index.html'.length)
    const { links, unlisted, markedSlug, modified, title, description } = discovery
    const path = publicPathFromSlug(slug)
    const canonical = absoluteUrl(site.url, path)
    const problem = (message: string) => fail(`${file}: route ${path} ${message}`)
    if (markedSlug !== slug) problem('HTML route identity disagrees with output path')
    if (links.get('canonical:')?.length !== 1 || links.get('canonical:')?.[0] !== canonical)
      problem(`canonical must be ${canonical}`)
    if (slug === '404' || unlisted) return errors
    publicSlugs.add(slug)
    const entries = routesBySlug.get(slug) ?? []
    if (entries.length !== 1) problem('must appear exactly once in site.manifest.json')
    const expectedRepresentations = {
      html: path,
      markdown: publicMarkdownPathFromSlug(slug),
      metadata: routeJsonPathFromSlug(slug),
    }
    if (links.get('alternate:text/markdown')?.[0] !== expectedRepresentations.markdown)
      problem('HTML Markdown target disagrees with route')
    if (links.get('describedby:application/json')?.[0] !== expectedRepresentations.metadata)
      problem('HTML metadata target disagrees with route')
    const metadataFile = expectedRepresentations.metadata.slice(1)
    const metadataJson = await discoveryJson(distDir, metadataFile, fail)
    const metadata = metadataJson && discoveryRoute(metadataJson, metadataFile, fail)
    if (metadataJson && metadataJson.schemaVersion !== 2) problem(`${metadataFile}: unsupported schemaVersion`)
    const htmlMetadata = { title: decodeEntities(title), description }
    for (const [label, route] of [
      ['manifest', entries[0]],
      ['metadata', metadata],
    ] as const) {
      if (!route) continue
      if (
        route.slug !== slug ||
        route.path !== path ||
        route.canonical !== canonical ||
        route.id !== `${canonical}#webpage`
      )
        problem(`${label} identity disagrees with route`)
      for (const key of ['title', 'description'] as const) {
        if (sameText(route[key]) !== sameText(htmlMetadata[key])) problem(`${label} ${key} disagrees with HTML`)
      }
      for (const key of ['html', 'markdown', 'metadata'] as const) {
        if (route.representations[key] !== expectedRepresentations[key])
          problem(`${label} ${key} representation targets another route`)
        if (!(await assetExists(distDir, expectedRepresentations[key])))
          problem(`missing route representation ${expectedRepresentations[key]}`)
      }
    }
    const listed = entriesByCanonical.get(canonical) ?? []
    if (listed.length !== 1) problem('must appear exactly once in sitemap.xml')
    const lastModified = entries[0]?.lastModified
    if (metadata && !sameDate(lastModified, metadata.lastModified))
      problem('metadata lastModified disagrees with manifest')
    if (listed.length === 1 && !sameDate(lastModified, listed[0].lastModified))
      problem('sitemap lastmod disagrees with manifest lastModified')
    if (modified !== undefined && lastModified !== undefined && !sameDate(modified, lastModified))
      problem('HTML modified date disagrees with manifest lastModified')
    const markdown = await readFile(join(distDir, routeMarkdownPathFromSlug(slug).slice(1)), 'utf8').catch(() => null)
    const alias = await readFile(join(distDir, expectedRepresentations.markdown.slice(1)), 'utf8').catch(() => null)
    if (markdown === null || alias === null || markdown !== alias)
      problem('same-path Markdown alias differs from routes Markdown')
    return errors
  })
  for (const errors of pageErrors) for (const error of errors) fail(error)
  for (const route of routes) {
    if (!publicSlugs.has(route.slug)) fail(`site.manifest.json: route ${route.path} is not a public built page`)
  }
  const publicCanonicals = new Set([...publicSlugs].map((slug) => absoluteUrl(site.url, publicPathFromSlug(slug))))
  for (const entry of sitemapEntries) {
    if (!publicCanonicals.has(entry.canonical)) fail(`sitemap.xml: route ${entry.canonical} is not a public built page`)
  }
}

// CLI entry — `bun run check`
if (import.meta.main) {
  const skipBuild = process.argv.includes('--skip-build')
  const allowBrokenLinks = process.argv.includes('--allow-broken-links')
  const launch = process.argv.includes('--launch')
  const json = process.argv.includes('--json')
  if (json) {
    if (!skipBuild) {
      const { runBuildCli } = await import('./index')
      await runBuildCli('check')
    } else {
      try {
        const report = await runChecks({ allowBrokenLinks, launch })
        printJsonResult(
          'check',
          report.errors.map((message) => ({ message, name: 'BuildError' })),
          report.warnings,
        )
        if (report.errors.length) process.exitCode = 1
      } catch (err) {
        printJsonResult('check', [diagnostic(err)], [])
        process.exitCode = 1
      }
    }
  } else {
    if (!skipBuild) {
      const buildArgs = ['bun', join(packageRoot, 'build', 'index.ts')]
      if (allowBrokenLinks) buildArgs.push('--allow-broken-links')
      if (launch) buildArgs.push('--launch')
      if (process.argv.includes('--profile')) buildArgs.push('--profile')
      const proc = Bun.spawn(buildArgs, { cwd: root, stdout: 'inherit', stderr: 'inherit' })
      const code = await proc.exited
      if (code !== 0) process.exit(code)
      console.log(launch ? 'launch check ok' : 'check ok')
      process.exit(0)
    }
    const report = await runChecks({ allowBrokenLinks, launch })
    for (const w of report.warnings) console.warn(`warn: ${w}`)
    if (report.errors.length) {
      for (const e of report.errors) console.error(`error: ${e}`)
      process.exit(1)
    }
    console.log(launch ? 'launch check ok' : 'check ok')
  }
}

// Used by the build pipeline as the final step.
export async function failOnReport(report: CheckReport, throwOnError = true, logger: BuildLogger = console) {
  for (const w of report.warnings) logger.warn(`warn: ${w}`)
  if (report.errors.length && throwOnError) {
    throw new BuildError(`Strict checks failed (${report.errors.length}):\n  - ${report.errors.join('\n  - ')}`, {
      hint: 'Fix the listed issues. --allow-broken-links skips only the broken route and link checks.',
    })
  }
}
