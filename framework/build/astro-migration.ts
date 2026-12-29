import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'
import { BuildError } from './errors'
import { ensureHeadingIds } from './heading-ids'

type Entry = { path: string; route?: string; reason?: string }
type Page = { html: string; links: string[] }
type Options = { target?: string; write?: boolean }

function manual(path: string) {
  if (path.startsWith('astro.config.')) return 'Review integrations, redirects and routing configuration'
  if (path.startsWith('src/layouts/')) return 'Port layout to the shell'
  if (path.startsWith('src/components/')) return 'Port component and its behavior'
  if (/\.[cm]?[jt]sx?$/.test(path)) return 'Review script or endpoint'
  if (/\.(css|scss|sass|less)$/.test(path)) return 'Port styles'
  if (/^(public|src\/assets)\//.test(path)) return 'Check asset paths and public output'
  return 'Review unsupported file'
}

// Recognize the entire document. Never strip unknown syntax to obtain a match.
function convert(text: string): Page | string {
  if (/^\s*---/.test(text)) return 'Review Astro frontmatter and imports'
  if (/<script\b/i.test(text)) return 'Port page script'
  if (/<style\b/i.test(text)) return 'Port page styles'
  if (/<[A-Z]/.test(text)) return 'Review component or layout'
  if (/[{}]/.test(text)) return 'Resolve dynamic expressions'
  for (const char of text) if (char < ' ' && !'\t\n\r'.includes(char)) return 'Unexpected control character'
  if (/[^\S \t\r\n]/.test(text)) return 'Ambiguous whitespace'
  const document =
    /^\s*<html>\s*<head>\s*<title>([^<>&"]+)<\/title>\s*<\/head>\s*<body>\s*<main>([\s\S]*)<\/main>\s*<\/body>\s*<\/html>\s*$/.exec(
      text,
    )
  if (!document || !document[1].trim()) return 'Expected literal html, head with title, body and main only'
  const [, title, body] = document
  if (/<\/a>[ \t]*[\r\n]\s*<a /.test(body)) return 'Line breaks between links can change visible spacing'
  const block = /(?:<(h[1-6]|p)>([^<>&]+)<\/\1>|<a href="(\/(?:[a-z0-9-]+\/)*)">([^<>&]+)<\/a>)\s*/y
  const links: string[] = []
  let offset = body.search(/\S/)
  if (offset < 0) return 'Empty main'
  while (offset < body.length) {
    block.lastIndex = offset
    const match = block.exec(body)
    if (!match || !(match[2] ?? match[4]).trim()) return 'Expected plain headings, paragraphs or local links'
    if (/[\t\r\n]/.test(match[2] ?? match[4])) return 'Review tabs or multiline text for whitespace changes'
    if (match[3]) links.push(match[3])
    offset = block.lastIndex
  }
  return { html: `<head>\n  <SEO title="${title}" />\n</head>\n${body}\n`, links }
}

function readPage(path: string) {
  const bytes = readFileSync(path)
  try {
    const result = convert(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (typeof result !== 'string') ensureHeadingIds(result.html, path)
    return result
  } catch (error) {
    if (error instanceof BuildError) return 'Resolve duplicate heading IDs'
    if (error instanceof TypeError) return 'Invalid UTF-8 page'
    throw error
  }
}

function directoryId(path: string) {
  const entry = lstatSync(path, { bigint: true })
  if (entry.isSymbolicLink()) throw new Error('Symlink in path: ' + path)
  return `${entry.dev}:${entry.ino}`
}

function inspect(root: string) {
  const directories = new Set<string>()
  const files: Entry[] = []
  const pages = new Map<string, Page>()
  const owners = new Map<string, Entry>()
  const linkedDirectories: string[] = []
  function visit(dir: string) {
    const directory = join(root, dir)
    const id = directoryId(directory)
    if (directories.has(id)) throw new Error('Repeated source directory: ' + directory)
    directories.add(id)
    const items = readdirSync(directory, { withFileTypes: true })
    for (const item of items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (['.git', 'node_modules', '.astro', '.snz', 'dist'].includes(item.name) && !dir) continue
      const path = dir ? dir + '/' + item.name : item.name
      if (item.isDirectory()) {
        visit(path)
        continue
      }
      const entry: Entry = { path }
      files.push(entry)
      if (!item.isFile()) {
        entry.reason = 'Skipped symlink or special file'
        if (!item.isSymbolicLink()) continue
        // A link may hide an entire route tree. Never stat its target.
        const prefix = /^(?:src\/pages|public)(\/.*)?$/.exec(path)
        if (prefix) linkedDirectories.push((prefix[1] ?? '') + '/')
      }
      const candidate = /^src\/pages\/(.+)\.(astro|md|mdx|markdown|mdown|mkdn|mkd|mdwn|html|js|ts)$/.exec(path)
      const asset = /^public\/(.+)\.html$/.exec(path)
      const stem = candidate?.[1] ?? asset?.[1]
      if (!stem) {
        entry.reason ??= manual(path)
        continue
      }
      if (!/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(stem)) {
        entry.reason = 'Dynamic or ambiguous route name'
        continue
      }
      const slug = stem.replace(/\/index$/, '')
      const route = stem === 'index' ? '/' : '/' + slug + '/'
      entry.route = route
      const previous = owners.get(route)
      if (previous) {
        previous.reason = entry.reason = 'Route conflict at ' + route
        pages.delete(route)
        continue
      }
      owners.set(route, entry)
      if (!item.isFile()) continue
      if (candidate?.[2] !== 'astro') entry.reason = manual(path)
      else if (
        slug.endsWith('/index') ||
        (['404', '500', 'index', 'assets', 'lib', 'routes'].includes(slug.split('/')[0]) && stem !== 'index')
      )
        entry.reason = 'Reserved or ambiguous starter path'
      else {
        const result = readPage(join(root, path))
        if (typeof result === 'string') entry.reason = result
        else pages.set(route, result)
      }
    }
  }
  visit('')
  for (const [route, owner] of owners) {
    const prefix = linkedDirectories.find((dir) => route.startsWith(dir))
    if (prefix && pages.delete(route)) owner.reason = 'Possible route conflict under symlink at ' + prefix
  }
  // A page can depend on a page that itself needs manual work.
  let count
  do {
    count = pages.size
    for (const [route, page] of pages) {
      const missing = page.links.find((link) => !pages.has(link))
      const owner = owners.get(route)
      if (missing && owner) {
        owner.reason = 'Unconverted link to ' + missing
        pages.delete(route)
      }
    }
  } while (pages.size !== count)
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { files, pages, directories }
}

function contains(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep)
}

// Check components in order so even a link before a parent step is refused.
function checkPath(path: string, source?: ReadonlySet<string>) {
  const { root: prefix } = parse(path)
  let dir = prefix || process.cwd()
  for (const part of path.slice(prefix.length).split(sep)) {
    dir = join(dir, part)
    const id = directoryId(dir)
    if (source?.has(id)) throw new Error('Source and destination overlap')
  }
}

export async function migrateAstro(source: string, options: Options = {}) {
  checkPath(source)
  const root = realpathSync(source)
  const { files, pages, directories } = inspect(root)
  if (options.write !== true) return files
  if (!options.target || options.target.split(/[\\/]/).includes('..'))
    throw new Error('Provide a fresh destination without traversal')
  const target = resolve(options.target)
  checkPath(dirname(target), directories)
  if (contains(root, target) || contains(target, root)) throw new Error('Source and destination overlap')
  if (!pages.size) throw new Error('No supported pages')
  mkdirSync(target, { mode: 0o700 })
  const created = Bun.spawnSync([process.execPath, join(import.meta.dir, '../cli/sttc.ts'), 'create', target], {
    cwd: target,
  })
  if (!created.success) throw new Error('Starter creation failed: ' + created.stderr.toString())
  const shell = join(target, 'src/shell.html')
  writeFileSync(shell, readFileSync(shell, 'utf8').replace('<Header />', '').replace('<Footer />', ''))
  for (const [route, page] of pages) {
    const file = join(target, 'src/pages', route === '/' ? 'index.html' : route.slice(1, -1) + '.html')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, page.html, { flag: route === '/' ? 'w' : 'wx' })
  }
  return files
}
