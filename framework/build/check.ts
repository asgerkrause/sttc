// Strict validation. Runs at the end of `bun run build` automatically (skippable with
// --allow-broken-links). Also runnable as `bun run check` for an out-of-band scan.

import { readFileSync } from 'fs'
import { readdir, readFile, stat } from 'fs/promises'
import type { BlockList } from 'net'
import { basename, join, normalize, sep } from 'path'
import { packageRoot, root } from './paths'
import { discoverSourceRoutes } from './source-files'
import { BuildError, lineOf, diagnostic, printJsonResult, type BuildErrorFrame } from './errors'
import { prepareComponents } from './components'
import { RouteGraph } from './route-graph'
import { routeSchemaExtras } from './discovery'
import { createComposer, extractAuthoredRoute, isUnlisted, staticNavigation, type ComposeInstance } from './compose'
import { indexGroups, renderIndexOverride } from './generated-routes'
import {
  contentIdentities,
  compileContentFrom,
  isPublicPost,
  loadContentCollections,
  loadCustomContentCollections,
  type ContentRoute,
} from './content'
import {
  assertUniqueImageNames,
  imageSourceRoots,
  parsePagesCmsMediaInputs,
  parsePagesCmsMediaOutputs,
  sourceOgImagePath,
  publishedImageMeta,
} from './images'
import { createBuildContext, type BuildContext, type BuildLogger } from './build-context'
import { findDistFile, requestPath } from './dist-file'
import { loadRedirects, publishedTable, readPublishedRedirects } from './redirects'
import { loadSiteConfig, localization, type BuildSiteConfig } from './site-config'
import {
  activeTokens,
  markupTokens,
  matchesAlternates,
  metadataTokens,
  readSitemap,
  translationHead,
  validNamespace,
} from './localization'
import { IO_CONCURRENCY, mapConcurrent } from './concurrency'
import { extractInlineScripts } from './extract-js'
import { decodeEntities } from './html'
import { absoluteUrl, authorsFor, buildSchemaGraph } from './seo'
import {
  blankComments,
  documentTokens,
  htmlTokens,
  readAttr,
  readAttrs,
  rootLinks,
  scriptSource,
  type HtmlToken,
} from './tags'
import {
  publicPathFromSlug,
  publicMarkdownPathFromSlug,
  routeJsonPathFromSlug,
  routeMarkdownPathFromSlug,
} from '../runtime/lib/paths.js'

export type CheckReport = { errors: string[]; warnings: string[]; frames?: BuildErrorFrame[] }

type CheckOptions = {
  allowBrokenLinks?: boolean
  launch?: boolean
  context?: BuildContext
  validatedBuildInputs?: boolean
  generated?: Set<string>
  linkSources?: Map<string, BuildErrorFrame | null>
}

