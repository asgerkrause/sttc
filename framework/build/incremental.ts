import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs'
import { dirname, join, sep } from 'path'
import { publicMarkdownPathFromSlug, publicPathFromSlug, routeMarkdownPathFromSlug } from '../runtime/lib/paths.js'
import type { BuildContext } from './build-context'
import { checkPageEdit } from './check'
import { prepareComponents } from './components'
import { createComposer, type ComposeInstance } from './compose'
import { llmsHeading, routeSchemaExtras, type RouteRecord } from './discovery'
import { bundleProjectCss } from './extract-css'
import { writeAppJs, type ScriptBlock } from './extract-js'
import type { ImageMeta } from './images'
import { htmlToMarkdown } from './markdown-output'
import { sourceAppFile, sourceStylesFile, sourceStylesDir } from './paths'
import { RouteGraph } from './route-graph'
import type { JsonLdNode, SiteConfig } from './seo'
import { loadSiteConfig } from './site-config'
import { buildYear, slugFromPageRel } from './source-files'
import { htmlTokens, markLines } from './tags'

// Sent only between the dev server and its own children. No disk cache survives a restart.
export type Snapshot = {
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

export function identity(markup: string, { renderedHtml: _html, ...record }: RouteRecord) {
  return digest([markup, record])
}

// Detect another publisher, missing files and out-of-band writes without rereading pages.
export function outputStamp(dir: string) {
  const paths = Array.from(new Bun.Glob('**/*').scanSync({ cwd: dir, onlyFiles: false, dot: true })).sort()
  const stamps = new Map<string, string>()
  function update(path: string) {
    const entry = lstatSync(join(dir, path))
    if (entry.isSymbolicLink()) throw new Error('Linked output')
    stamps.set(path, [path, entry.ino, entry.ctimeMs, entry.size].join(':'))
  }
  update('')
  for (const path of paths) update(path)
  return (files: string[] = []) => {
    for (const file of files) {
      const path = file.replace(/^\//, '').replaceAll('/', sep)
      update(path)
      update(dirname(path) === '.' ? '' : dirname(path))
    }
    return digest([...stamps.values()])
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
  const stamp = outputStamp(distDir)
  if (stamp() !== snapshot.output) return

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

  // Package resolution and public env can change without a watched source event.
  const js = join(stage, 'assets/js')
  const app = await writeAppJs(await sourceAppFile(rootDir), js, snapshot.scripts)
  for (const name of readdirSync(js)) {
    const bytes = readFileSync(join(js, name))
    if (site.runtime === 'none' && name === app && !bytes.length) continue
    if (!bytes.equals(readFileSync(join(distDir, 'assets/js', name)))) return
  }

  // CSS imports can resolve outside the watched style tree, even to the edited page.
  const css = join(stage, 'assets/css')
  const styles = await bundleProjectCss(sourceStylesFile(rootDir), sourceStylesDir(rootDir), css)
  if (
    styles &&
    !readFileSync(join(css, styles.filename)).equals(readFileSync(join(distDir, 'assets/css', styles.filename)))
  )
    return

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
  const read = (file: string) => readFileSync(join(distDir, file), 'utf8')
  const report = checkPageEdit(join(distDir, html), read(html), readFileSync(join(stage, html), 'utf8'), site.url)
  if (!report) return

  const route = routeMarkdownPathFromSlug(slug)
  const alias = publicMarkdownPathFromSlug(slug)
  const markdown = htmlToMarkdown(record.renderedHtml ?? '') + '\n'
  const full = read('llms-full.txt')
  const header = llmsHeading(site, record) + '\n'
  const section = header + read(route)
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
