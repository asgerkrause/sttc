import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { createComposer, runtimeRequired, staticMarkup, staticNavigation } from './compose'
import { fontPreloadsFromCss } from './fonts'
import { DependencyCapture } from './dependencies'
import { prepareComponents } from './components'
import {
  bundleComponentCss,
  bundleProjectCss,
  bundleRouteCss,
  extractRouteStyleBlocks,
  injectComponentStylesLink,
  injectFontPreloads,
  injectGlobalStylesLink,
  routeCssLink,
} from './extract-css'
import {
  componentScriptBlocks,
  extractRouteTopScripts,
  extractShellHeadScripts,
  routeScriptBlocks,
  writeAppJs,
  writeRouterJs,
  type ScriptBlock,
} from './extract-js'
import {
  assertImageApi,
  assertUniqueImageNames,
  imageSourceRoots,
  masterNames,
  processImageSources,
  processOgImage,
  pruneStaleImages,
  sourceOgImagePath,
  type ImageMeta,
} from './images'
import {
  DEFAULT_IMAGE_MAX,
  DEFAULT_IMAGE_QUALITY,
  imageEncodeOptionsFromAttrs,
  imageNameFromSrc,
  scanWrittenImages,
  type ImageEncodeOptions,
  type WrittenImage,
} from './scan-images'
import { exists, sourceAppFile, sourceRouterFile, sourceStylesDir, sourceStylesFile } from './paths'
import {
  absoluteUrl,
  buildSchemaGraph,
  isPublicRoute,
  writeRobots,
  writeSitemap,
  type JsonLdNode,
  type SiteConfig,
} from './seo'
import {
  compileContentFrom,
  contentDateModified,
  isPublicPost,
  isoDate,
  loadContentCollections,
  withSourceLines,
  type ContentRoute,
} from './content'
import { writeFeeds, type FeedPost } from './feeds'
import { feedMarkdown, shellExcludesMarkdown } from './markdown-output'
import { diagnostic, printJsonResult, BuildError, UnsafeBuildPath, type BuildErrorFrame } from './errors'
import { copyAssetsTo, copyTree } from './assets'
import { autoGenerateIndexes } from './generated-routes'
import { extractTemplateData } from './template-data'
import { renderTemplate } from './template-directives'
import { runChecks, failOnReport, type CheckReport } from './check'
import { ROUTE_HEAD_END, routeSchemaExtras, writeDiscovery, type RouteRecord } from './discovery'
import type { ComposeInstance, PostBody } from './compose'
import { writeComponentsReadme } from './docs'
import { identity, outputStamp, publishText, pageMarkup, stageText, type Snapshot } from './incremental'
import { pageDigest, pageInput, stageStyles, styleInputs, styleOutputs } from './styles-edit'
import { buildYear, discoverSourceRoutes } from './source-files'
import { RouteGraph } from './route-graph'
import { publicPathFromSlug } from '../runtime/lib/paths.js'
import {
  createBuildContext,
  type BuildContext,
  type BuildContextOptions,
  type BuildResult,
  type BuildLogger,
} from './build-context'
import { IO_CONCURRENCY, mapConcurrent } from './concurrency'
import { escapeHtml } from './html'
import { parseRedirects, readRedirectConfig, redirectSourceSlugs } from './redirects'
import { loadSiteConfig, localization } from './site-config'
import { documentTokens, htmlTokens, markLines, scriptSource, setAttr, type HtmlToken } from './tags'

/** The largest max and quality each image renders with. A value that no written-out <Image> tag has fails the build. */
function renderedImageOptions(instancesByRoute: Map<string | undefined, ComposeInstance[]>, written: WrittenImage[]) {
  const rendered = new Map<string, ImageEncodeOptions>()
  for (const { name: component, attrs } of [...instancesByRoute.values()].flat()) {
    if (component !== 'Image') continue
    const name = imageNameFromSrc(attrs.src ?? '')
    const { max, quality, preview } = imageEncodeOptionsFromAttrs(attrs)
    const previous = rendered.get(name)
    rendered.set(name, {
      max: Math.max(previous?.max ?? 0, max),
      quality: Math.max(previous?.quality ?? 0, quality),
      preview: previous?.preview || preview,
    })
  }

  for (const [name, { max, quality }] of rendered) {
    const tags = written.filter((tag) => tag.name === name)
    if (
      (max === DEFAULT_IMAGE_MAX || tags.some((tag) => tag.max >= max)) &&
      (quality === DEFAULT_IMAGE_QUALITY || tags.some((tag) => tag.quality >= quality))
    )
      continue
    throw new BuildError(`Image "${name}" has dynamic max or quality that cannot be planned before encoding`, {
      hint: 'Use a direct <Image src="name" ... /> where max and quality are statically visible, or omit those encode controls in wrapper components.',
    })
  }
  return Object.fromEntries(rendered)
}

function splitRouteHtml(html: string) {
  const match = html.match(/^<head[^>]*>([\s\S]*?)<\/head>\s*([\s\S]*)$/i)
  if (!match) return { head: '', body: html }
  return { head: match[1].trim(), body: match[2].trim() }
}

function withHashedScripts(shell: string, app: string, router: string, emptyApp: boolean) {
  let out = ''
  let cursor = 0
  for (const { kind, name, attrs, index, end } of documentTokens(htmlTokens(shell))) {
    if (kind !== 'raw' || name.toLowerCase() !== 'script') continue
    const src = scriptSource(attrs)
    if (src !== '/assets/js/app.js' && src !== '/router.js') continue
    const script = shell.slice(index, end)
    out += shell.slice(cursor, index)
    // Keep custom tags and the asset itself even when the default module would load zero bytes.
    if (!emptyApp || script !== '<script src="/assets/js/app.js" type="module"></script>') {
      const file = src === '/router.js' ? router : app
      out += script.replace(attrs, () => setAttr(attrs, 'src', `/assets/js/${file}`))
    }
    cursor = end
  }
  return out + shell.slice(cursor)
}

function markRouteHead(routeHead: string, slug: string, dependencies?: DependencyCapture) {
  let out = ''
  let cursor = 0
  for (const token of htmlTokens(routeHead)) {
    dependencies?.image(slug, token)
    const { kind, name, attrs, index } = token
    if ((kind !== 'open' && kind !== 'raw') || !/^(?:title|meta|link|script)$/i.test(name)) continue
    const end = index + 1 + name.length + attrs.length
    out += `${routeHead.slice(cursor, end)} data-snz-head`
    cursor = end
  }
  return out + routeHead.slice(cursor)
}

const seoBlock = /<title>[\s\S]*?<script type="application\/ld\+json">[\s\S]*?<\/script>/