export async function runChecks(opts: CheckOptions = {}): Promise<CheckReport> {
  const context = opts.context ?? createBuildContext()
  const errors: string[] = []
  const warnings: string[] = []
  const fail = (m: string) => errors.push(m)
  const warn = (m: string) => warnings.push(m)

  const site = await checkSiteJson(context.srcDir, fail)
  const expectedSite = site?.[localization] && siteSchema(site)
  const localized = !!expectedSite
  const compiled = await checkSourceContracts(context, fail, warn, !!opts.validatedBuildInputs, site)
  const drafts =
    site?.redirects || opts.launch
      ? await draftOnly(
          context,
          compiled?.filter((route) => isPublicPost(route, { localized })),
          opts.generated,
          site?.redirects ? fail : warn,
          opts.launch ? warn : undefined,
        )
      : []
  await checkSeoFiles(context.distDir, fail)
  // Keep the emitted page facts and diagnostics, then release the HTML before reading another page.
  const files = await collectBuiltFiles(context.distDir)
  const pages = scanPublicPages(
    files.publicPages,
    (page, readFailure) => ({
      readFailure,
      ...pageChecks(page, !!opts.allowBrokenLinks, site?.url, expectedSite),
      launch: opts.launch ? inspectLaunchPage(page) : undefined,
    }),
    opts.launch,
    localized,
  )
  for (const page of pages) warnings.push(...page.imageWarnings)
  const moves = await checkRedirects(
    context.distDir,
    pages,
    fail,
    site?.redirects ? context : null,
    new Set(drafts.map((route) => route.slug)),
  )
  // Standalone checks already compiled the sources. A checked build must not run loaders again.
  const posts = new Map<string, PostOwner>()
  if (localized) {
    const sources: (ContentIdentities[number] & { body?: string })[] =
      compiled ?? (await contentIdentities(context.rootDir, fail))
    for (const { collection, draft, slug, body } of sources) {
      if (collection === 'posts' && (!draft || process.env.SNZ_DEV))
        posts.set(slug, { draft, published: body === undefined ? undefined : !isUnlisted(body) })
    }
  }
  const frames = await checkBuiltFiles(
    context.distDir,
    files,
    fail,
    pages,
    moves,
    site,
    opts.linkSources,
    posts.has('404'),
  )
  await checkEmittedFiles(context.distDir, context.srcDir, fail, opts.launch ? warn : () => {}, pages)
  await checkDiscoveryArtifacts(context, site, fail, pages, posts)
  if (opts.launch) {
    await checkLaunchReadiness(context, fail, warn, pages, site)
    await checkDraftLeakage(context, fail, drafts)
  }

  return frames.length ? { errors, warnings, frames } : { errors, warnings }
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

function isComposedPublicPage(distDir: string, file: string) {
  const rel = file.slice(distDir.length).replace(/\\/g, '/').replace(/^\//, '')
  if (rel === 'index.html' || rel.startsWith('assets/')) return false
  return rel.endsWith('/index.html')
}

/** Inventory the output once. Raw HTML under assets/ still gets placeholder checks. */
async function collectBuiltFiles(distDir: string) {
  const index = join(distDir, 'index.html')
  const publicPages: string[] = []
  const extraHtml: string[] = []
  const json: string[] = []
  for (const file of await collectFilesByExtension(distDir, '.{html,json}')) {
    if (file.endsWith('.json')) json.push(file)
    else if (file === index || isComposedPublicPage(distDir, file)) publicPages.push(file)
    else extraHtml.push(file)
  }
  return { publicPages: publicPages.sort(), extraHtml: extraHtml.sort(), json }
}

type PageReadFailure = { cause: unknown }

/** One built page. Its tokens are read once and shared by every inspection. Only the launch check needs every plain tag. */
type Page = {
  file: string
  html: string
  tokens: HtmlToken[]
  /** Opening tags by lowercase name, `<script>` and `<style>` included. */
  tags: Map<string, HtmlToken[]>
  /** The opening tags before `</head>`. */
  head: Map<string, HtmlToken[]>
}

function readPage(file: string, html: string, launch: boolean, localized = false): Page {
  const tokens: HtmlToken[] = []
  const tags: Page['tags'] = new Map()
  let head = tags
  let foreignDepth = 0
  let templateDepth = 0
  const scanned = localized
    ? markupTokens(html)
    : htmlTokens(html, 0, launch ? undefined : /^(?:head|title|template|noscript)$/i)
  for (const token of scanned) {
    tokens.push(token)
    const name = token.name.toLowerCase()
    if (!token.selfClosing && (name === 'svg' || (localized && name === 'math')))
      foreignDepth = Math.max(0, foreignDepth + (token.kind === 'open' ? 1 : -1))
    if (localized && name === 'template' && !token.selfClosing && !('foreign' in token && token.foreign))
      templateDepth = Math.max(0, templateDepth + (token.kind === 'open' ? 1 : -1))
    if (token.kind === 'open' || token.kind === 'raw') {
      if (name === 'title' && (foreignDepth || templateDepth)) continue
      // Language examples in templates are inert. Body noscript links can
      // still load resources even though they are outside the discovery head.
      if (templateDepth && name === 'link' && readAttr(token.attrs, 'hreflang') !== undefined) continue
      const named = tags.get(name)
      if (named) named.push(token)
      else tags.set(name, [token])
    } else if (head === tags && token.kind === 'close' && name === 'head')
      head = new Map([...tags].map(([name, named]) => [name, [...named]]))
  }
  return { file, html, tokens, tags, head }
}

function openTags(tags: Page['tags'], ...names: string[]) {
  return names.flatMap((name) => tags.get(name) ?? [])
}

/** An attribute value with its entities decoded. */
function attrOf(token: HtmlToken, name: string) {
  const value = readAttr(token.attrs, name)
  return value === undefined ? undefined : decodeEntities(value)
}

// Read each small HTML file synchronously to avoid thread dispatch overhead.
function scanPublicPages<T>(
  files: string[],
  inspect: (page: Page, readFailure?: PageReadFailure) => T,
  launch = false,
  localized = false,
) {
  return files.map((file) => {
    let html: string
    try {
      html = readFileSync(file, 'utf8')
    } catch (cause) {
      return inspect(readPage(file, '', launch), { cause })
    }
    // Bun regex captures can share the entire input's backing store. Detach the compact facts.
    return structuredClone(inspect(readPage(file, html, launch, localized)))
  })
}

async function checkSeoFiles(distDir: string, fail: (m: string) => void) {
  const robots = await readFile(join(distDir, 'robots.txt'), 'utf8').catch(() => null)
  if (!robots) fail('missing dist/robots.txt')
  else if (!robots.includes('Sitemap:')) fail('robots.txt missing Sitemap line')

  const sitemap = await readFile(join(distDir, 'sitemap.xml'), 'utf8').catch(() => null)
  if (!sitemap) fail('missing dist/sitemap.xml')
  else if (!sitemap.includes('<urlset')) fail('sitemap.xml invalid')
}

/** The dist file for a site path. Refs are percent-encoded (my%20doc.pdf); files on disk keep their spaces. */
function distPath(distDir: string, ref: string) {
  let path = ref
  try {
    path = decodeURIComponent(ref)
  } catch {
    // A lone % is part of the file name.
  }
  // An absolute path cannot be normalized above its root, so dot segments never step outside dist.
  return join(distDir, normalize(`/${path}`))
}

/** Synchronous for the scans of all JSON, CSS and JS files. Most are one small file per route; the few others share the loop. */
function readText(path: string) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

async function isFile(path: string) {
  return stat(path).then(
    (entry) => entry.isFile(),
    () => false,
  )
}

/** A link resolves to a file, or to a folder with an index page. */
async function linkExists(distDir: string, href: string) {
  const path = distPath(distDir, href)
  return (!href.endsWith('/') && (await isFile(path))) || isFile(join(path, 'index.html'))
}

/** Turns an absolute or protocol-relative URL on the site's own host into a path. Any other value stays as it is. */
function siteRelative(value: string, siteUrl?: string) {
  const origin = value.match(/^(?:https?:)?\/\/[^/?#]*/i)?.[0]
  if (!origin || !siteUrl || URL.parse(origin, siteUrl)?.host !== URL.parse(siteUrl)?.host) return value
  return value.slice(origin.length)
}

const ASSET_FOLDER = '/assets/(?:images|videos|files)/'
// Parentheses belong to a URL only in pairs, so url(...) and Markdown links end where they should.
const URL_TEXT = '(?:[^"\'`\\s<>()\\\\]+|\\([^"\'`\\s<>()\\\\]*\\))+'
// An absolute URL is one match, so its path is never mistaken for a path on this site.
const ASSET_REF_RE = new RegExp(`(?:https?:)?//${URL_TEXT}|${ASSET_FOLDER}${URL_TEXT}`, 'g')
const ASSET_PATH_RE = new RegExp(`^${ASSET_FOLDER}[^{}]+$`)
const CSS_QUOTED_URL_RE = /url\(\s*(["'])(.*?)\1\s*\)/gis
// As in a browser: white space ends a URL, a comma at its end too, and a comma outside parentheses ends its descriptors.
const SRCSET_URL_RE = /([^\t\n\f\r ,][^\t\n\f\r ]*)(?:(?<=,)|(?:[^,(]|\([^)]*(?:\)|$))*)/g
const ASSET_VALUE_RE = new RegExp(`^${ASSET_FOLDER}[^"\`\\s<>{}\\\\]+$`)

/** Takes a page with its comments blanked: what stands in a comment is not live. */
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

function imageSizeWarnings({ file, html, tags }: Page) {
  const warnings: string[] = []
  for (const img of openTags(tags, 'img')) {
    const sizes = attrOf(img, 'sizes')
    if (!sizes || !attrOf(img, 'srcset')?.trim() || /[a-z]\(/i.test(sizes)) continue
    if (/(?:^|[,)])\s*(?:\d*\.?\d+%|[1-9]\d*|-\d*\.?\d+[a-z]+)\s*(?:,|$)/i.test(sizes)) {
      warnings.push(
        `${prettyFileLine(file, html, img.index)}: image ${attrOf(img, 'src') ?? ''} sizes="${sizes}" needs a nonnegative CSS length.\n  hint: Match the displayed width, e.g. sizes="(max-width: 640px) 100vw, 640px".`,
      )
    }
  }
  return warnings
}

function inspectBuiltPage(
  { file, html, tokens, tags }: Page,
  allowBrokenLinks: boolean,
  siteUrl?: string,
  localized = false,
) {
  const errors: string[] = []
  if (!html) return { file, errors: [`missing ${file}`], assets: [], links: [], direct: [] }
  const scripts =
    localized && (tags.has('template') || tags.has('noscript'))
      ? [...activeTokens(tokens)].filter((token) => token.kind === 'raw' && token.name === 'script')
      : openTags(tags, 'script')
  const blocks = scripts.filter((token) => attrOf(token, 'type') === 'application/ld+json')
  if (blocks.length === 0) errors.push(`${file}: no application/ld+json`)
  for (const { body } of blocks) {
    try {
      const data = JSON.parse(body)
      if (!data['@context']) errors.push(`${file}: JSON-LD missing @context`)
    } catch {
      errors.push(`${file}: invalid JSON-LD`)
    }
  }
  const comments = tokens.values().filter((token) => token.kind === 'comment' && html.startsWith('<!--', token.index))
  errors.push(...placeholderErrors(file, blankComments(html, comments)))
  const links = allowBrokenLinks ? [] : openTags(tags, 'a', 'area').flatMap(rootLinks)
  const direct = allowBrokenLinks ? [] : openTags(tags, 'link').flatMap(rootLinks)
  return { file, errors, assets: pageAssetRefs(tokens, siteUrl), links, direct }
}

function pageChecks(page: Page, allowBrokenLinks: boolean, siteUrl?: string, expectedSite?: SiteSchema) {
  return {
    ...inspectBuiltPage(page, allowBrokenLinks, siteUrl, !!expectedSite),
    imageWarnings: imageSizeWarnings(page),
    emitted: inspectEmittedPage(page),
    discovery: readDiscoveryHead(page, expectedSite),
  }
}

// Reuse the last successful cross-page checks only while all their inputs agree.
export function checkPageEdit(file: string, before: string, after: string, siteUrl: string) {
  const facts = (html: string) => pageChecks(readPage(file, html, false), false, siteUrl)
  const next = facts(after)
  if (!Bun.deepEquals(facts(before), next)) return
  return { errors: next.errors, warnings: next.imageWarnings }
}

function builtSlug(distDir: string, file: string) {
  const rel = file.slice(distDir.length + 1).replace(/\\/g, '/')
  return rel === 'index.html' ? 'index' : rel.slice(0, -'/index.html'.length)
}

// Without source context a standalone output scan can still validate every edge against emitted HTML.
async function checkRedirects(
  distDir: string,
  pages: { file: string; discovery: { unlisted: boolean } }[],
  fail: (message: string) => void,
  project?: BuildContext | null,
  drafts?: Set<string>,
) {
  const moves = new Set<string>()
  try {
    const raw = await publishedTable(distDir)
    if (raw === undefined && !project) return moves
    if (project === null || raw === undefined) {
      fail(`${project ? 'missing' : 'unexpected'} dist/redirects.json\n  hint: Rebuild after changing src/site.json.`)
      return moves
    }
    const routes = pages.map(({ file, discovery }) => {
      const slug = builtSlug(distDir, file)
      return { slug, unlisted: discovery.unlisted || drafts?.has(slug) }
    })
    const rules = readPublishedRedirects(raw, routes)
    if (project && raw !== JSON.stringify(await loadRedirects(project.rootDir, routes))) {
      fail('stale dist/redirects.json\n  hint: Rebuild from vercel.json.')
      return moves
    }
    // Match server precedence: /docs.html wins over /docs/index.html, even for /docs/.
    const resolve = (path: string) => findDistFile(distDir, requestPath(new Request('http://localhost' + path)))
    const conflicts = await mapConcurrent(rules, IO_CONCURRENCY, async ({ source, destination }) => {
      if (await resolve(source)) return source
      if ((await resolve(destination))?.path !== destination + 'index.html') return destination
    })
    for (const path of conflicts) {
      if (path) fail(`dist/redirects.json: conflicting file at ${path}\n  hint: Remove the shadowing file and rebuild.`)
    }
    if (conflicts.some(Boolean)) return moves
    for (const { source } of rules) {
      moves.add(source)
      moves.add(source.slice(0, -1))
    }
  } catch (error) {
    fail(error instanceof BuildError ? error.toPretty() : 'Cannot validate dist/redirects.json. Rebuild the site.')
  }
  return moves
}

export async function checkBuiltOutput(distDir: string, fail: (m: string) => void, allowBrokenLinks: boolean) {
  const files = await collectBuiltFiles(distDir)
  const pages = scanPublicPages(files.publicPages, (page) => pageChecks(page, allowBrokenLinks))
  const moves = await checkRedirects(distDir, pages, fail)
  await checkBuiltFiles(distDir, files, fail, pages, moves)
}

async function checkBuiltFiles(
  distDir: string,
  { extraHtml, json }: Awaited<ReturnType<typeof collectBuiltFiles>>,
  fail: (m: string) => void,
  pages: ReturnType<typeof inspectBuiltPage>[],
  moves: Set<string>,
  site?: BuildSiteConfig,
  linkSources?: Map<string, BuildErrorFrame | null>,
  errorPost = false,
) {
  const siteUrl = site?.url
  if (!(await isFile(join(distDir, '404.html')))) {
    fail('missing dist/404.html\n  hint: Add src/pages/404.html. Hosts serve dist/404.html for unmatched paths.')
  }

  const assetOwners = new Map<string, string>()
  const linkOwners = new Map<string, string>()
  for (const { file, errors, assets, links, direct } of pages) {
    for (const error of errors) fail(error)
    for (const ref of assets) if (!assetOwners.has(ref)) assetOwners.set(ref, file)
    for (const href of [...links.filter((path) => !moves.has(path)), ...direct]) {
      // A repeated target can also come from data or generated markup with no source mark.
      if (linkOwners.has(href) || moves.has(href)) linkSources?.delete(href)
      if (!linkOwners.has(href)) linkOwners.set(href, file)
    }
  }

  // Raw public files receive placeholder checks. The host’s 404 copy must also stay outside translation groups.
  const extraResults = await mapConcurrent(extraHtml, IO_CONCURRENCY, async (file) => {
    const html = await readFile(file, 'utf8').catch(() => null)
    if (!html)
      return site?.[localization] && file === join(distDir, '404.html')
        ? [file + ': empty or unreadable localized error page']
        : []
    const errors = placeholderErrors(file, blankComments(html))
    if (file !== join(distDir, '404.html')) return errors
    const head = translationHead(html, !!site?.[localization])
    if (!matchesAlternates([], head.alternates))
      errors.push(`${file}: route /404/ hreflang links are not allowed on the error page`)
    const language = site?.[localization]?.forPath('/404/')
    if (site && language) {
      const discovery = readDiscoveryHead(
        readPage(file, html, false, true),
        siteSchema(site),
        absoluteUrl(site.url, '/404.html'),
      )
      const actual = discovery.language
      const canonical = absoluteUrl(site.url, '/404/')
      if (errorPost && actual?.graph.get(canonical + '#article')?.inLanguage !== language.locale)
        errors.push(file + ': HTML JSON-LD #article requires inLanguage ' + language.locale)
      if (
        actual?.lang !== language.locale ||
        actual.og !== language.ogLocale ||
        !matchesPage(
          actual.graph.get(canonical + '#webpage'),
          language.locale,
          discovery,
          errorPost ? actual.modified : undefined,
        )
      )
        errors.push(
          `${file}: expected HTML lang and connected WebPage inLanguage ${language.locale} and og:locale ${language.ogLocale}`,
        )
    }
    return errors
  })
  for (const errors of extraResults) {
    for (const error of errors) fail(error)
  }

  const otherFiles = [
    ...json,
    ...(await collectFilesByExtension(join(distDir, 'assets'), '.css')),
    ...(await collectFilesByExtension(join(distDir, 'assets'), '.js')),
  ].sort()
  const otherRefs = otherFiles.map((file) => {
    const text = readText(file) ?? ''
    if (file.endsWith('.json')) return { file, refs: jsonAssetRefs(text, siteUrl, file === join(distDir, 'feed.json')) }
    return { file, refs: (file.endsWith('.css') ? cssAssetRefs : extractBuiltPublicAssetRefs)(text, siteUrl) }
  })
  for (const { file, refs } of otherRefs) {
    for (const ref of refs) if (!assetOwners.has(ref)) assetOwners.set(ref, file)
  }

  const assetErrors = await mapConcurrent([...assetOwners], IO_CONCURRENCY, async ([ref, file]) => {
    for (const path of assetCandidates(ref)) if (await builtAssetExists(distDir, path)) return null
    return `${file}: missing public asset ${ref}\n  hint: ${missingPublicAssetHint(ref)}`
  })
  for (const error of assetErrors.filter((value): value is string => !!value).sort()) fail(error)

  const missing = await mapConcurrent([...linkOwners.keys()], IO_CONCURRENCY, async (href) =>
    (await linkExists(distDir, href)) ? null : href,
  )
  const frames: BuildErrorFrame[] = []
  const errors: string[] = []
  for (const href of missing) {
    if (!href) continue
    const origin = linkSources?.get(href)
    if (origin) frames.push(origin)
    const kind = /^\/(?:assets|media|lib)\//.test(href)
      ? 'asset'
      : /\.(?:html|json|md|txt)$/.test(href)
        ? 'link'
        : 'route'
    errors.push(`${linkOwners.get(href)}: broken ${kind} ${href}`)
  }
  for (const error of errors.sort()) fail(error)
  return frames
}

/** Try the literal name first, then paths ending before punctuation or trailing prose. */
export function assetCandidates(ref: string) {
  const shorter = [/(?:[.,;:)']|'s)+$/, /(?<!\/)[.,;:]*[)'].*$/].map((rest) => ref.replace(rest, ''))
  return new Set([ref, ...shorter])
}

/** Public asset paths in CSS, JavaScript, or other text. An absolute URL counts only on the site's own origin. */
export function extractBuiltPublicAssetRefs(text: string, siteUrl?: string) {
  const refs = new Set<string>()
  for (const [match] of text.matchAll(ASSET_REF_RE)) {
    const ref = siteRelative(match, siteUrl)
      .replace(/[.,;:]+$/, '')
      .replace(/[?#].*$/, '')
    if (!ASSET_PATH_RE.test(ref)) continue
    refs.add(ref)
  }
  return [...refs].sort()
}

/** Like extractBuiltPublicAssetRefs, but a value that is one path keeps the characters that would end it in text. */
export function valueAssetRefs(value: string, siteUrl?: string) {
  if (!value.includes('/assets/')) return []
  const ref = siteRelative(value, siteUrl)
  return ASSET_VALUE_RE.test(ref) ? [ref.replace(/[?#].*$/, '')] : extractBuiltPublicAssetRefs(value, siteUrl)
}

/** Like extractBuiltPublicAssetRefs, but only its own quote ends a quoted `url(...)`. */
function cssAssetRefs(css: string, siteUrl?: string) {
  const quoted = [...css.matchAll(CSS_QUOTED_URL_RE)].flatMap((match) => valueAssetRefs(match[2] ?? '', siteUrl))
  return [...quoted, ...extractBuiltPublicAssetRefs(css.replace(CSS_QUOTED_URL_RE, ''), siteUrl)]
}

function jsonAssetRefs(json: string, siteUrl?: string, feed = false) {
  if (!json.includes('/assets/')) return []
  const refs: string[] = []
  try {
    JSON.parse(json, (key, value: unknown) => {
      refs.push(...valueAssetRefs(key, siteUrl))
      // Feed text is prose. The post's page has the same references as elements.
      if (typeof value === 'string' && !(feed && key === 'content_text')) refs.push(...valueAssetRefs(value, siteUrl))
      return value
    })
    return refs
  } catch {
    return extractBuiltPublicAssetRefs(json, siteUrl)
  }
}

function srcsetUrls(value: string) {
  return [...value.matchAll(SRCSET_URL_RE)].map(([, url = '']) => {
    let end = url.length
    while (url[end - 1] === ',') end--
    return url.slice(0, end)
  })
}

/** References in one raw attribute. Only literal boundary whitespace is trimmed. */
export function attrAssetRefs(name: string, source: string, siteUrl?: string) {
  const value = decodeEntities(source.trim())
  if (!value.includes('/assets/')) return []
  if (name === 'style') return cssAssetRefs(value, siteUrl)
  if (!name.endsWith('srcset')) return valueAssetRefs(value, siteUrl)
  return srcsetUrls(value).flatMap((url) => valueAssetRefs(url, siteUrl))
}

/** References in attributes, scripts, and styles. Comments and visible text hold none. */
function pageAssetRefs(tokens: HtmlToken[], siteUrl?: string) {
  const refs = new Set<string>()
  const add = (found: string[]) => {
    for (const ref of found) refs.add(ref)
  }
  for (const { name, attrs, body } of tokens) {
    // Most tags cannot hold a reference. An entity may hide one.
    if (attrs && /\/assets\/|&/.test(attrs))
      for (const [name, value] of readAttrs(attrs)) add(attrAssetRefs(name, value, siteUrl))
    if (!body.includes('/assets/')) continue
    if (name.toLowerCase() === 'style') add(cssAssetRefs(body, siteUrl))
    else add(jsonAssetRefs(body, siteUrl)) // Reads a script that is not JSON as text.
  }
  return [...refs].sort()
}

async function builtAssetExists(distDir: string, ref: string) {
  return stat(distPath(distDir, ref))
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
    return await loadSiteConfig(join(srcDir, 'site.json'))
  } catch (error) {
    if (error instanceof BuildError) fail(error.toPretty())
    else fail(error instanceof Error ? error.message : String(error))
    return undefined
  }
}

async function checkSourceContracts(
  context: BuildContext,
  fail: (m: string) => void,
  warn: (m: string) => void,
  validatedBuildInputs: boolean,
  site?: BuildSiteConfig,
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

  let contentRoutes: ContentRoute[] | undefined
  const authored = validatedBuildInputs ? [] : await discoverSourceRoutes({ srcDir: context.srcDir })
  if (!validatedBuildInputs) {
    const routeSlugs = new Map(authored.map((route) => [route.slug, route.sourceRel]))
    contentRoutes = await compileContentFrom({
      rootDir: context.rootDir,
      srcDir: context.srcDir,
      siteUrl: site?.url,
      localized: !!site?.[localization],
    }).catch((err) => {
      fail(err instanceof Error ? err.message : String(err))
      return []
    })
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
  // An old dist can still contain a deleted translation or a post since moved to draft.
  // Reuse the content already compiled for this check, including the inputs to generated indexes.
  const languages = site?.[localization]
  if (site && languages && contentRoutes) {
    try {
      const assigned = (slug: string) => languages.hasPath(publicPathFromSlug(slug))
      const owners = await mapConcurrent(authored, IO_CONCURRENCY, async ({ slug, sourceRel: file, sourcePath }) => {
        if (!assigned(slug)) return { slug, unlisted: false }
        const source = await readFile(sourcePath, 'utf8')
        const { body, data } = await extractAuthoredRoute(source, { file, projectRoot: context.rootDir })
        return { slug, unlisted: isUnlisted(body, { site, ...data }, file) }
      })
      for (const route of contentRoutes)
        if (!route.draft) owners.push({ slug: route.slug, unlisted: isUnlisted(route.body) })
      const posts = contentRoutes.filter((route) => isPublicPost(route, { localized: true }))
      if (posts.length) {
        const { indexSlug, byTag } = indexGroups(posts, customCollections.find((c) => c.name === 'posts')?.route)
        const index = async (slug: string, items: ContentRoute[], tag?: string) => {
          const source = assigned(slug) && (await renderIndexOverride(context.srcDir, slug, items, tag))
          owners.push({ slug, unlisted: !!source && isUnlisted(source) })
        }
        if (indexSlug) await index(indexSlug, posts)
        if (byTag.size) owners.push({ slug: 'tags', unlisted: false })
        for (const [tag, group] of byTag) await index('tags/' + tag, group.posts, group.label)
      }
      languages.validate(owners)
    } catch (error) {
      if (!(error instanceof BuildError)) throw error
      fail(error.toPretty())
    }
  }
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
  return contentRoutes
}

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
    for (const code of extractInlineScripts(raw).scripts) {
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

function inspectEmittedPage({ file, html, tags, tokens }: Page) {
  const messages: { kind: 'error' | 'warning'; message: string }[] = []
  const fail = (message: string) => messages.push({ kind: 'error', message })
  const warn = (message: string) => messages.push({ kind: 'warning', message })
  if (html.includes('/__snz/hmr')) {
    fail(
      `${file}: HMR client leaked into production HTML\n  hint: HMR is injected only by the dev server. Rebuild without the dev injector.`,
    )
  }

  const stylesheets = openTags(tags, 'link').filter(
    (link) =>
      attrOf(link, 'rel')?.toLowerCase() === 'stylesheet' &&
      attrOf(link, 'data-snz-route-css') === undefined &&
      attrOf(link, 'media')?.toLowerCase() !== 'print' &&
      attrOf(link, 'href'),
  )
  if (stylesheets.length > 2) {
    warn(
      `${file}: ${stylesheets.length} render-blocking stylesheets\n  hint: Keep project CSS and component CSS as the only head stylesheets. Route CSS may use data-snz-route-css.`,
    )
  }

  for (const script of activeTokens(tokens)) {
    const name = script.name.toLowerCase()
    if (script.kind === 'close' && name === 'head') break
    if (name !== 'script' || (script.kind !== 'raw' && script.kind !== 'open')) continue
    const src = scriptSource(script.attrs)
    if (!src) continue
    if (src === '/router.js') {
      fail(`${file}: unhashed /router.js\n  hint: The build should emit /assets/js/router.[hash].js.`)
    }
    const deferred =
      attrOf(script, 'type')?.toLowerCase() === 'module' ||
      attrOf(script, 'defer') !== undefined ||
      attrOf(script, 'async') !== undefined
    if (!deferred) {
      warn(
        `${prettyFileLine(file, html, script.index)}: render-blocking script ${src}\n  hint: Use type="module", defer, or async for head scripts.`,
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
  const files = await collectBuiltFiles(distDir)
  const pages = scanPublicPages(files.publicPages, (page) => ({ emitted: inspectEmittedPage(page) }))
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

export function vercelDefaults(): [keyof VercelConfig, unknown, string][] {
  return [
    ['framework', null, 'null'],
    ['installCommand', 'bun install', '"bun install"'],
    ['buildCommand', 'bun run build', '"bun run build"'],
    ['devCommand', 'bun run dev', '"bun run dev"'],
    ['outputDirectory', 'dist', '"dist"'],
    ['bunVersion', '1.x', '"1.x"'],
    ['cleanUrls', true, 'true'],
    ['trailingSlash', true, 'true'],
  ]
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

  for (const [key, value, label] of vercelDefaults()) {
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
  return decodeEntities(value).replace(/\s+/g, ' ').trim()
}

/** Source text of a <title>. */
function titleText({ html, tokens }: Page, title: HtmlToken) {
  return html.slice(title.end, tokens[tokens.indexOf(title) + 1]?.index)
}

/** A link's text with the alt and aria-label of what it contains, or undefined when it never closes. */
function linkContent({ html, tokens }: Page, index: number) {
  let content = ''
  let at = tokens[index]?.end ?? 0
  for (let token = tokens[++index]; token; token = tokens[++index]) {
    content += ` ${html.slice(at, token.index)}`
    at = token.end
    if (token.kind === 'close' && token.name.toLowerCase() === 'a') return htmlText(content)
    if (token.kind === 'open')
      content += ` ${readAttr(token.attrs, 'aria-label') || readAttr(token.attrs, 'alt') || ''}`
  }
  return undefined
}

function prettyFileLine(file: string, html: string, index: number) {
  return `${file}:${lineOf(html, index)}`
}

function weakDescription(description: string) {
  const text = description.trim()
  return !text || text.length < 50 || /^(\.\.\.|todo|tbd|description|home page\.?|page\.?|coming soon\.?)$/i.test(text)
}

function inspectLaunchPage(page: Page) {
  const { file, html, tokens, tags, head } = page
  const errors: string[] = []
  const warnings: string[] = []
  if (!html) return { errors, warnings, title: '', desc: '', privateUrl: undefined }

  const titles = openTags(head, 'title').map((title) => htmlText(titleText(page, title)))
  if (titles.length === 0 || !titles[0])
    errors.push(`${file}: missing page title\n  hint: Set a specific title on the route head's <SEO /> directive.`)
  if (titles.length > 1) errors.push(`${file}: multiple page titles\n  hint: Keep one <SEO /> entry per route.`)

  const descriptions = openTags(tags, 'meta')
    .filter((meta) => attrOf(meta, 'name')?.toLowerCase() === 'description')
    .map((meta) => attrOf(meta, 'content') ?? '')
  if (descriptions.length === 0)
    errors.push(
      `${file}: missing meta description\n  hint: Add <SEO description="Specific 50–160 character summary" />.`,
    )
  if (descriptions.length > 1) errors.push(`${file}: multiple meta descriptions\n  hint: Keep one route description.`)
  if (descriptions[0] === '...' || descriptions[0] === 'TODO')
    errors.push(
      `${file}: scaffold meta description "${descriptions[0]}"\n  hint: Replace the placeholder in the route SEO or content description before launch.`,
    )
  else if (descriptions[0] !== undefined && weakDescription(descriptions[0]))
    warnings.push(
      `${file}: weak meta description\n  hint: Use a specific 50–160 character summary; do not ship placeholders.`,
    )

  const h1s = openTags(tags, 'h1')
  if (h1s.length === 0) errors.push(`${file}: missing H1\n  hint: Add one visible <h1> that names the page.`)
  if (h1s.length > 1)
    errors.push(`${file}: multiple H1s\n  hint: Keep one primary <h1>; demote section headings to <h2>.`)

  for (const img of openTags(tags, 'img')) {
    if (attrOf(img, 'alt') === undefined)
      errors.push(
        `${prettyFileLine(file, html, img.index)}: image missing alt\n  hint: Add descriptive alt text, or alt="" for decorative images.`,
      )
  }

  const ids = new Map<string, number>()
  let templateDepth = 0
  for (const [index, link] of tokens.entries()) {
    const name = link.name.toLowerCase()
    if (link.kind === 'close' && name === 'template') templateDepth = Math.max(0, templateDepth - 1)
    if (link.kind !== 'open' && link.kind !== 'raw') continue
    const id = templateDepth ? undefined : attrOf(link, 'id')
    if (id) {
      const first = ids.get(id)
      if (first === undefined) ids.set(id, link.index)
      else
        warnings.push(
          `${prettyFileLine(file, html, link.index)}: duplicate id "${id}" (first on line ${lineOf(html, first)})\n  hint: Choose distinct IDs for sections and headings. A heading without an ID gets one from its text.`,
        )
    }
    if (name === 'template' && !link.selfClosing) templateDepth++
    if (name !== 'a') continue
    const text = linkContent(page, index)?.toLowerCase()
    if (text === undefined) continue
    const aria = attrOf(link, 'aria-label')?.trim()
    const title = attrOf(link, 'title')?.trim()
    const accessible = aria || text || title
    if (!accessible)
      errors.push(
        `${prettyFileLine(file, html, link.index)}: link has no accessible name\n  hint: Add visible text or aria-label for icon-only links.`,
      )
    if (/^(click here|read more|learn more|more|here)$/i.test(text) && !aria)
      warnings.push(
        `${prettyFileLine(file, html, link.index)}: vague link text "${text}"\n  hint: Make link text specific, or add aria-label with context.`,
      )
  }
  return {
    errors,
    warnings,
    title: titles[0] ?? '',
    desc: descriptions[0] ?? '',
    privateUrl: privateOutputUrl(file, html) ?? privateAttrUrl(page),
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
  const url = URL.parse(typeof site.url === 'string' ? site.url : '')
  if (url?.protocol !== 'https:' || isPrivateHost(url.hostname) || /(?:^|\.)example\.com\.?$/.test(url.hostname)) {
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
    blankComments(await readFile(file, 'utf8').catch(() => '')).match(/<SEO\b[^>]*\stitle=["']([^"']*)["']/)?.[1]
  const indexTitle = await seoTitle(join(context.srcDir, 'pages', 'index.html'))
  if (indexTitle && indexTitle === (await seoTitle(join(starter, 'pages', 'index.html')))) {
    fail(
      `src/pages/index.html: launch title is the starter's placeholder "${indexTitle}"\n  hint: Give the home page its own title.`,
    )
  }
}

let privateAddresses: BlockList | undefined

function privateAddressList() {
  const list = new (process.getBuiltinModule('net').BlockList)()
  list.addAddress('0.0.0.0')
  list.addSubnet('10.0.0.0', 8)
  list.addSubnet('127.0.0.0', 8)
  list.addSubnet('169.254.0.0', 16)
  list.addSubnet('172.16.0.0', 12)
  list.addSubnet('192.168.0.0', 16)
  list.addAddress('::1', 'ipv6')
  list.addSubnet('fc00::', 7, 'ipv6')
  list.addSubnet('fe80::', 10, 'ipv6')
  return list
}

/** Takes the hostname of a parsed URL, so an address is already in its standard form. */
function isPrivateHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$|\.$/g, '')
  // Only the launch check gets here, and no other build should wait for `net` to load.
  const version = process.getBuiltinModule('net').isIP(host)
  if (version) return (privateAddresses ??= privateAddressList()).check(host, version === 6 ? 'ipv6' : 'ipv4')
  return /(?:^|\.)localhost$|\.local$/.test(host)
}

const URL_HOST_RE = /https?:\/\/(?:[^\s"'<>/@]*@)?(\[[\da-f:.]+\]|[\p{L}\p{M}\p{N}._%-]+)/giu

function privateUrlError(file: string, text: string, index: number) {
  return `${prettyFileLine(file, text, index)}: private URL in output\n  hint: Replace localhost/private URLs with production URLs before launch.`
}

function privateOutputUrl(file: string, text: string) {
  for (const match of text.matchAll(URL_HOST_RE)) {
    const host = match[1] ?? ''
    // A `%` can spell a letter of the host, or a `/` after it in an encoded address.
    const url = URL.parse(`http://${host}`) ?? URL.parse(`http://${host.replace(/%.*/, '')}`)
    if (!url || !isPrivateHost(url.hostname)) continue
    return privateUrlError(file, text, match.index)
  }
}

/** Attributes that hold a URL, and the tags they do so on. Elsewhere, as on a custom element, they may be prose. */
const URL_ATTRS = new Map([
  ['href', /^/],
  ['xlink:href', /^/],
  ['src', /^(?:audio|embed|frame|iframe|img|input|script|source|track|video)$/i],
  ['srcset', /^(?:img|source)$/i],
  ['imagesrcset', /^link$/i],
  ['poster', /^video$/i],
  ['data', /^object$/i],
  ['action', /^form$/i],
  ['formaction', /^(?:button|input)$/i],
  ['ping', /^(?:a|area)$/i],
  ['cite', /^(?:blockquote|del|ins|q)$/i],
  ['longdesc', /^(?:frame|iframe|img)$/i],
  ['background', /^(?:body|table|tbody|td|tfoot|th|thead|tr)$/i],
])

/** Finds what the text search cannot: a URL without a scheme, or one spelled with entities. */
function privateAttrUrl({ file, html, tokens }: Page) {
  for (const { name: tag, attrs, index } of tokens) {
    if (!attrs) continue
    for (const [name, source] of readAttrs(attrs)) {
      if (!URL_ATTRS.get(name)?.test(tag)) continue
      const value = decodeEntities(source)
      const urls = name.endsWith('srcset') ? srcsetUrls(value) : name === 'ping' ? value.split(/[\t\n\f\r ]+/) : [value]
      for (const url of urls) {
        const { protocol, hostname } = URL.parse(url, 'https://public.invalid') ?? {}
        if (hostname && /^https?:$/.test(protocol ?? '') && isPrivateHost(hostname))
          return privateUrlError(file, html, index)
      }
    }
  }
}

type ContentIdentities = Awaited<ReturnType<typeof contentIdentities>>
type PostOwner = { draft: boolean; published: boolean | undefined }

// SEO begins the route block. Include the shell suffix so even unmarked
// draft markup after the last SEO tag invalidates an otherwise exact match.
function routeHeadTail(html: string) {
  let start: number | undefined
  for (const token of documentTokens(htmlTokens(html))) {
    if (token.kind === 'close' && token.name.toLowerCase() === 'head')
      return start === undefined ? undefined : html.slice(start, token.index)
    if (start === undefined && readAttr(token.attrs, 'data-snz-head') !== undefined) start = token.index
  }
}

// Unlisted indexes have no discovery JSON. Recompose only disputed overrides
// from the already loaded posts: an old dev draft can also carry noindex.
async function matchesUnlistedIndex(context: BuildContext, page: Page, source: string, slug: string) {
  const { html } = page
  for (const path of [routeJsonPathFromSlug(slug), routeMarkdownPathFromSlug(slug), publicMarkdownPathFromSlug(slug)])
    if (await isFile(join(context.distDir, path))) return false
  const [open, close, ...rest] = [...activeTokens(page.tokens)].filter((token) => token.name.toLowerCase() === 'main')
  if (open?.kind !== 'open' || close?.kind !== 'close' || rest.length) return false
  const { templates, schemas, scripts, data } = await prepareComponents(context.componentsDir, context.rootDir)
  const instances: ComposeInstance[] = []
  const composer = createComposer(
    templates,
    schemas,
    publishedImageMeta(context.rootDir, context.distDir),
    (instance) => instances.push(instance),
    new Set(scripts.keys()),
    data,
    { siteFile: context.siteFile },
  )
  const graph = new RouteGraph({ composer, instancesFor: () => instances })
  await graph.compose({ slug, kind: 'generated', source: 'generated:' + slug }, source, { schemas: ['CollectionPage'] })
  const [record] = graph.records()
  if (!record?.unlisted) return false
  const site = await loadSiteConfig(context.siteFile)
  const { extraJsonLd } = routeSchemaExtras(record, schemas, undefined, site)
  // Breadcrumbs use the public ancestor titles from this stage.
  const manifest = discoveryJson(context.distDir, 'site.manifest.json', () => {})
  if (!Array.isArray(manifest?.routes)) return false
  const titles = Object.fromEntries(
    manifest.routes.flatMap((route: unknown) =>
      jsonObject(route) && typeof route.slug === 'string' && typeof route.title === 'string'
        ? [[route.slug, route.title]]
        : [],
    ),
  )
  const { renderRoute, publishedShellHead } = await import('./index')
  const shellHead = await publishedShellHead(context, composer, site.runtime === 'none', record.locale)
  if (!shellHead) return false
  const { top, body } = renderRoute(shellHead, record, site, extraJsonLd, titles)
  const expected = routeHeadTail(top)
  if (!expected || routeHeadTail(html) !== expected) return false
  const rendered =
    site.runtime === 'none' || record.locale
      ? staticNavigation(body, new URL(publicPathFromSlug(slug), site.url), record.locale ? html : undefined)
      : body
  return html.slice(open.end, close.index).trim() === rendered
}

async function generatedOwners(
  context: BuildContext,
  posts: ContentRoute[],
  drafts: ContentIdentities,
  report: (message: string) => void,
) {
  const owners = new Set<string>()
  if (!posts.length) return owners
  const collection = (await loadContentCollections(context.rootDir)).find((c) => c.name === 'posts')
  const { indexSlug, byTag } = indexGroups(posts, collection?.route)
  for (const slug of new Set(drafts.map((route) => route.slug))) {
    const group = slug.startsWith('tags/') ? byTag.get(slug.slice(5)) : undefined
    if (slug !== indexSlug && !group && !(slug === 'tags' && byTag.size)) continue
    const file = join(context.distDir, publicPathFromSlug(slug), 'index.html')
    const html = readText(file)
    if (!html) continue
    const page = readPage(file, html, true)
    const actual = readDiscoveryHead(page)
    if (actual.markedSlug !== slug) continue
    if (!actual.unlisted) {
      const metadata = discoveryJson(context.distDir, routeJsonPathFromSlug(slug).slice(1), report)
      if (Array.isArray(metadata?.schemas) && metadata.schemas[0] === 'CollectionPage') owners.add(slug)
      continue
    }
    if (!group && slug !== indexSlug) continue
    try {
      const source = await renderIndexOverride(context.srcDir, slug, group?.posts ?? posts, group?.label)
      if (source && (await matchesUnlistedIndex(context, page, source, slug))) {
        owners.add(slug)
        continue
      }
    } catch {
      // An incomplete render cannot rule out a stale dev draft.
    }
    report(`dist/${slug}/index.html: cannot verify unlisted generated page. Rebuild without SNZ_DEV.`)
  }
  return owners
}

async function draftOnly(
  context: BuildContext,
  posts: ContentRoute[] | undefined,
  generated: Set<string> | undefined,
  report: (message: string) => void,
  warn?: (message: string) => void,
) {
  let content: ContentIdentities
  try {
    content = await contentIdentities(context.rootDir, report)
  } catch (err) {
    report(`draft leak check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
  const drafts = content.filter((route) => route.draft)
  if (!drafts.length) return []
  const owned = new Set((await discoverSourceRoutes(context)).map((route) => route.slug))
  const published = new Set(content.filter((route) => !route.draft).map((route) => route.slug))
  const indexes = generated ?? (await generatedOwners(context, posts ?? [], drafts, report))
  return drafts.filter(({ slug, source }) => {
    if (owned.has(slug)) return false
    if (published.has(slug)) {
      warn?.(`draft leak check skipped for ${source}: published content owns /${slug}/`)
      return false
    }
    return !indexes.has(slug)
  })
}

async function checkDraftLeakage(context: BuildContext, fail: (m: string) => void, drafts: ContentIdentities) {
  for (const route of drafts) {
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
  pages: {
    file: string
    launch?: ReturnType<typeof inspectLaunchPage>
    discovery: ReturnType<typeof readDiscoveryHead>
  }[],
  site: BuildSiteConfig | undefined,
) {
  if (await isFile(join(context.distDir, '__build-error.html')))
    fail(
      'dist/__build-error.html: previous build failed\n  hint: Repair the source and rerun check --launch without --skip-build.',
    )
  await checkLaunchSiteConfig(context, fail)
  if (site) {
    if (site.product) {
      const canonical = absoluteUrl(site.url, site.product.path)
      if (!pages.some(({ discovery }) => discovery.links.get('canonical:')?.includes(canonical)))
        warn(
          `src/site.json: product.path "${site.product.path}" has no matching page\n  hint: Use the canonical route path to emit product schema.`,
        )
    }
    for (const [index, author] of authorsFor(site).entries()) {
      if (!author.url) continue
      const path = siteRelative(absoluteUrl(site.url, author.url), site.url).split(/[?#]/)[0]
      if (!path.startsWith('/') || (await linkExists(context.distDir, path))) continue
      const key = site.authors ? `authors[${index}]` : 'author'
      warn(
        `src/site.json: ${key}.url "${author.url}" has no local page\n  hint: Check the profile path or confirm its redirect.`,
      )
    }
  }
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
    const error = privateOutputUrl(file, readText(file) ?? '')
    if (error) fail(error)
  }
  const localized = !!site?.[localization]
  const published = await compileContentFrom({
    rootDir: context.rootDir,
    srcDir: context.srcDir,
    includeDrafts: false,
    localized,
  }).catch(() => [])
  checkPostAuthors(published, localized, warn)
}

function checkPostAuthors(content: ContentRoute[], localized: boolean, warn: (m: string) => void) {
  for (const route of content) {
    if (!isPublicPost(route, { localized }) || route.data.author?.trim()) continue
    warn(
      `${route.source}: public post has no author\n  hint: Set front-matter author and a matching site.author or site.authors entry.`,
    )
  }
}

function jsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function discoveryJson(distDir: string, rel: string, fail: (m: string) => void) {
  try {
    const value: unknown = JSON.parse(readFileSync(join(distDir, rel), 'utf8'))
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
        locale: value.locale,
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

function rssLanguages(xml: string) {
  // RSS 2.0 elements are unqualified. Check every level of the path, including
  // ancestors that could change the inherited default namespace or xml:lang.
  function rssElement(node: Bun.XML.Node) {
    return (
      !node.attributes.xmlns &&
      Object.entries(node.attributes).every(([key, uri]) => !key.startsWith('xmlns:') || validNamespace(key, uri))
    )
  }
  function children(parent: Bun.XML.Node, name: string) {
    return parent.children
      .filter((child) => typeof child !== 'string' && 'name' in child)
      .filter((child) => child.name === name)
  }
  function field(parent: Bun.XML.Node, name: string) {
    const nodes = children(parent, name)
    if (!nodes.length) return undefined
    const [node] = nodes
    if (!rssElement(node) || nodes.length !== 1 || node.children.some((child) => typeof child !== 'string')) return null
    return node.children.join('')
  }
  const root = Bun.XML.parse(xml, { compact: false })
  const channels = children(root, 'channel')
  if (root.name !== 'rss' || channels.length !== 1) return
  const [channel] = channels
  const items = children(channel, 'item')
  if (!rssElement(root) || !rssElement(channel) || !items.every(rssElement)) return
  return {
    language: field(channel, 'language'),
    items: items.map((item) => ({
      url: field(item, 'link'),
      id: field(item, 'guid'),
      language: item.attributes['xml:lang'],
    })),
  }
}

function checkFeedLanguages(distDir: string, expected: Map<string, string>, fail: (message: string) => void) {
  const locales = new Set(expected.values())
  const shared = locales.size === 1 ? [...locales][0] : undefined
  for (const file of ['feed.json', 'feed.xml']) {
    const text = readText(join(distDir, file))
    if (!expected.size) {
      if (text !== null) fail(file + ': remove feed without public posts')
      continue
    }
    let feed: unknown
    try {
      if (text !== null) feed = file === 'feed.json' ? JSON.parse(text) : rssLanguages(text)
    } catch {
      // Report both formats through the same diagnostic.
    }
    if (!jsonObject(feed) || !Array.isArray(feed.items)) {
      fail(file + ': missing or invalid post feed')
      continue
    }
    if (feed.language !== shared)
      fail(file + (shared ? ': language must be ' + shared : ': omit language for mixed posts'))
    const missing = new Map(expected)
    for (const item of feed.items) {
      if (!jsonObject(item) || typeof item.url !== 'string' || item.id !== item.url) {
        fail(file + ': each post needs matching canonical URL and ID')
        continue
      }
      const locale = missing.get(item.url)
      if (!locale) fail(file + ': unexpected or duplicate post ' + item.url)
      else if (item.language !== locale) fail(file + ': ' + item.url + ' requires language ' + locale)
      missing.delete(item.url)
    }
    for (const url of missing.keys()) fail(file + ': missing public post ' + url)
  }
}

// The renderer emits direct Schema.org graph nodes. Authored facts may refer to
// them, but cannot supply a missing renderer node or contradict its language.
const schemaContext = 'https://schema.org'

// Derive shared claims from the same configuration as the renderer. Additional
// authored facts may extend these nodes but cannot replace required fields.
function siteSchema(site: BuildSiteConfig) {
  const graph = buildSchemaGraph(site, { canonical: site.url, title: site.name, description: site.description })
  const website = absoluteUrl(site.url, '/#website')
  const organization = absoluteUrl(site.url, '/#organization')
  const nodes = graph['@graph'].filter((node) => node['@id'] === organization || node['@id'] === website)
  return { nodes, website, organization }
}
type SiteSchema = ReturnType<typeof siteSchema>

function containsClaims(actual: unknown, expected: unknown): boolean {
  if (!jsonObject(expected)) return Bun.deepEquals(actual, expected)
  return jsonObject(actual) && Object.entries(expected).every(([key, value]) => containsClaims(actual[key], value))
}

const sameText = (value: string) => value.replace(/\s+/g, ' ').trim()

function matchesPage(
  node: Record<string, unknown> | undefined,
  locale: string,
  route: { title: string; description: string },
  modified?: string,
) {
  return (
    node?.inLanguage === locale &&
    typeof node.name === 'string' &&
    sameText(node.name) === sameText(route.title) &&
    typeof node.description === 'string' &&
    sameText(node.description) === sameText(route.description) &&
    (!modified || node.dateModified === modified)
  )
}

function graphLanguages(graph: unknown, base: string, site: SiteSchema, extras: unknown[] = []) {
  const owners = new Map<string, Record<string, unknown> | undefined>()
  const claims = new Map<string, string | undefined>()
  const generated =
    jsonObject(graph) && graph['@context'] === schemaContext && Array.isArray(graph['@graph']) ? graph['@graph'] : []
  const connected = site.nodes.every((expected) =>
    generated.some(
      (node: unknown) =>
        jsonObject(node) &&
        (node['@context'] === undefined || node['@context'] === schemaContext) &&
        containsClaims(node, expected),
    ),
  )
  for (const node of generated) {
    if (!jsonObject(node) || typeof node.url !== 'string' || !Object.hasOwn(node, 'inLanguage')) continue
    const article = node['@type'] === 'BlogPosting'
    if (!article && node['@type'] !== 'WebPage') continue
    const id = node.url + (article ? '#article' : '#webpage')
    if (node['@id'] !== id) continue
    // A component may add facts for this same ID before or after the renderer.
    // Count only complete candidates. All language claims are checked below.
    const complete =
      typeof node.description === 'string' &&
      typeof node[article ? 'headline' : 'name'] === 'string' &&
      (node['@context'] === undefined || node['@context'] === schemaContext) &&
      (article
        ? jsonObject(node.mainEntityOfPage) &&
          node.mainEntityOfPage['@id'] === node.url + '#webpage' &&
          jsonObject(node.publisher) &&
          node.publisher['@id'] === site.organization
        : connected && jsonObject(node.isPartOf) && node.isPartOf['@id'] === site.website)
    if (complete) owners.set(id, owners.has(id) ? undefined : node)
  }

  const pending = [graph, ...extras].map((node) => ({ node, base }))
  while (pending.length) {
    const current = pending.pop()
    if (!current) break
    const { node } = current
    if (Array.isArray(node)) {
      for (const child of node) pending.push({ node: child, base: current.base })
      continue
    }
    if (!jsonObject(node)) continue
    const context = node['@context']
    const local = jsonObject(context) ? context['@base'] : undefined
    const effective =
      typeof local === 'string'
        ? (URL.parse(local, current.base)?.href ?? current.base)
        : local === null
          ? 'about:blank'
          : current.base
    for (const [key, child] of Object.entries(node)) {
      if (key !== '@context' && typeof child === 'object') pending.push({ node: child, base: effective })
    }
    if (typeof node['@id'] !== 'string' || !Object.hasOwn(node, 'inLanguage')) continue
    const id = URL.parse(node['@id'], effective)?.href
    if (!id || (!id.endsWith('#article') && !id.endsWith('#webpage'))) continue
    const agrees = !claims.has(id) || claims.get(id) === node.inLanguage
    claims.set(id, agrees && typeof node.inLanguage === 'string' ? node.inLanguage : undefined)
  }
  for (const [id, node] of owners) if (claims.get(id) !== node?.inLanguage) owners.set(id, undefined)
  return { owners, claims }
}

function pageLanguages(
  head: ReturnType<typeof translationHead>,
  tokens: Iterable<HtmlToken>,
  documentUrl: string,
  site: SiteSchema,
) {
  const { lang, og, graphIndex } = head.language ?? {}
  let generated: Record<string, unknown> | null | undefined
  const extras: unknown[] = []
  let base: string | undefined
  for (const token of activeTokens(tokens)) {
    if (
      base === undefined &&
      token.name === 'base' &&
      token.kind === 'open' &&
      !('foreign' in token && token.foreign)
    ) {
      const href = attrOf(token, 'href')
      if (href !== undefined) {
        const url = URL.parse(href, documentUrl)
        base = url?.protocol === 'data:' || url?.protocol === 'javascript:' ? documentUrl : (url?.href ?? 'about:blank')
      }
    }
    if (
      token.kind !== 'raw' ||
      token.name !== 'script' ||
      !/^[\t\n\f\r ]*application\/ld\+json[\t\n\f\r ]*(?:;|$)/i.test(attrOf(token, 'type') ?? '')
    )
      continue
    const owned = token.index === graphIndex
    try {
      const parsed: unknown = JSON.parse(token.body)
      if (owned) generated = jsonObject(parsed) ? parsed : null
      else extras.push(parsed)
    } catch {
      // Malformed authored examples cannot claim an ID or replace the generated graph.
      if (owned) generated = null
    }
  }
  const { owners } = graphLanguages(generated, base ?? documentUrl, site, extras)
  // Do not mistake authored additions to a page for another copy of the renderer block.
  if (extras.some((extra) => Bun.deepEquals(extra, generated))) owners.clear()
  // enrichRouteHead copies the first BlogPosting date, never an authored meta tag.
  const article: unknown = Array.isArray(generated?.['@graph'])
    ? generated['@graph'].find((node: unknown) => jsonObject(node) && node['@type'] === 'BlogPosting')
    : undefined
  const modified =
    jsonObject(article) &&
    typeof article['@id'] === 'string' &&
    owners.get(article['@id']) === article &&
    typeof article.dateModified === 'string'
      ? article.dateModified
      : undefined
  return { lang, og, graph: owners, modified }
}

function readDiscoveryHead(page: Page, expectedSite?: SiteSchema, documentUrl?: string) {
  const localized = !!expectedSite
  const { head } = page
  const active =
    localized && (page.tags.has('template') || page.tags.has('noscript'))
      ? new Set(metadataTokens(page.tokens))
      : undefined
  const links = new Map<string, string[]>()
  const translations = translationHead(page.html, localized)
  let unlisted = translations.unlisted
  let modified: string | undefined
  let description = ''
  for (const meta of openTags(head, 'meta')) {
    if (active && !active.has(meta)) continue
    // Only these values affect discovery. An entity can spell any part of one.
    if (!/description|robots|article:modified_time|&/i.test(meta.attrs)) continue
    const name = attrOf(meta, 'name')
    const content = () => attrOf(meta, 'content') ?? ''
    if (name === 'description' && !description) description = content()
    if (!localized && name === 'robots' && /(?:^|[\s,])noindex(?:[\s,]|$)/.test(content())) unlisted = true
    if (attrOf(meta, 'property') === 'article:modified_time') modified = content()
  }
  for (const link of openTags(head, 'link')) {
    if (active && !active.has(link)) continue
    const key = `${attrOf(link, 'rel')}:${attrOf(link, 'type') ?? ''}`
    // A translated Markdown link in the shell can precede this route's own alias.
    if (
      localized &&
      key === 'alternate:text/markdown' &&
      readAttr(link.attrs, 'hreflang') !== undefined &&
      readAttr(link.attrs, 'data-snz-head') === undefined
    )
      continue
    links.set(key, [...(links.get(key) ?? []), attrOf(link, 'href') ?? ''])
  }
  const [root] = openTags(head, 'html')
  const [title] = openTags(head, 'title')
  return {
    links,
    language: expectedSite
      ? pageLanguages(translations, page.tokens, documentUrl ?? links.get('canonical:')?.[0] ?? '', expectedSite)
      : undefined,
    alternates: translations.alternates,
    unlisted,
    markedSlug: (root && attrOf(root, 'data-snz-route')) ?? '',
    modified,
    title: title ? decodeEntities(titleText(page, title)) : '',
    description,
  }
}

async function checkDiscoveryArtifacts(
  context: BuildContext,
  site: BuildSiteConfig | undefined,
  fail: (m: string) => void,
  pages: { file: string; discovery: ReturnType<typeof readDiscoveryHead>; readFailure?: PageReadFailure }[],
  posts: ReadonlyMap<string, PostOwner>,
) {
  const { distDir } = context
  for (const rel of ['llms.txt', 'llms-full.txt', 'site.manifest.json', 'site.jsonld']) {
    if (!(await linkExists(distDir, `/${rel}`))) fail(`missing dist/${rel}`)
  }
  const manifest = discoveryJson(distDir, 'site.manifest.json', fail)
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
  if (!site) return // checkSiteJson already reports the source error.
  const publicSlugs = new Set<string>()
  const noindexSlugs = new Set<string>()
  const sitemap = await readFile(join(distDir, 'sitemap.xml'), 'utf8').catch(() => '')
  const languages = site[localization]
  if (languages) {
    try {
      languages.validate(
        pages.map(({ file, discovery }) => ({ slug: builtSlug(distDir, file), unlisted: discovery.unlisted })),
      )
    } catch (error) {
      if (!(error instanceof BuildError)) throw error
      fail(error.toPretty())
    }
  }
  const expectedSite = languages && siteSchema(site)
  const siteGraph =
    expectedSite &&
    graphLanguages(discoveryJson(distDir, 'site.jsonld', fail), absoluteUrl(site.url, '/site.jsonld'), expectedSite)
      .owners
  const sitemapEntries = readSitemap(sitemap, !!languages)
  if (!sitemapEntries) fail('dist/sitemap.xml hreflang validation failed: invalid sitemap XML or link structure')
  const sameDate = (a: string | undefined, b: string | undefined) =>
    a === b || (a !== undefined && b !== undefined && Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b))
  const routesBySlug = Map.groupBy(routes, (route) => route.slug)
  const entriesByCanonical = Map.groupBy(sitemapEntries ?? [], (entry) => entry.canonical)
  const pageErrors = await mapConcurrent(pages, IO_CONCURRENCY, async ({ file, discovery, readFailure }) => {
    if (readFailure) throw readFailure.cause
    const errors: string[] = []
    const fail = (message: string) => errors.push(message)
    const slug = builtSlug(distDir, file)
    const { links, unlisted, markedSlug, modified, title, description } = discovery
    const path = publicPathFromSlug(slug)
    const canonical = absoluteUrl(site.url, path)
    const problem = (message: string) => fail(`${file}: route ${path} ${message}`)
    if (markedSlug !== slug) problem('HTML route identity disagrees with output path')
    if (links.get('canonical:')?.length !== 1 || links.get('canonical:')?.[0] !== canonical)
      problem(`canonical must be ${canonical}`)
    const listed = entriesByCanonical.get(canonical) ?? []
    const expected = !languages || unlisted || slug === '404' ? [] : languages.forPath(path).alternates
    if (discovery.alternates === null)
      problem('hreflang links must represent HTML. Links and robots visibility must agree in both scripting modes.')
    else if (!matchesAlternates(expected, discovery.alternates)) problem('hreflang links disagree with src/site.json')
    if (!matchesAlternates(expected, listed[0]?.alternates))
      problem('sitemap.xml hreflang links disagree with src/site.json')
    if (expected.length) {
      const target = await findDistFile(distDir, requestPath(new Request(canonical)))
      if (target?.path !== path + 'index.html') problem('hreflang target does not resolve to its own index.html')
    }
    const language = languages?.forPath(path)
    if (language) {
      if (discovery.language?.lang !== language.locale) problem('HTML lang must be ' + language.locale)
      if (discovery.language?.og !== language.ogLocale) problem('expected one og:locale of ' + language.ogLocale)
      const post = posts.has(slug)
      const pageDate = post ? discovery.language?.modified : undefined
      for (const suffix of post ? ['#webpage', '#article'] : ['#webpage']) {
        const id = canonical + suffix
        const requirement =
          id +
          ' requires inLanguage ' +
          language.locale +
          (suffix === '#webpage' ? ' and matching route SEO with a WebSite linked to the configured Organization' : '')
        const htmlNode = discovery.language?.graph.get(id)
        const siteNode = siteGraph?.get(id)
        // Only the HTML WebPage carries the article modification date.
        const page = suffix === '#webpage'
        if (
          page ? !matchesPage(htmlNode, language.locale, discovery, pageDate) : htmlNode?.inLanguage !== language.locale
        )
          problem('HTML JSON-LD ' + requirement)
        if (
          !unlisted &&
          slug !== '404' &&
          (page
            ? !matchesPage(siteNode, language.locale, { title, description })
            : siteNode?.inLanguage !== language.locale)
        )
          problem('site.jsonld ' + requirement)
      }
    }
    if (slug !== '404' && unlisted) noindexSlugs.add(slug)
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
    const metadataJson = discoveryJson(distDir, metadataFile, fail)
    const metadata = metadataJson && discoveryRoute(metadataJson, metadataFile, fail)
    if (metadataJson && metadataJson.schemaVersion !== 2) problem(`${metadataFile}: unsupported schemaVersion`)
    if (language && expectedSite) {
      const { owners, claims } = graphLanguages(
        { '@context': schemaContext, '@graph': metadataJson?.extraJsonLd },
        absoluteUrl(site.url, expectedRepresentations.metadata),
        expectedSite,
      )
      const pageId = canonical + '#webpage'
      if (claims.has(pageId) && claims.get(pageId) !== language.locale)
        problem(metadataFile + ': conflicting #webpage inLanguage, expected ' + language.locale)
      if (posts.has(slug) && owners.get(canonical + '#article')?.inLanguage !== language.locale)
        problem(metadataFile + ': expected canonical BlogPosting #article with inLanguage ' + language.locale)
    }
    // The HTML is this page, and the Markdown is read below.
    if (!metadataJson && !(await linkExists(distDir, expectedRepresentations.metadata)))
      problem(`missing route representation ${expectedRepresentations.metadata}`)
    const htmlMetadata = { title, description }
    for (const [label, route] of [
      ['manifest', entries[0]],
      ['metadata', metadata],
    ] as const) {
      if (!route) continue
      if (language && route.locale !== language.locale)
        problem((label === 'manifest' ? 'site.manifest.json' : metadataFile) + ' locale must be ' + language.locale)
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
      }
    }
    if (listed.length !== 1) problem('must appear exactly once in sitemap.xml')
    const lastModified = entries[0]?.lastModified
    if (metadata && !sameDate(lastModified, metadata.lastModified))
      problem('metadata lastModified disagrees with manifest')
    if (listed.length === 1 && !sameDate(lastModified, listed[0].lastModified))
      problem('sitemap lastmod disagrees with manifest lastModified')
    if (modified !== undefined && lastModified !== undefined && !sameDate(modified, lastModified))
      problem('HTML modified date disagrees with manifest lastModified')
    const markdown = readText(join(distDir, routeMarkdownPathFromSlug(slug).slice(1)))
    const alias = readText(join(distDir, expectedRepresentations.markdown.slice(1)))
    if (alias === null) problem(`missing route representation ${expectedRepresentations.markdown}`)
    if (markdown === null || alias === null || markdown !== alias)
      problem('same-path Markdown alias differs from routes Markdown')
    return errors
  })
  for (const errors of pageErrors) for (const error of errors) fail(error)
  for (const route of routes) {
    if (publicSlugs.has(route.slug)) continue
    const hint = noindexSlugs.has(route.slug)
      ? '\n  hint: The page has a noindex robots meta tag. Use <SEO ... unlisted /> in its head instead, or remove the tag.'
      : ''
    fail(`site.manifest.json: route ${route.path} is not a public built page${hint}`)
  }
  if (languages) {
    const expected = new Map<string, string>()
    for (const [slug, { draft, published }] of posts) {
      if (draft || slug === '404') continue
      const path = publicPathFromSlug(slug)
      const listed = publicSlugs.has(slug)
      if (published !== undefined && published !== listed)
        fail('feed.json and feed.xml: post visibility disagrees with source at ' + path)
      if (listed && published !== false) expected.set(absoluteUrl(site.url, path), languages.forPath(path).locale)
    }
    checkFeedLanguages(distDir, expected, fail)
  }
  const publicCanonicals = new Set([...publicSlugs].map((slug) => absoluteUrl(site.url, publicPathFromSlug(slug))))
  for (const entry of sitemapEntries ?? []) {
    if (!publicCanonicals.has(entry.canonical)) fail(`sitemap.xml: route ${entry.canonical} is not a public built page`)
  }
}

// CLI entry — `bun run check`
if (import.meta.main) {
  const skipBuild = process.argv.includes('--skip-build')
  const allowBrokenLinks = process.argv.includes('--allow-broken-links')
  const launch = process.argv.includes('--launch')
  const json = process.argv.includes('--json')
  if (process.argv.includes('--fix')) {
    const { runCheckFix } = await import('./check-fix')
    await runCheckFix(json, process.argv.includes('--dry-run'))
  } else if (json) {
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
export async function failOnReport(report: CheckReport, logger: BuildLogger = console) {
  for (const w of report.warnings) logger.warn(`warn: ${w}`)
  if (report.errors.length) {
    throw new BuildError(`Strict checks failed (${report.errors.length}):\n  - ${report.errors.join('\n  - ')}`, {
      file: report.errors.length === 1 ? report.frames?.[0]?.file : undefined,
      line: report.errors.length === 1 ? report.frames?.[0]?.line : undefined,
      frames: report.errors.length > 1 ? report.frames : undefined,
      hint: 'Fix the listed issues. --allow-broken-links skips only the broken route and link checks.',
    })
  }
}
