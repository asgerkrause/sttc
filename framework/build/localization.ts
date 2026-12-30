import { publicPathFromSlug, slugFromPath } from '../runtime/lib/paths.js'
import { BuildError, lineOf } from './errors'
import { decodeEntities } from './html'
import { isJsonObject, type Json } from './json'
import { absoluteUrl, isPublicRoute, type PublicRoutePolicy, type SiteConfig } from './seo'
import { blankComments, documentTokens, htmlTokens, readAttr, type HtmlToken } from './tags'

export type Alternate = { readonly locale: string; readonly canonical: string }
export type Language = { locale: string; ogLocale: string; alternates: readonly Alternate[] }
type Assignment = { path: string; row: number; language: Language }
type Owner = PublicRoutePolicy & { draft?: boolean; redirect?: boolean }

// Locate a field only on error. Repeated keys and punctuation inside strings must not move the diagnostic.
function sourceLine(raw: string, key: string, row?: number) {
  let depth = 0
  let index = -1
  let start = 0
  for (const token of raw.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[^\s"{}[\],:]+|[{}[\],:]/g)) {
    const value = token[0]
    const field: unknown = token[2] ? JSON.parse(token[1]) : undefined
    if (depth === 1 && field === (row === undefined ? key : 'localization')) {
      // JSON.parse keeps the last occurrence, including a replacement array.
      start = row === undefined ? token.index : 0
      index = row === undefined ? -1 : 0
    }
    if (index === row && depth === 2 && !start) start = token.index
    if (index === row && depth === 3 && field === key) start = token.index
    if (depth === 2 && value === ',' && index >= 0) index++
    if (value === '[' || value === '{') depth++
    if (value === ']' || value === '}') depth--
    if (depth === 1 && value === ']') index = -1
  }
  return lineOf(raw, start)
}

export { parseLocalization as parseSiteLocalization }

export function parseLocalization(raw: string, site: Pick<SiteConfig, 'url' | 'locale'>, rows: Json | undefined) {
  function fail(row: number | undefined, key: string, message: string, hint: string): never {
    throw new BuildError(message, { file: 'src/site.json', line: sourceLine(raw, key, row), hint })
  }

  function language(value: Json | undefined, row?: number): Language {
    if (typeof value === 'string' && /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?$/i.test(value)) {
      const [locale] = Intl.getCanonicalLocales(value)
      const { language, region } = new Intl.Locale(locale)
      return { locale, ogLocale: region ? language + '_' + region : language, alternates: [] }
    }
    fail(
      row,
      'locale',
      'Invalid locale',
      'Use a two or three letter language with optional script and region, like zh-Hant-TW.',
    )
  }

  const locale = site.locale ?? 'en'
  const fallback: Language = rows === undefined ? { locale, ogLocale: locale, alternates: [] } : language(locale)
  const assignments = new Map<string, Assignment>()
  const groups = new Map<string, Map<string, Assignment>>()
  if (rows !== undefined && !Array.isArray(rows))
    fail(undefined, 'localization', 'Expected a localization array', 'List rows with path, locale and optional group.')

  for (const [row, entry] of (rows ?? []).entries()) {
    if (!isJsonObject(entry)) fail(row, 'path', 'Expected a localization object', 'Set path and locale for this row.')
    for (const key of Object.keys(entry)) {
      if (!['path', 'locale', 'group'].includes(key))
        fail(row, key, `Unknown localization key "${key}"`, 'Use only path, locale and group.')
    }
    const { path, group } = entry
    if (
      typeof path !== 'string' ||
      publicPathFromSlug(slugFromPath(path)) !== path ||
      /\/\/|[\\%?#\p{Cc}]|\/\.{1,2}\//u.test(path) ||
      !path.isWellFormed()
    ) {
      fail(row, 'path', 'Invalid localization path', 'Use the exact raw public path, like / or /da/kafé/.')
    }
    // Dev intercepts these requests. findDistFile treats a final .html as a file only.
    if (path === '/__snz/events/' || path === '/__snz/hmr.js/' || path.endsWith('.html/'))
      fail(
        row,
        'path',
        `Unreachable localization path ${path}`,
        'Choose a page outside dev endpoints without a final .html suffix.',
      )
    if (assignments.has(path)) fail(row, 'path', `Duplicate assignment for ${path}`, 'Keep one row per public path.')
    const resolved = language(entry.locale, row)
    const assignment = { path, row, language: resolved }
    assignments.set(path, assignment)
    if (group === undefined) continue
    if (typeof group !== 'string' || !group || group.trim() !== group)
      fail(row, 'group', 'Invalid translation group', 'Give the group a nonempty, trimmed name or omit it.')
    const members = groups.get(group) ?? new Map<string, Assignment>()
    if (members.has(resolved.locale))
      fail(
        row,
        'locale',
        `Duplicate locale ${resolved.locale} in group "${group}"`,
        'Use each language once per group.',
      )
    members.set(resolved.locale, assignment)
    groups.set(group, members)
  }

  for (const [group, members] of groups) {
    const alternates = [...members]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([locale, { path }]) => ({ locale, canonical: absoluteUrl(site.url, path) }))
    for (const assignment of members.values()) {
      if (members.size < 2)
        fail(assignment.row, 'group', `Group "${group}" needs two languages`, 'Add a translation or remove the group.')
      assignment.language.alternates = alternates
    }
  }

  return {
    forPath(path: string): Readonly<Language> {
      return assignments.get(path)?.language ?? fallback
    },
    validate(owners: Iterable<Owner>) {
      if (!assignments.size) return
      const paths = new Set<string>()
      for (const owner of owners) {
        const path = publicPathFromSlug(owner.slug)
        // findDistFile tries /docs/index.html before /docs/index/index.html, even for an unlisted parent.
        const shadowed = assignments.get(path + 'index/')
        if (shadowed)
          fail(
            shadowed.row,
            'path',
            `${shadowed.path} resolves to ${path}`,
            'Rename the nested index route or remove its assignment.',
          )
        const assignment = assignments.get(path)
        if (!assignment) continue
        if (paths.has(path))
          fail(assignment.row, 'path', `Multiple owners for ${path}`, 'Keep one public page at this path.')
        if (owner.slug === '404' || !isPublicRoute(owner) || owner.draft || owner.redirect)
          fail(assignment.row, 'path', `Cannot localize ${path}`, 'Choose a published, listed page or remove this row.')
        paths.add(path)
      }
      for (const { path, row } of assignments.values()) {
        if (!paths.has(path))
          fail(row, 'path', `No public page owns ${path}`, 'Choose a published, listed page or remove this row.')
      }
    },
  }
}

// Read the actual link list, including repetitions, without relying on renderer markers or tag order.
function alternate(token: HtmlToken) {
  const locale = readAttr(token.attrs, 'hreflang')
  if (locale === undefined) return
  const rel = decodeEntities(readAttr(token.attrs, 'rel') ?? '')
  if (!/(?:^|[\t\n\f\r ])alternate(?:[\t\n\f\r ]|$)/i.test(rel)) return
  return { locale: decodeEntities(locale), canonical: decodeEntities(readAttr(token.attrs, 'href') ?? '') }
}

export function headAlternates(tokens: Iterable<HtmlToken>) {
  const links: Alternate[] = []
  let head = false
  for (const token of documentTokens(tokens)) {
    const name = token.name.toLowerCase()
    if (name === 'body' || (name === 'head' && token.kind === 'close')) break
    if (token.kind !== 'open') continue
    if (name === 'head') head = true
    if (!head || name !== 'link') continue
    const link = alternate(token)
    if (link) links.push(link)
  }
  return links
}

function sitemapAlternates(entry: string, namespace: string | undefined) {
  const links: Alternate[] = []
  for (const token of htmlTokens(entry)) {
    if (token.name !== 'xhtml:link' || token.kind !== 'open') continue
    const link = alternate(token)
    if (!link || (readAttr(token.attrs, 'xmlns:xhtml') ?? namespace) !== 'http://www.w3.org/1999/xhtml') return null
    if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(token.attrs)) return null
    links.push(link)
  }
  return links
}

export function readSitemap(xml: string, localized: boolean) {
  const source = localized ? blankComments(xml) : xml
  const namespace = localized ? readAttr(source.match(/<urlset\b([^>]*)>/)?.[1] ?? '', 'xmlns:xhtml') : undefined
  return [...source.matchAll(/<url\b([^>]*)>([\s\S]*?)<\/url>/g)].map(([, attrs, entry]) => ({
    canonical: decodeEntities(entry.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/)?.[1]?.trim() ?? ''),
    lastModified: entry.match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/)?.[1]?.trim(),
    alternates: localized ? sitemapAlternates(entry, readAttr(attrs, 'xmlns:xhtml') ?? namespace) : undefined,
  }))
}

export function matchesAlternates(expected: readonly Alternate[], actual: readonly Alternate[] | null = []) {
  if (!actual || actual.length !== expected.length) return false
  if (!expected.length) return true
  const targets = new Map(actual.map(({ locale, canonical }) => [locale, canonical]))
  return expected.every(({ locale, canonical }) => targets.get(locale) === canonical)
}