function shellStyles(shell: string, styles: string | null, components: string | null, fonts: string[]) {
  return injectFontPreloads(injectComponentStylesLink(injectGlobalStylesLink(shell, styles), components), fonts)
}

// Choose branches before extracting shared scripts. Substitute placeholders only in the remaining markup.
function shellSource(raw: string, locale?: string) {
  if (!locale) return extractShellHeadScripts(raw)
  const selected = renderTemplate(raw, { isLocale: { [locale]: true } }, { file: 'src/shell.html' })
  return extractShellHeadScripts(selected)
}

// Only a shell with an existing SEO block can have shared assets after the route head.
export async function publishedShellHead(
  context: BuildContext,
  composer: ReturnType<typeof createComposer>,
  noRuntime: boolean,
  locale?: string,
) {
  const shell = shellSource(await readFile(context.shellFile, 'utf8'), locale).html
  const end = shell.indexOf('</head>')
  if (end < 0) return
  const head = await composer.prepareShellSource(shell.slice(0, end) + '</head>', locale)
  if (!seoBlock.test(head)) return '</head>'
  const cssDir = join(context.distDir, 'assets/css')
  const css = await readdir(cssDir)
  const styles = css.find((file) => /^styles\.[a-f0-9]+\.css$/.test(file)) ?? null
  const components = css.find((file) => /^components\.[a-f0-9]+\.css$/.test(file)) ?? null
  const fonts = styles ? fontPreloadsFromCss(await readFile(join(cssDir, styles), 'utf8')) : []
  const styled = shellStyles(head, styles, components, fonts)
  if (noRuntime) return staticMarkup(styled, 'src/shell.html', true)
  const jsDir = join(context.distDir, 'assets/js')
  const js = await readdir(jsDir)
  const app = js.find((file) => /^app\.[a-f0-9]+\.js$/.test(file))
  const router = js.find((file) => /^router\.[a-f0-9]+\.js$/.test(file))
  if (!app || !router) return
  return withHashedScripts(styled, app, router, Bun.file(join(jsDir, app)).size === 0)
}

function applyRouteHead(shellHtml: string, markedHead: string, localized: boolean) {
  if (seoBlock.test(shellHtml)) return shellHtml.replace(seoBlock, () => markedHead + (localized ? ROUTE_HEAD_END : ''))
  return shellHtml.replace('</head>', () => `  ${markedHead.replace(/\n/g, '\n  ')}\n</head>`)
}

function moveRouteCssLinksLast(html: string) {
  if (!html.includes('data-snz-route-css')) return html
  const routeLinks: string[] = []
  const withoutRouteLinks = html.replace(
    /\n?\s*<link rel="stylesheet" href="\/assets\/css\/routes\/[^"]+" data-snz-route-css data-snz-head>/g,
    (link) => {
      routeLinks.push(link.trim())
      return ''
    },
  )
  if (!routeLinks.length) return html

  const insert = `\n${routeLinks.map((link) => `  ${link}`).join('\n')}`
  const componentLink = /\n\s*<link rel="stylesheet" href="\/assets\/css\/components\.[a-f0-9]+\.css">/
  if (componentLink.test(withoutRouteLinks)) {
    return withoutRouteLinks.replace(componentLink, (match) => `${match}${insert}`)
  }

  const stylesLink = /\n\s*<link rel="stylesheet" href="\/assets\/css\/styles(\.[a-f0-9]+)?\.css">/
  if (stylesLink.test(withoutRouteLinks)) {
    return withoutRouteLinks.replace(stylesLink, (match) => `${match}${insert}`)
  }

  return withoutRouteLinks.replace('</head>', `${insert}\n</head>`)
}

function replaceSchemaJson(routeHead: string, graph: unknown) {
  const json = JSON.stringify(graph).replace(/</g, '\\u003c')
  const schemaBlock = /<script type="application\/ld\+json">[\s\S]*?<\/script>/
  const next = `<script type="application/ld+json">${json}</script>`
  return schemaBlock.test(routeHead) ? routeHead.replace(schemaBlock, () => next) : `${routeHead}\n${next}`
}

