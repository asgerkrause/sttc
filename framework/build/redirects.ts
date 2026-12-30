import { lstat, readFile } from 'fs/promises'
import { join } from 'path'
import { publicPathFromSlug } from '../runtime/lib/paths.js'
import type { RouteRecord } from './discovery'
import { BuildError, lineOf } from './errors'

type Routes = readonly Pick<RouteRecord, 'slug' | 'unlisted'>[]
type Redirect = { source: string; destination: string; status: 301 | 308 }

const reserved = /^\/(?:404|assets|lib|routes|__snz)\//
function literal(path: unknown): path is string {
  return typeof path === 'string' && /^\/(?:[A-Za-z0-9_-]+\/)*$/.test(path)
}

// Locate only the top-level array and its direct items, ignoring punctuation in JSON strings.
function errorLine(raw: string, published: boolean, key: string, index?: number) {
  let depth = 0
  let inRules = published
  const itemDepth = published ? 1 : 2
  let item = 0
  let offset = 0
  for (const token of raw.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\],]|[^\s:,{}[\]"]+/g)) {
    const value = token[0]
    // JSON.parse keeps the last occurrence of a repeated key.
    if (!published && depth === 1 && token[2] && JSON.parse(token[1]) === key) {
      offset = token.index
      inRules = index !== undefined
      item = 0
    }
    if (inRules && depth === itemDepth) {
      if (value === ',') item++
      else if (item === index) {
        offset = token.index
        inRules = false
      }
    }
    if (value === '[' || value === '{') depth++
    if (value === ']' || value === '}') depth--
  }
  return lineOf(raw, offset)
}

function decode(raw: string, published: boolean, routes?: Routes) {
  const file = published ? 'dist/redirects.json' : 'vercel.json'
  function fail(message: string, hint: string, index?: number, key = 'redirects'): never {
    throw new BuildError(index === undefined ? message : `redirects[${index}]: ${message}`, {
      file,
      line: errorLine(raw, published, key, index),
      hint,
    })
  }

  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new BuildError('Invalid JSON', {
      file,
      line: 1,
      hint: 'Correct the JSON syntax and rebuild.',
    })
  }
  if (!published) {
    if (!data || typeof data !== 'object' || !('trailingSlash' in data) || data.trailingSlash !== true)
      fail('Redirects require trailing slashes', 'Set trailingSlash to true.', undefined, 'trailingSlash')
    data = 'redirects' in data ? data.redirects : undefined
  }
  if (!Array.isArray(data)) fail('Missing redirect array', 'Supply an array of permanent redirects.')

  const served = new Set<string>()
  const targets = new Set<string>()
  for (const route of routes ?? []) {
    const path = publicPathFromSlug(route.slug)
    served.add(path)
    served.add(path + 'index/')
    if (!route.unlisted && route.slug !== '404') targets.add(path)
  }

  // findDistFile tries /docs/index.html before /docs/index/index.html.
  for (const route of routes ?? []) targets.delete(publicPathFromSlug(route.slug) + 'index/')

  const sources = new Set<string>()
  const rules: Redirect[] = []
  const entries: unknown[] = data
  for (const [index, rule] of entries.entries()) {
    if (!rule || typeof rule !== 'object' || !('source' in rule) || !('destination' in rule))
      fail('Invalid redirect', 'Provide source, destination and one permanent status.', index)
    const { source, destination } = rule
    if (!literal(source) || source === '/' || !literal(destination))
      fail(
        'Invalid redirect path',
        'Use /name/ paths with letters, digits, underscores or hyphens. Only destinations may be /.',
        index,
      )
    if (reserved.test(source) || served.has(source))
      fail(
        'Reserved or occupied source',
        'Choose a path outside served pages, aliases and reserved directories.',
        index,
      )
    if (sources.has(source)) fail('Duplicate source', 'Keep one rule per source.', index)
    sources.add(source)

    const status = published
      ? 'status' in rule && rule.status
      : 'permanent' in rule && rule.permanent === true
        ? 308
        : 'statusCode' in rule && rule.statusCode
    if (Object.keys(rule).length !== 3 || (status !== 301 && status !== 308))
      fail(
        'Invalid redirect fields',
        published
          ? 'Rebuild the table with numeric status 301 or 308.'
          : 'Use only source, destination and either permanent true or statusCode 301 or 308.',
        index,
      )
    rules.push({ source, destination, status })
  }

  for (const [index, { destination }] of rules.entries()) {
    if (sources.has(destination)) fail('Redirect chain or loop', 'Point directly to the final page.', index)
    if (destination === '/__snz/events/')
      fail('Reserved event stream', 'Choose a page outside the dev event endpoint.', index)
    if (destination === '/404/' || (routes && !targets.has(destination)))
      fail('Missing or nonpublic destination', 'Choose a listed page clear of other pages’ index aliases.', index)
  }
  return rules
}

export function parseRedirects(raw: string, routes: Routes) {
  return decode(raw, false, routes)
}

/** A standalone preview can validate the table without the build's route inventory. */
export function readPublishedRedirects(raw: string, routes?: Routes) {
  return decode(raw, true, routes)
}

/** Pass the undecoded pathname and URL.search separately. */
export function matchRedirect(rules: readonly Redirect[], pathname: string, search = '') {
  const path = pathname.endsWith('/') ? pathname : pathname + '/'
  const rule = rules.find(({ source }) => source === path)
  if (!rule || !literal(rule.destination) || (search && !/^\?[^\r\n#]*$/.test(search))) return null
  return { status: rule.status, location: rule.destination + search }
}

/** Tags need the source slugs before composition. Publication still checks both ends against the full inventory. */
export function redirectSourceSlugs(raw: string) {
  return decode(raw, false).map(({ source }) => source.slice(1, -1))
}

export async function readRedirectConfig(root: string) {
  return readFile(join(root, 'vercel.json'), 'utf8').catch(() => {
    throw new BuildError('Cannot read redirect configuration', {
      file: 'vercel.json',
      hint: 'Provide the project redirect array or remove redirects from src/site.json.',
    })
  })
}

export async function loadRedirects(root: string, routes: Routes) {
  return parseRedirects(await readRedirectConfig(root), routes)
}

// A legacy project may have a route directory named redirects.json.
export async function publishedTable(dist: string) {
  const path = join(dist, 'redirects.json')
  const entry = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  })
  if (!entry || entry.isDirectory()) return
  if (entry.isFile()) return readFile(path, 'utf8')
  throw new BuildError('Expected a regular file', { file: 'dist/redirects.json', hint: 'Rebuild the site.' })
}

// Read on misses only so a checked publication immediately replaces the previous rules.
export async function redirectResponse(dist: string, request: Request) {
  try {
    const raw = await publishedTable(dist)
    if (!raw) return
    const { pathname, search } = new URL(request.url)
    const move = matchRedirect(readPublishedRedirects(raw), pathname, search)
    if (move)
      return new Response(null, {
        status: move.status,
        headers: { Location: move.location, 'Cache-Control': 'no-store' },
      })
  } catch {
    // Malformed or unreadable output must never supply a Location.
  }
}
