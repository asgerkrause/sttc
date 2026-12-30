import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs'
import { dirname, join, sep } from 'path'
import { publicMarkdownPathFromSlug, publicPathFromSlug, routeMarkdownPathFromSlug } from '../runtime/lib/paths.js'
import type { BuildContext } from './build-context'
import { checkPageEdit } from './check'
import { prepareComponents } from './components'
import { createComposer, type ComposeInstance } from './compose'
import { llmsHeading, routeMarkdown, routeSchemaExtras, type RouteRecord } from './discovery'
import { bundleProjectCss, type ProjectCssAsset } from './extract-css'
import { writeAppJs, type ScriptBlock } from './extract-js'
import type { ImageMeta } from './images'
import { htmlToMarkdown } from './markdown-output'
import { sourceAppFile, sourceStylesFile, sourceStylesDir } from './paths'
import { RouteGraph } from './route-graph'
import type { JsonLdNode, SiteConfig } from './seo'
import { loadSiteConfig, parseSiteConfig } from './site-config'
import { buildYear, slugFromPageRel } from './source-files'
import { htmlTokens, markLines } from './tags'

// Sent only between the dev server and its own children. No disk cache survives a restart.
export type Snapshot = {
  styles?: ProjectCssAsset & { inputs: string; reused: string }
  shell: string
  scripts: ScriptBlock[]
  images: Record<string, ImageMeta>
  titles: Record<string, string>
  pages: Record<string, string>
  year: string
  output: string
}

function digest(value: unknown) {
  return Bun.CryptoHasher.hash('sha256', JSON.stringify(value), 'hex')
}

// Keep every tag (including component attributes), comment and the entire head.
// Scripts, route CSS and template expressions need the full extraction pipeline.
export function pageMarkup(source: string) {
  if (/[{}]|<\/?(?:script|style)\b/i.test(source)) return
  const tags = []
  let end = 0
  for (const token of htmlTokens(source)) {
    if (token.kind === 'broken' || token.index < end || source.slice(end, token.index).includes('<')) return
    tags.push(source.slice(token.index, token.end))
    end = token.end
    if (token.kind === 'close' && token.name.toLowerCase() === 'head') tags.push(source.slice(0, end))
  }
  if (!source.slice(end).includes('<')) return digest(tags)
}

export function identity(markup: string, { renderedHtml: _html, renderedBody: _body, ...record }: RouteRecord) {
  return digest([markup, record])
}

// Publication itself changes root ctime. Compare it only within a single read window.
export function outputRootStamp(dir: string) {
  const root = lstatSync(dir, { bigint: true })
  if (!root.isDirectory()) throw new Error('Missing output directory')
  return [root.dev, root.ino, root.ctimeNs].join(':')
}