function articleMeta(extraJsonLd: JsonLdNode[]) {
  const article = extraJsonLd.find((node) => node['@type'] === 'BlogPosting')
  if (!article) return ''
  const published = typeof article.datePublished === 'string' ? article.datePublished : ''
  const modified = typeof article.dateModified === 'string' ? article.dateModified : ''
  return [
    '<meta property="og:type" content="article">',
    published ? `<meta property="article:published_time" content="${escapeHtml(published)}">` : '',
    modified ? `<meta property="article:modified_time" content="${escapeHtml(modified)}">` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

function applyArticleMeta(routeHead: string, extraJsonLd: JsonLdNode[]) {
  const tags = articleMeta(extraJsonLd)
  if (!tags) return routeHead
  return routeHead.replace('<meta property="og:type" content="website">', () => tags)
}

function enrichRouteHead(
  routeHead: string,
  site: SiteConfig,
  record: RouteRecord,
  extraJsonLd: JsonLdNode[],
  titlesBySlug?: Record<string, string>,
) {
  const article = extraJsonLd.find((node) => node['@type'] === 'BlogPosting')
  const dateModified = typeof article?.dateModified === 'string' ? article.dateModified : undefined
  const graph = replaceSchemaJson(
    routeHead,
    buildSchemaGraph(
      site,
      {
        title: record.title,
        description: record.description,
        canonical: absoluteUrl(site.url, publicPathFromSlug(record.slug)),
        slug: record.slug,
        locale: record.locale,
        titlesBySlug,
        dateModified,
      },
      extraJsonLd,
    ),
  )
  return applyArticleMeta(graph, extraJsonLd)
}

/** Splits the shell inside its empty <main>, where every route body goes. */
function splitShell(shellHtml: string, localized = false) {
  let open: HtmlToken | undefined
  for (const token of documentTokens(htmlTokens(shellHtml))) {
    const name = token.name.toLowerCase()
    if (open && token.kind === 'close' && name === 'main') {
      const inner = shellHtml.slice(open.end, token.index)
      if (!inner.replace(/<!--[\s\S]*?-->/g, '').trim()) {
        const attrs = open.attrs.trim() === 'data-route-root' ? '' : open.attrs
        const prefix = shellHtml.slice(0, open.index)
        const after = shellHtml.slice(token.index)
        const mark = localized && (/<main\b/i.test(prefix) || /<main\b/i.test(after)) ? ' data-snz-main' : ''
        return { before: `${prefix}<main${attrs}${mark}>`, after }
      }
    }
    open = token.kind === 'open' && name === 'main' ? token : undefined
  }
  throw new BuildError('The shell has no empty <main> for the route body', {
    file: 'src/shell.html',
    hint: 'Keep one <main></main> in src/shell.html. It may have attributes, but no content of its own.',
  })
}

function publicRoutePath(distDir: string, slug: string) {
  if (slug === 'index') return join(distDir, 'index.html')
  return join(distDir, slug, 'index.html')
}

function markStaticRoute(html: string, slug: string) {
  return html.replace(/<html(?=\s|>)/i, () => `<html data-snz-route="${escapeHtml(slug)}"`)
}

export function renderRoute(
  shellBefore: string,
  record: RouteRecord,
  site: SiteConfig,
  extras: JsonLdNode[],
  titlesBySlug: Record<string, string>,
  dependencies?: DependencyCapture,
) {
  const { head, body } = splitRouteHtml(record.renderedHtml ?? '')
  const routeHead = enrichRouteHead(head, site, record, extras, titlesBySlug)
  // Generated attributes escape angle brackets and JSON-LD escapes "<". Inspection still needs every token.
  const markedHead =
    record.renderedBody !== undefined && !dependencies
      ? routeHead.replace(/<(?:title|meta|link|script)\b[^>]*>/g, (tag) => tag.slice(0, -1) + ' data-snz-head>')
      : markRouteHead(routeHead, record.slug, dependencies)
  const top = markStaticRoute(
    moveRouteCssLinksLast(applyRouteHead(shellBefore, markedHead, !!record.locale)),
    record.slug,
  )
  return { top, body }
}

function writeStaticRoutes(
  distDir: string,
  shellHtml: string | ((record: RouteRecord) => ReturnType<typeof splitShell>),
  records: RouteRecord[],
  extrasBySlug: Map<string, JsonLdNode[]>,
  site: SiteConfig,
  staticRoutes?: RouteGraph,
  titlesBySlug = Object.fromEntries(
    records
      .filter((record) => isPublicRoute(record) && record.slug !== '404')
      .map((record) => [record.slug, record.title]),
  ),
  dependencies?: DependencyCapture,
  write: (path: string, contents: string) => void = writeFileSync,
) {
  for (const record of records) {
    const shell = typeof shellHtml === 'string' ? splitShell(shellHtml) : shellHtml(record)
    const { top, body } = renderRoute(
      shell.before,
      record,
      site,
      extrasBySlug.get(record.slug) ?? [],
      titlesBySlug,
      dependencies,
    )
    let html = `${top}\n${body}\n  ${shell.after}`
    if (staticRoutes) staticMarkup(html, staticRoutes.get(record.slug)?.source ?? record.slug)
    if (staticRoutes || record.locale) {
      html = staticNavigation(
        html,
        new URL(publicPathFromSlug(record.slug), site.url),
        record.locale ? html : undefined,
      )
    }
    const path = publicRoutePath(distDir, record.slug)
    mkdirSync(join(path, '..'), { recursive: true })
    write(path, html)
    // Hosts serve a root 404.html for unmatched paths (Vercel, Netlify, static file servers).
    if (record.slug === '404') write(join(distDir, '404.html'), html)
  }
  return titlesBySlug
}

export type BuildOptions = BuildContextOptions & {
  logger?: BuildLogger
  context?: BuildContext
}

function unsafeLock(): never {
  throw new UnsafeBuildPath('Unsafe or changed build lock.', {
    file: '.snz/build.lock',
    hint: 'Check the state directory and lock contents before retrying.',
  })
}

function directoryId(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory()) unsafeLock()
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

function ownerAlive(value: string) {
  try {
    process.kill(Number(value), 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

async function acquireBuildLock(context: BuildContext) {
  const stateDir = join(context.rootDir, '.snz')
  const lockDir = join(stateDir, 'build.lock')
  const pid = join(lockDir, 'pid')
  mkdirSync(stateDir, { recursive: true })
  const state = directoryId(stateDir)
  const deadline = Date.now() + 30_000

  function checkState() {
    if (directoryId(stateDir) !== state) unsafeLock()
  }

  function owner() {
    const stat = lstatSync(pid, { bigint: true, throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 10n) unsafeLock()
    const value = readFileSync(pid, 'utf8')
    if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) unsafeLock()
    return { value, id: [stat.dev, stat.ino, stat.ctimeNs].join(':') }
  }

  // Never recursively remove a path provided by the project. Even a stale
  // lock may contain only its original pid file, or be empty after a crash.
  function guard(lock: string, expected: ReturnType<typeof owner>) {
    function checkDirectory() {
      checkState()
      if (directoryId(lockDir) !== lock) unsafeLock()
    }
    function check() {
      checkDirectory()
      if (readdirSync(lockDir).some((name) => name !== 'pid')) unsafeLock()
      const current = owner()
      if (current?.id !== expected?.id || current?.value !== expected?.value) unsafeLock()
    }
    function release() {
      check()
      if (expected) unlinkSync(pid)
      checkDirectory()
      rmdirSync(lockDir)
    }
    return { check, release }
  }

  let waitingOn: string | undefined
  while (Date.now() < deadline) {
    checkState()
    try {
      mkdirSync(lockDir)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      try {
        const lock = directoryId(lockDir)
        const age = Date.now() - lstatSync(lockDir).mtimeMs
        if (age >= 2_000) {
          const entry = owner()
          if (!entry || !ownerAlive(entry.value)) {
            if (waitingOn && waitingOn !== lock) unsafeLock()
            guard(lock, entry).release()
            continue
          }
        }
        waitingOn ??= lock
      } catch (cause) {
        // The current owner can release between our reads.
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause
      }
      await Bun.sleep(25)
      continue
    }
    const lock = directoryId(lockDir)
    guard(lock, undefined).check()
    writeFileSync(pid, String(process.pid), { flag: 'wx' })
    const entry = owner()
    if (entry?.value !== String(process.pid)) unsafeLock()
    return guard(lock, entry)
  }

  throw new BuildError('Timed out waiting for another build to finish.', {
    file: '.snz/build.lock',
    hint: 'Wait for the active build, or remove a stale .snz/build.lock after confirming no build process is running.',
  })
}

// Only repair builds need to detect project loaders changing their writable trees.
// A preview owns both trees. Apply publishes its stage and keeps the project image cache.
function repairStage(context: BuildContext, dryRun: boolean) {
  const root = dryRun ? mkdtempSync(join(context.rootDir, '.sttc-preview-')) : undefined
  const output = root ? join(root, 'output') : stagedDistDir(context)
  const modules = join(context.rootDir, 'node_modules')
  const cache = root ? join(root, 'cache') : join(modules, '.cache', 'sttc')
  mkdirSync(output)
  mkdirSync(cache, { recursive: true })
  const parents = root ? [root] : [modules, join(modules, '.cache')]
  const state = join(context.rootDir, '.snz')
  const roots = new Map([...parents, output, cache, state].map((path) => [path, directoryId(path)]))
  // Publication moves the previous dist aside and deletes it on success.
  function publishedId() {
    if (!dryRun && lstatSync(context.distDir, { throwIfNoEntry: false })) return directoryId(context.distDir)
  }
  const published = publishedId()
  function changed(): never {
    throw new UnsafeBuildPath('Repair paths changed during the build.')
  }
  function checkRoots() {
    for (const [path, id] of roots) if (directoryId(path) !== id) changed()
  }
  function remove(path: string) {
    checkRoots()
    rmSync(path, { recursive: true })
    roots.delete(path)
  }

  // No renderer writes occur during collection compilation. Check each entry before
  // descending, so a replacement directory is neither traversed nor removed.
  function scan(expected?: Map<string, string>) {
    checkRoots()
    const entries = expected ?? new Map<string, string>()
    function visit(path: string, optional = false) {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!stat && optional) return
      if (!stat || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n))) changed()
      const id = [stat.dev, stat.ino, stat.ctimeNs].join(':')
      if (expected) {
        if (expected.get(path) !== id) changed()
        expected.delete(path)
      } else entries.set(path, id)
      if (stat.isDirectory()) {
        for (const name of readdirSync(path)) visit(join(path, name))
      }
    }
    visit(output)
    visit(cache)
    visit(join(state, 'components-catalog.md'), true)
    visit(context.distDir, true)
    if (expected?.size) changed()
    return entries
  }

  let owned = true
  return {
    context: {
      ...context,
      get distDir() {
        checkRoots()
        return output
      },
      imageCacheRoot: cache,
      beforeLoad() {
        owned = false
        const entries = scan()
        return () => {
          scan(entries)
          owned = true
        }
      },
    },
    checkPublication() {
      checkRoots()
      if (publishedId() !== published) changed()
    },
    cleanup() {
      if (!owned) return
      remove(output)
      if (root) {
        remove(cache)
        checkRoots()
        rmdirSync(root)
      }
    },
  }
}

function stagedDistDir(context: BuildContext) {
  return `${context.distDir}.__next-${process.pid}-${Date.now()}`
}

function backupDistDir(context: BuildContext) {
  return `${context.distDir}.__prev-${process.pid}-${Date.now()}`
}

function withDistDir(context: BuildContext, distDir: string): BuildContext {
  return { ...context, distDir }
}

async function publishStagedDist(context: BuildContext, stageDir: string) {
  const backupDir = backupDistDir(context)
  const backedUp = await exists(context.distDir)
  if (backedUp) await rename(context.distDir, backupDir)
  try {
    await rename(stageDir, context.distDir)
    return backedUp ? backupDir : null
  } catch (err) {
    if (backedUp) await rename(backupDir, context.distDir)
    throw err
  }
}

async function restorePublishedDist(context: BuildContext, backupDir: string, launch?: LaunchReport) {
  try {
    await rm(context.distDir, { recursive: true, force: true })
    if (launch) launch.published = false
  } catch {
    // Still try to rename the backup over an empty directory.
  }
  if (await exists(backupDir)) await rename(backupDir, context.distDir)
}

async function seedBuildCache(previousDist: string, stageDir: string, projectRoot: string) {
  const previousImages = join(previousDist, 'assets', 'images')
  const stageImages = join(stageDir, 'assets', 'images')
  await copyTree(previousImages, stageImages, (relPath) => {
    const rel = relPath.replace(/\\/g, '/')
    return !rel.endsWith('.webp')
  })

  if (await Bun.file(sourceOgImagePath(projectRoot)).exists()) {
    for (const rel of ['og.webp', 'og.png']) {
      const source = join(previousDist, 'assets', rel)
      if (!(await Bun.file(source).exists())) continue
      const target = join(stageDir, 'assets', rel)
      await mkdir(join(target, '..'), { recursive: true })
      await Bun.write(target, Bun.file(source))
    }
  }
}

export async function build(options: BuildOptions = {}): Promise<BuildResult> {
  return checkedBuild(options)
}

/** Internal repair only. Revalidate after any lock wait, before staging or cache writes. */
type Repair = { validate: () => void; dryRun: boolean }
export function buildForRepair(options: BuildOptions, repair: Repair) {
  return checkedBuild(options, undefined, undefined, undefined, repair)
}

/** Internal inspection only. A failed check never returns dependency evidence. */
export async function buildWithDependencies(options: BuildOptions = {}) {
  const context = options.context ?? createBuildContext(options)
  const capture = { current: new DependencyCapture(context.rootDir), siteUrl: '' }
  const result = await checkedBuild({ ...options, context }, undefined, undefined, capture)
  return { ...result, dependencies: capture.current.result(capture.siteUrl) }
}

type FeedSource = { site: SiteConfig; posts: FeedPost[] }
export type Publication = FeedSource & { dist: string; routes: string[] }
export type LaunchReport = { checks?: CheckReport; published: boolean; lockCleanupFailed: boolean }

/** Internal discovery only. Compare the checked publication before releasing the build lock. */
export async function buildForDiscovery<T>(
  options: BuildOptions,
  compare: (publication: Publication) => T,
  launch?: LaunchReport,
) {
  let result: { value: T } | undefined
  await checkedBuild(options, undefined, undefined, undefined, undefined, {
    launch,
    published(publication) {
      result = { value: compare(publication) }
    },
  })
  if (!result) throw new Error('Missing discovery result')
  return result.value
}

const superseded = Symbol('superseded dev build')

type Edit = { source: string; snapshot: Snapshot }
async function checkedBuild(
  options: BuildOptions,
  current?: () => Promise<boolean>,
  edit?: Edit,
  inspection?: { current: DependencyCapture; siteUrl: string },
  repair?: Repair,
  discovery?: {
    source?: FeedSource
    published: (publication: Publication) => void
    launch?: LaunchReport
  },
): Promise<BuildResult> {
  const context = options.context ?? createBuildContext(options)
  const logger = options.logger ?? console
  const totalStarted = performance.now()
  const lockStarted = performance.now()
  const lock = await acquireBuildLock(context)
  const lockMs = Math.round(performance.now() - lockStarted)
  const preview = repair?.dryRun
  let stage: ReturnType<typeof repairStage> | undefined
  let normalStage: string | undefined
  let backupDir: string | null = null
  let result: BuildResult

  try {
    lock.check()
    repair?.validate()
    let stageContext
    if (repair) {
      stage = repairStage(context, repair.dryRun)
      stageContext = stage.context
    } else {
      normalStage = stagedDistDir(context)
      await rm(normalStage, { recursive: true, force: true })
      stageContext = withDistDir(context, normalStage)
    }
    const stageDir = stageContext.distDir
    const capture =
      process.send &&
      (current || process.argv.includes('--dev-snapshot')) &&
      process.env.SNZ_DEV === '1' &&
      !context.flags.launch &&
      !context.flags.allowBrokenLinks
    let snapshot: Snapshot | undefined
    function remember(state: Snapshot) {
      snapshot = state
    }
    let changed: Awaited<ReturnType<typeof stageText>>
    let styled: Awaited<ReturnType<typeof stageStyles>>
    if (capture && current && edit?.source === 'src/styles.css') {
      styled = await stageStyles(context, stageContext, edit.snapshot, lock.check).catch(() => undefined)
      if (styled) snapshot = styled.snapshot
      else await rm(stageDir, { recursive: true, force: true })
    } else if (capture && current && edit) {
      // A page publication changes the inputs covered by the stylesheet proof.
      delete edit.snapshot.styles
      snapshot = edit.snapshot
      changed = await stageText(context, stageDir, edit.source, snapshot, writeStaticRoutes).catch(() => undefined)
      if (!changed) {
        snapshot = undefined
        await rm(stageDir, { recursive: true, force: true })
      }
    }
    let t = performance.now()
    let report
    if (changed) {
      result = { timings: {}, routes: [changed.slug], totalMs: 0 }
      report = changed.report
    } else if (styled) {
      result = { timings: {}, routes: styled.routes, totalMs: 0 }
      report = styled.report
      for (const warning of styled.warnings) logger.warn(warning)
    } else {
      if (!preview) await seedBuildCache(context.distDir, stageDir, context.rootDir)
      const linkSources = new Map<string, BuildErrorFrame | null>()
      const { generated, ...summary } = await buildInto(
        stageContext,
        logger,
        linkSources,
        lock.check,
        undefined,
        capture ? remember : undefined,
        inspection,
        discovery,
      )

      result = summary
      // A dev request can arrive during validation. Never serve a build that may still fail checks.
      t = performance.now()
      // Launch checks run loaders again and catch their errors. Verify ownership outside that catch.
      const afterLaunch = context.flags.launch ? stage?.context.beforeLoad() : undefined
      report = await runChecks({
        context: stageContext,
        allowBrokenLinks: context.flags.allowBrokenLinks,
        launch: context.flags.launch,
        validatedBuildInputs: true,
        generated,
        linkSources,
      }).finally(afterLaunch)
    }
    const publicPath = (message: string) => message.replaceAll(stageDir, () => context.distDir)
    report.errors = report.errors.map(publicPath)
    report.warnings = report.warnings.map(publicPath)
    result.timings.lock = lockMs
    if (discovery?.launch) discovery.launch.checks = report
    await failOnReport(report, logger)
    result.timings.check = Math.round(performance.now() - t)
    t = performance.now()
    // Fingerprint the checked stage before exposing it to writes in dist.
    if (snapshot && !changed) {
      try {
        snapshot.output = outputStamp(stageDir)()
      } catch {
        snapshot = undefined
      }
    }
    if (current && !(await current())) throw superseded
    lock.check()
    if (!preview) {
      stage?.checkPublication()
      if (changed) publishText(context.distDir, stageDir, changed.files)
      else {
        backupDir = await publishStagedDist(context, stageDir)
        if (discovery?.launch) discovery.launch.published = true
        stage = undefined // The stage has moved, even on first publication without a backup.
      }
    }
    if (discovery?.source) discovery.published({ ...discovery.source, dist: context.distDir, routes: result.routes })
    if (snapshot && process.send) {
      try {
        if (changed) snapshot.output = changed.stamp(changed.files)
        process.send(JSON.stringify(snapshot))
      } catch {}
    }
    if (!preview) result.timings.publish = Math.round(performance.now() - t)
    result.totalMs = Math.round(performance.now() - totalStarted)
    if (process.argv.includes('--profile')) {
      logger.log(
        Object.entries(result.timings)
          .map(([k, v]) => `${k} ${v}ms`)
          .join(' · ') + ` · total ${result.totalMs}ms`,
      )
    } else {
      logger.log(
        `built ${styled ? 'styles' : changed ? '1 route' : result.routes.length + ' routes'} in ${result.totalMs}ms`,
      )
    }
    // Delete only on success. A failed restore must leave the backup intact.
    if (backupDir) await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    return result
  } catch (err) {
    if (backupDir) {
      await restorePublishedDist(context, backupDir, discovery?.launch)
      if (discovery?.launch) discovery.launch.published = false
    }
    throw err
  } finally {
    try {
      stage?.cleanup()
      if (normalStage)
        await rm(normalStage, { recursive: true, force: true }).catch((error: unknown) => {
          if (current) throw error
        })
    } finally {
      // Verification reports cleanup separately, preserving either the publication or the original failure.
      if (!discovery?.launch) lock.release()
      else {
        try {
          lock.release()
        } catch {
          discovery.launch.lockCleanupFailed = true
        }
      }
    }
  }
}

async function buildInto(
  context: BuildContext & { imageCacheRoot?: string; beforeLoad?: () => () => void },
  logger: BuildLogger,
  linkSources: Map<string, BuildErrorFrame | null>,
  checkLock: () => void,
  encodePlan?: Record<string, ImageEncodeOptions>,
  capture?: (snapshot: Snapshot) => void,
  inspection?: { current: DependencyCapture; siteUrl: string },
  discovery?: { source?: FeedSource },
): Promise<BuildResult & { generated: Set<string> }> {
  assertImageApi()
  const inputs = capture && styleInputs(context)
  const outputs = inputs && styleOutputs(context.distDir)
  const dependencies = inspection?.current

  const t0 = performance.now()
  const timings: Record<string, number> = {}
  const tick = (label: string, start: number) => {
    timings[label] = Math.round(performance.now() - start)
  }

  let t = performance.now()
  const site = await loadSiteConfig(context.siteFile)
  const languages = site[localization]
  if (inspection) inspection.siteUrl = site.url
  const {
    cssBlocks,
    templates,
    schemas,
    scripts: componentScripts,
    data: componentData,
  } = await prepareComponents(context.componentsDir, context.rootDir, dependencies?.data)
  if (dependencies) for (const [name, { schema }] of schemas) if (schema?.map) dependencies.schema(name, schema.map)
  tick('components', t)
  let imageMeta: Record<string, ImageMeta> = {}
  // Keep the shell's undefined route distinct from valid slugs such as "__shell__".
  const instancesByRoute = new Map<string | undefined, ComposeInstance[]>()
  const componentUseCounts = new Map<string, number>()
  const scriptComponentNames = new Set(componentScripts.keys())
  const composer = createComposer(
    templates,
    schemas,
    () => imageMeta,
    (inst) => {
      dependencies?.instance(inst)
      const instances = instancesByRoute.get(inst.route)
      if (instances) instances.push(inst)
      else instancesByRoute.set(inst.route, [inst])
      componentUseCounts.set(inst.name, (componentUseCounts.get(inst.name) ?? 0) + 1)
    },
    scriptComponentNames,
    componentData,
    { inMemory: { site, year: buildYear() }, linkSources, onImage: dependencies?.image },
  )

  // The stage is unique. It may contain only validated image-cache artifacts seeded by build().
  await mkdir(context.distDir, { recursive: true })

  // Images first — fs.cp(recursive: true) on sibling dirs has been observed to race with
  // subsequent writes (variants get truncated). Encoding before any cp call avoids it.
  t = performance.now()
  const writtenImages = await scanWrittenImages(context.srcDir, templates, dependencies)
  // Only composed routes tell which options an image renders with. When a tag sets its own, a first pass composes
  // them without writing assets, and a second one builds with the result.
  const planOnly =
    !encodePlan &&
    writtenImages.some(
      ({ max, quality, preview }) => preview || max !== DEFAULT_IMAGE_MAX || quality !== DEFAULT_IMAGE_QUALITY,
    )
  const imageRoots = await imageSourceRoots(context.rootDir)
  const imagesDist = join(context.distDir, 'assets', 'images')
  // Build cache, not public output. Vercel keeps node_modules between builds, so this survives deploys.
  const imageCacheRoot = context.imageCacheRoot ?? join(context.rootDir, 'node_modules', '.cache', 'sttc')
  const assetsDist = join(context.distDir, 'assets')
  await mkdir(imagesDist, { recursive: true })
  await assertUniqueImageNames(...imageRoots)
  // (Variant pruning intentionally removed — it raced with the cache check in processImages.
  // Stale variants are harmless: srcset only references widths the current sidecar reports.)
  if (planOnly) {
    for (const name of await masterNames(imageRoots)) imageMeta[name] = { width: 1, height: 1 }
  } else {
    imageMeta = await processImageSources(imageRoots, imagesDist, join(imageCacheRoot, 'images'), encodePlan, logger)
    await pruneStaleImages(imagesDist, join(imageCacheRoot, 'images'), Object.keys(imageMeta))
    await processOgImage(sourceOgImagePath(context.rootDir), assetsDist, imageCacheRoot, logger)
  }
  dependencies?.images(imageRoots, imageMeta)
  tick('images', t)

  t = performance.now()
  const hasGlobalStyles =
    !planOnly &&
    (await copyAssetsTo(context.rootDir, context.distDir, {
      scroll: site.scroll ?? 'lenis',
    }))
  const projectCss = hasGlobalStyles
    ? await bundleProjectCss(
        sourceStylesFile(context.rootDir),
        sourceStylesDir(context.rootDir),
        join(context.distDir, 'assets', 'css'),
        dependencies?.style,
      )
    : null
  tick('assets', t)

  t = performance.now()
  const componentsCssDir = join(context.distDir, 'assets', 'css')
  const scriptBlocks: ScriptBlock[] = []
  const rawShell = markLines(await readFile(context.shellFile, 'utf8'), 'links')
  const variants = new Map<string | undefined, string>()
  let shellScripts: ScriptBlock[] = []
  async function prepareShell(locale?: string) {
    const { html, blocks } = shellSource(rawShell, locale)
    if (variants.size && !Bun.deepEquals(blocks, shellScripts))
      throw new BuildError('Inline shell head scripts must be shared across languages', {
        file: 'src/shell.html',
        hint: 'Move language-specific behavior into a component script in the selected branch.',
      })
    shellScripts = blocks
    variants.set(locale, await composer.prepareShellSource(html, locale, rawShell))
  }
  // Localized sites need the final inventory to know which variants contribute assets.
  if (!languages) await prepareShell()
  tick('shell-css', t)

  t = performance.now()
  const routeGraph = new RouteGraph({
    composer,
    instancesFor: (slug) => instancesByRoute.get(slug) ?? [],
  })

  const sourceRoutes = await discoverSourceRoutes({ srcDir: context.srcDir })
  const staticOwners = sourceRoutes.map((route) => ({
    slug: route.slug,
    kind: 'static' as const,
    source: route.sourceRel,
  }))
  for (const owner of staticOwners) routeGraph.register(owner)

  const structures = new Map<string, string>()
  const pageHashes: string[] = []
  const routeScripts = await mapConcurrent(sourceRoutes, IO_CONCURRENCY, async (route, index) => {
    const source = readFileSync(route.sourcePath, 'utf8')
    if (inputs) pageHashes.push(pageInput(route.sourceRel, source))
    const structure = capture && pageMarkup(source)
    if (structure) structures.set(route.slug, structure)
    const routeRaw = markLines(source, 'links')
    const { html: routeHtml, data: routeData } = await extractTemplateData(routeRaw, {
      file: route.sourceRel,
      onData: dependencies?.data,
      projectRoot: context.rootDir,
    })
    const { body: withoutScripts, scripts } = extractRouteTopScripts(routeHtml, route.sourceRel)
    const { html: body, css } = extractRouteStyleBlocks(withoutScripts)
    const cssAsset = !planOnly && (await bundleRouteCss(route.slug, css, componentsCssDir, outputs?.writeSync))
    if (cssAsset) dependencies?.routeStyles.add(route.sourceRel)
    await routeGraph.compose(staticOwners[index]!, body, {
      headLinks: cssAsset ? [routeCssLink(cssAsset)] : undefined,
      data: { site, ...routeData },
      index,
    })
    return routeScriptBlocks(route.slug, scripts, route.sourceRel)
  })
  scriptBlocks.push(...routeScripts.flat())

  const redirectConfig = languages && site.redirects ? await readRedirectConfig(context.rootDir) : undefined
  const redirectSlugs = redirectConfig === undefined ? undefined : redirectSourceSlugs(redirectConfig)
  const feedBodies = new Map<string, PostBody>()
  const afterLoad = context.beforeLoad?.()
  const contentRoutes = await compileContentFrom({
    feedBodies,
    rootDir: context.rootDir,
    srcDir: context.srcDir,
    siteUrl: site.url,
    localized: !!languages,
    redirectSlugs,
    markLinks: true,
    dependencies,
  }).finally(afterLoad)
  const contentByslug = new Map<string, ContentRoute>()
  const contentStart = sourceRoutes.length
  for (const route of contentRoutes) {
    contentByslug.set(route.slug, route)
    routeGraph.register({ slug: route.slug, kind: 'content', source: route.source })
  }
  await mapConcurrent(contentRoutes, IO_CONCURRENCY, async (route, index) => {
    const owner = { slug: route.slug, kind: 'content' as const, source: route.source }
    const composed = routeGraph.compose(owner, route.body, {
      post: feedBodies.get(route.slug),
      // Sitemap lastmod is honest only for content: front-matter dates, never file mtimes.
      lastModified: contentDateModified(route) ?? isoDate(route.data.date),
      index: contentStart + index,
    })
    await composed.catch((error: unknown) => {
      throw withSourceLines(error, route)
    })
  })

  tick('routes', t)

  t = performance.now()
  const composed = new Map<string, RouteRecord>()
  for (const record of routeGraph.records()) composed.set(record.slug, record)

  // Auto-generate the posts index + /tags/{tag}/ + /tags/ index from public posts only.
  const posts = contentRoutes.filter((route) => {
    const record = composed.get(route.slug)
    return record && isPublicPost(route, { localized: !!languages, unlisted: record.unlisted })
  })
  const postsRoute = (await loadContentCollections(context.rootDir)).find((c) => c.name === 'posts')!.route
  if (posts.length) for (const name of ['feed.xml', 'feed.json']) routeGraph.reserve(name)
  await autoGenerateIndexes(routeGraph, posts, { srcDir: context.srcDir, route: postsRoute })
  const routeRecords = routeGraph.records()
  if (languages) {
    languages.validate(
      routeRecords.map(({ slug, unlisted }) => ({ slug, unlisted, draft: contentByslug.get(slug)?.draft })),
    )
    for (const { locale } of routeRecords) if (!variants.has(locale)) await prepareShell(locale)
  }
  const imageOptions = renderedImageOptions(instancesByRoute, writtenImages)
  // A forwarded or Markdown value below the default shows only here, and those images are too large by now.
  const isOversized = (name: string) => {
    const { max, quality } = imageOptions[name] ?? { max: DEFAULT_IMAGE_MAX, quality: DEFAULT_IMAGE_QUALITY }
    return max !== DEFAULT_IMAGE_MAX || quality !== DEFAULT_IMAGE_QUALITY
  }
  const images = Object.keys(imageMeta)
  const oversized = !encodePlan && !planOnly && images.some(isOversized)
  // Forwarded previews can first appear during composition. Keep the existing WebPs for the second pass.
  const missingPreview = !encodePlan && images.some((name) => imageOptions[name]?.preview)
  if (planOnly || oversized || missingPreview) {
    if (oversized) {
      const right = images.filter((name) => !isOversized(name))
      await pruneStaleImages(imagesDist, join(imageCacheRoot, 'images'), right)
    }
    linkSources.clear()
    if (inspection) inspection.current = new DependencyCapture(context.rootDir)
    const result = await buildInto(
      context,
      logger,
      linkSources,
      checkLock,
      imageOptions,
      capture,
      inspection,
      discovery,
    )
    result.timings['image-plan'] = Math.round(performance.now() - t0 - result.totalMs)
    return result
  }

  const usedComponents = new Set(componentUseCounts.keys())
  const usedCssBlocks = cssBlocks.filter(({ source }) => usedComponents.has(source.replace(/\.html$/i, '')))
  const componentsCssFile = await bundleComponentCss(usedCssBlocks, componentsCssDir, outputs?.write)
  // Component lifecycle scripts register before route scripts, but only when the component
  // occurs in the fully composed site.
  scriptBlocks.unshift(
    ...shellScripts,
    ...componentScriptBlocks(new Map([...componentScripts].filter(([name]) => usedComponents.has(name)))),
  )

  const jsDir = join(context.distDir, 'assets', 'js')
  const app = await sourceAppFile(context.rootDir)
  const noRuntime = site.runtime === 'none'
  if (noRuntime && scriptBlocks.length) runtimeRequired(scriptBlocks[0].file ?? app, scriptBlocks[0].label + ' script')
  const appJsFile = await writeAppJs(app, jsDir, scriptBlocks)
  const appPath = join(jsDir, appJsFile)
  const emptyApp = Bun.file(appPath).size === 0
  if (noRuntime) {
    if (!emptyApp) runtimeRequired(app, 'a nonempty app bundle')
    await rm(appPath)
  }
  const routerJsFile = noRuntime ? null : await writeRouterJs(sourceRouterFile(), jsDir)
  tick('app', t)

  t = performance.now()
  function finishShell(variant: string) {
    const styled = shellStyles(variant, projectCss?.filename ?? null, componentsCssFile, projectCss?.fontPreloads ?? [])
    const html =
      routerJsFile === null
        ? staticMarkup(styled, 'src/shell.html', true)
        : withHashedScripts(styled, appJsFile, routerJsFile, emptyApp)
    const shell = splitShell(html, !!languages)
    return { ...shell, html, excluded: shellExcludesMarkdown(shell.before) }
  }
  const shells = new Map<string | undefined, ReturnType<typeof finishShell>>()
  for (const [locale, variant] of variants) shells.set(locale, finishShell(variant))
  function shellFor({ locale }: RouteRecord) {
    const shell = shells.get(locale)
    if (!shell) throw new Error('Missing shell for ' + locale)
    return shell
  }
  const generated = new Set<string>()
  if (site.redirects || context.flags.launch)
    for (const { slug } of routeRecords) if (routeGraph.get(slug)?.kind === 'generated') generated.add(slug)
  if (site.redirects) {
    routeGraph.reserve('redirects.json')
    const routes = routeRecords.map(({ slug, unlisted }) => ({
      slug,
      unlisted: unlisted || contentByslug.get(slug)?.draft,
    }))
    const rules = parseRedirects(redirectConfig ?? (await readRedirectConfig(context.rootDir)), routes)
    await writeFile(join(context.distDir, 'redirects.json'), JSON.stringify(rules))
  }
  const excluded = new Set<string>()
  for (const record of routeRecords) {
    if (!shellFor(record).excluded) continue
    record.excludeMarkdown = true
    excluded.add(record.slug)
  }
  dependencies?.posts(posts)
  if (dependencies)
    for (const { slug, internalLinks } of routeRecords) {
      const owner = routeGraph.get(slug)
      if (owner) dependencies.route(owner, internalLinks, languages?.forPath(publicPathFromSlug(slug)).alternates)
    }
  await writeSitemap(context.distDir, site.url, routeRecords.filter(isPublicRoute), outputs?.write, languages)
  await writeRobots(context.distDir, site.url, site.robots?.groups, outputs?.write)
  const feedPosts = posts.map((post) => {
    const body = feedBodies.get(post.slug)
    const locale = composed.get(post.slug)?.locale
    if (!body) return locale ? { ...post, locale } : post
    return { ...post, locale, markdown: excluded.has(post.slug) ? '' : feedMarkdown(body, post.markdown) }
  })
  await writeFeeds(context.distDir, site, feedPosts)
  if (discovery) discovery.source = { site, posts: feedPosts }

  checkLock()
  await writeComponentsReadme(context.rootDir, templates, schemas)

  const routeExtrasBySlug = new Map(
    routeRecords.map((record) => [
      record.slug,
      routeSchemaExtras(record, schemas, contentByslug.get(record.slug), site),
    ]),
  )
  const schemaExtrasBySlug = new Map([...routeExtrasBySlug].map(([slug, extras]) => [slug, extras.extraJsonLd]))

  await writeDiscovery(
    context.distDir,
    {
      site,
      routes: routeRecords,
      componentSchemas: schemas,
      contentByslug,
      routeExtrasBySlug,
    },
    outputs?.write,
  )
  tick('discovery', t)

  t = performance.now()
  const titles = writeStaticRoutes(
    context.distDir,
    shellFor,
    routeRecords,
    schemaExtrasBySlug,
    site,
    noRuntime ? routeGraph : undefined,
    undefined,
    dependencies,
    outputs?.writeSync,
  )
  // A snapshot represents one shared shell and cannot prove redirect or localization ownership.
  const shared = shells.get(undefined)
  if (capture && shared && !site.redirects && !languages) {
    const pages: Record<string, string> = Object.create(null)
    for (const record of routeRecords) {
      const structure = structures.get(record.slug)
      if (structure && Object.hasOwn(titles, record.slug)) pages[record.slug] = identity(structure, record)
    }
    // A temporary content directory or CMS media root can disappear before the second source scan.
    const staticOnly = contentRoutes.length === 0 && imageRoots.length === 1 && images.length === 0 && !encodePlan
    capture({
      styles:
        staticOnly && inputs && outputs && projectCss && !noRuntime && Bun.deepEquals(inputs, styleInputs(context))
          ? { ...projectCss, reused: outputs.digest(), inputs: inputs.digest + pageDigest(pageHashes) }
          : undefined,
      shell: shared.html,
      scripts: scriptBlocks,
      images: imageMeta,
      titles,
      pages,
      year: buildYear(),
      output: '',
    })
  }
  tick('static-output', t)

  const total = Math.round(performance.now() - t0)

  return {
    timings: { ...timings },
    totalMs: total,
    routes: routeGraph.slugs(),
    generated,
  }
}

async function writeErrorPage(err: unknown, context: BuildContext = createBuildContext()) {
  const isBuild = err instanceof BuildError
  const title = isBuild ? 'Build error' : 'Build failed'
  const msg = err instanceof Error ? err.message : String(err)
  const file = isBuild ? (err.file ?? '') : ''
  const hint = isBuild ? (err.hint ?? '') : ''
  const stack = err instanceof Error ? (err.stack ?? '') : ''
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
:root { color-scheme: dark; --error-red:#ff3b30; --error-bg:#0a0a0a; --error-fg:#fafafa; --error-muted:#666; --error-card:#1c1c1c; }
* { box-sizing: border-box }
body { font: 15px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--error-bg); color: var(--error-fg); margin: 0; padding: 2rem; }
main { max-width: 60ch; margin: 4rem auto; }
.tag { display: inline-block; padding: .25em .5em; background: var(--error-red); color: white; font-weight: 600; border-radius: 4px; font-size: 12px; }
h1 { margin: .5em 0 1em; font-size: 1.5em; font-weight: 600; text-wrap: balance; }
.file { color: var(--error-muted); margin-bottom: 1.5em; }
.hint { padding: 1em; background: var(--error-card); border-left: 2px solid var(--error-red); border-radius: 4px; margin-bottom: 1.5em; }
.hint::before { content: 'hint: '; color: var(--error-muted); }
pre { background: var(--error-card); padding: 1em; border-radius: 4px; overflow-x: auto; font-size: 12px; color: var(--error-muted); }
.refresh { margin-top: 2em; color: var(--error-muted); font-size: 13px; }
</style>
</head>
<body>
<main>
  <span class="tag">${escapeHtml(title)}</span>
  <h1>${escapeHtml(msg)}</h1>
  ${file ? `<p class="file">${escapeHtml(file)}</p>` : ''}
  ${hint ? `<div class="hint">${escapeHtml(hint)}</div>` : ''}
  ${stack ? `<details><summary>Stack</summary><pre>${escapeHtml(stack)}</pre></details>` : ''}
  <p class="refresh">Save a file to retry. This page is served by the dev server while the build is broken.</p>
</main>
</body>
</html>`
  try {
    await mkdir(context.distDir, { recursive: true })
    await writeFile(join(context.distDir, '__build-error.html'), html)
    return true
  } catch {
    return false
  }
}

export async function runBuildCli(command: 'build' | 'check' = 'build', current?: () => Promise<boolean>, edit?: Edit) {
  const json = process.argv.includes('--json')
  const warnings: string[] = []
  const logger: BuildLogger = json
    ? {
        log: () => {},
        warn: (message) => {
          warnings.push(message)
        },
      }
    : console
  const context = createBuildContext()
  try {
    const result = await checkedBuild({ context, logger }, current, edit)
    // Clear any previous error banner
    try {
      await rm(join(context.distDir, '__build-error.html'), { force: true })
    } catch (error) {
      if (current) throw error
    }
    if (json)
      printJsonResult(
        command,
        [],
        warnings,
        process.argv.includes('--profile') ? { timings: result.timings, totalMs: result.totalMs } : undefined,
      )
    return true
  } catch (err) {
    if (err === superseded || (current && !(await current()))) return
    const reported = await writeErrorPage(err, context)
    if (json) {
      printJsonResult(command, [diagnostic(err)], warnings)
    } else if (err instanceof BuildError) {
      console.error(err.toPretty())
    } else {
      console.error(err)
    }
    process.exitCode = 1
    if (reported) return false
  }
}

if (import.meta.main) {
  const success = await runBuildCli()
  if (success !== undefined && process.argv.includes('--dev-snapshot')) process.send?.(success)
}