// Detect another publisher, missing files and out-of-band writes without rereading pages.
export function outputStamp(dir: string) {
  const paths = Array.from(new Bun.Glob('**/*').scanSync({ cwd: dir, onlyFiles: false, dot: true })).sort()
  paths.unshift('')
  // Keep the sorted names fixed and hash metadata without formatting thousands of numbers.
  const names = digest(paths)
  const metadata = new Float64Array(paths.length * 3)
  function update(index: number) {
    if (index < 0) throw new Error('Missing output')
    const entry = lstatSync(index === 0 ? dir : dir + sep + paths[index])
    if (entry.isSymbolicLink()) throw new Error('Linked output')
    metadata[index * 3] = entry.ino
    // Publishing renames only the root, changing its ctime without changing its contents.
    metadata[index * 3 + 1] = index === 0 ? entry.mtimeMs : entry.ctimeMs
    metadata[index * 3 + 2] = entry.size
  }
  for (let i = 0; i < paths.length; i++) update(i)
  return (files: string[] = []) => {
    for (const file of files) {
      const path = file.replace(/^\//, '').replaceAll('/', sep)
      const parent = dirname(path)
      update(paths.indexOf(path))
      update(parent === '.' ? 0 : paths.indexOf(parent))
    }
    return names + Bun.CryptoHasher.hash('sha256', metadata, 'hex')
  }
}

type WriteRoutes = (
  dir: string,
  shell: string,
  records: RouteRecord[],
  extras: Map<string, JsonLdNode[]>,
  site: SiteConfig,
  staticRoutes: RouteGraph | undefined,
  titles: Record<string, string>,
) => void

// Exercise lazy renderer code while the prepared child is idle. No project input,
// output or bundle is opened, and no render result is reused by the real build.
export async function warmPageRenderer() {
  const site = parseSiteConfig('{"name":"Preview","url":"https://example.com","description":"Preview"}')
  const composer = createComposer(
    new Map([['Content', '<div>{{slot}}</div>']]),
    new Map(),
    () => ({}),
    undefined,
    undefined,
    undefined,
    { inMemory: { site, year: '2000' } },
  )
  const graph = new RouteGraph({ composer })
  const raw = '<head><SEO title="Preview" /></head><Content><h1>Preview</h1><p>Text</p></Content>'
  const structure = pageMarkup(raw)
  const { html } = await graph.compose(
    { kind: 'static', slug: 'preview', source: 'src/pages/preview.html' },
    markLines(raw, 'links').trim(),
    { data: { site } },
  )
  if (structure) identity(structure, graph.records()[0])
  checkPageEdit('preview/index.html', html, html, site.url)
  htmlToMarkdown(html)
}

export async function stageText(
  context: BuildContext,
  stage: string,
  source: string,
  snapshot: Snapshot,
  writeRoutes: WriteRoutes,
) {
  const { rootDir, distDir } = context
  const slug = slugFromPageRel(source.slice('src/pages/'.length))
  if (!Object.hasOwn(snapshot.pages, slug) || snapshot.year !== buildYear()) return
  const raw = readFileSync(join(rootDir, source), 'utf8')
  const structure = pageMarkup(raw)
  if (!structure) return

  const site = await loadSiteConfig(context.siteFile)
  const { templates, schemas, scripts, data } = await prepareComponents(context.componentsDir, rootDir)
  const instances: ComposeInstance[] = []
  const composer = createComposer(
    templates,
    schemas,
    () => snapshot.images,
    (inst) => instances.push(inst),
    new Set(scripts.keys()),
    data,
    { siteFile: context.siteFile },
  )
  const graph = new RouteGraph({ composer, instancesFor: () => instances })
  await graph.compose({ kind: 'static', slug, source }, markLines(raw, 'links').trim(), { data: { site } })
  const [record] = graph.records()
  if (identity(structure, record) !== snapshot.pages[slug]) return

  // Package resolution, public env and CSS imports can change outside the watched tree.
  // Wait for both writers before a fallback removes the stage.
  const js = join(stage, 'assets/js')
  const css = join(stage, 'assets/css')
  const [app, styles] = await Promise.allSettled([
    writeAppJs(await sourceAppFile(rootDir), js, snapshot.scripts),
    bundleProjectCss(sourceStylesFile(rootDir), sourceStylesDir(rootDir), css),
  ])
  if (app.status === 'rejected' || styles.status === 'rejected') return

  const rootStamp = outputRootStamp(distDir)
  const stamp = outputStamp(distDir)
  if (stamp() !== snapshot.output) return
  const reused: string[] = []
  function read(file: string) {
    reused.push(file)
    return readFileSync(join(distDir, file))
  }
  for (const name of readdirSync(js)) {
    const bytes = readFileSync(join(js, name))
    if (site.runtime === 'none' && name === app.value && !bytes.length) continue
    if (!bytes.equals(read(join('assets/js', name)))) return
  }
  if (styles.value) {
    const { filename } = styles.value
    if (!readFileSync(join(css, filename)).equals(read(join('assets/css', filename)))) return
  }

  const extras = routeSchemaExtras(record, schemas, undefined, site)
  writeRoutes(
    stage,
    snapshot.shell,
    [record],
    new Map([[slug, extras.extraJsonLd]]),
    site,
    site.runtime === 'none' ? graph : undefined,
    snapshot.titles,
  )
  const html = join(publicPathFromSlug(slug), 'index.html')
  const report = checkPageEdit(
    join(distDir, html),
    read(html).toString(),
    readFileSync(join(stage, html), 'utf8'),
    site.url,
  )
  if (!report) return

  const route = routeMarkdownPathFromSlug(slug)
  const alias = publicMarkdownPathFromSlug(slug)
  const markdown = routeMarkdown(record) + '\n'
  const full = read('llms-full.txt').toString()
  const header = llmsHeading(site, record) + '\n'
  const section = header + read(route).toString()
  // Refresh only reused paths to catch writes between the scan and the reads.
  if (stamp(reused) !== snapshot.output || outputRootStamp(distDir) !== rootStamp) return
  const at = full.indexOf(section)
  if (at < 0 || at !== full.lastIndexOf(section)) return
  for (const path of [route, alias]) {
    mkdirSync(dirname(join(stage, path)), { recursive: true })
    writeFileSync(join(stage, path), markdown)
  }
  writeFileSync(join(stage, 'llms-full.txt'), full.slice(0, at) + header + markdown + full.slice(at + section.length))
  return { files: [route, alias, 'llms-full.txt', html], stamp, slug, report }
}

export function publishText(dist: string, stage: string, files: string[]) {
  // Each replacement is atomic. Dev holds requests across the batch and recovers
  // a dead publisher with a full build. A normal I/O failure rolls back here.
  const backups = new Map<string, string>()
  try {
    for (const file of files) {
      const target = join(dist, file)
      const backup = join(stage, 'backup-' + backups.size)
      copyFileSync(target, backup)
      renameSync(join(stage, file), target)
      backups.set(target, backup)
    }
  } catch (error) {
    for (const [target, backup] of backups) renameSync(backup, target)
    throw error
  }
}
