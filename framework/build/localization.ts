import { publicPathFromSlug, slugFromPath } from '../runtime/lib/paths.js'
import { BuildError, lineOf } from './errors'
import { decodeEntities } from './html'
import { isJsonObject, type Json } from './json'
import { absoluteUrl, isPublicRoute, type PublicRoutePolicy, type SiteConfig } from './seo'
import { closingToken, documentTokens, readAttr, type HtmlToken } from './tags'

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
    hasPath(path: string) {
      return assignments.has(path)
    },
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

// Only a script can enter the double-escaped state. There the first
// </script> exits that state without closing the element.
function textEnd(html: string, start: number, name: string) {
  const close =
    name === 'script'
      ? /<!--|-->|<\/?script(?=[\t\n\f\r />])/gi
      : new RegExp('</' + name + '(?=[\\t\\n\\f\\r />])', 'gi')
  close.lastIndex = start
  let escaped = false
  let nested = false
  for (let match = close.exec(html); match; match = close.exec(html)) {
    if (match[0] === '-->') escaped = nested = false
    else if (match[0] === '<!--') {
      escaped = true
      close.lastIndex -= 2
    } else if (match[0][1] !== '/') nested = escaped
    else if (nested) nested = false
    else return match.index
  }
  return html.length
}

// Foreign scripts and styles can contain CDATA. Preserve the text for asset
// checks, but never scan past child markup looking for a matching end tag.
function foreignTextEnd(html: string, start: number, name: string) {
  const markup = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\/?([a-z][^\t\n\f\r />]*)/gi
  markup.lastIndex = start
  for (let match = markup.exec(html); match; match = markup.exec(html)) {
    if (!match[1]) continue
    return match[0][1] === '/' && match[1].toLowerCase() === name ? match.index : undefined
  }
}

function htmlIntegrationPoint(parent: string | undefined, name: string, attrs: string) {
  if (parent === 'svg') return /^(?:foreignobject|desc|title)$/.test(name)
  if (parent !== 'math') return false
  if (name !== 'annotation-xml') return /^(?:mi|mo|mn|ms|mtext)$/.test(name)
  return /^(?:text\/html|application\/xhtml\+xml)$/i.test(decodeEntities(readAttr(attrs, 'encoding') ?? ''))
}

// These HTML tags exit foreign content up to the nearest integration point.
function exitsForeignContent(name: string, attrs: string, closing: boolean) {
  if (closing) return name === 'br' || name === 'p'
  if (name === 'font') return ['color', 'face', 'size'].some((key) => readAttr(attrs, key) !== undefined)
  return /^(?:b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|embed|h[1-6]|head|hr|i|img|li|listing|menu|meta|nobr|ol|p|pre|ruby|s|small|span|strong|strike|sub|sup|table|tt|u|ul|var)$/.test(
    name,
  )
}

// Published HTML has no components. Attribute values end at their own quote,
// even when they contain matching component names in separate tags. Retain
// source offsets for the route head, title and main content comparisons.
type MarkupToken = HtmlToken & { foreign?: boolean }

export function* markupTokens(html: string, scripting = false): Generator<MarkupToken> {
  // Only namespace boundaries change how we read text. An SVG foreignObject
  // can contain HTML, which can in turn contain another SVG or MathML tree.
  const scopes: string[] = []
  const opening = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(?:[!?]|\/(?![a-z]))[^>]*(?:>|$)|<(\/?)([a-z][^\t\n\f\r />]*)/gi
  const attribute =
    /[\t\n\f\r /]+|[^\t\n\f\r />][^\t\n\f\r />=]*(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\t\n\f\r >]*))?/y
  function tagEnd(start: number) {
    let slash = false
    attribute.lastIndex = start
    while (html[attribute.lastIndex] !== '>') {
      const part = attribute.exec(html)
      if (!part) return
      // The slash in an unquoted attribute value belongs to that value.
      slash = part[0].endsWith('/') && !part[0].includes('=')
    }
    return { end: attribute.lastIndex + 1, slash }
  }
  for (let match = opening.exec(html); match; match = opening.exec(html)) {
    const { index } = match
    const name = match[2]?.toLowerCase()
    let parent = scopes.at(-1)
    if (!name) {
      if (parent && html.startsWith('<![CDATA[', index)) {
        const close = html.indexOf(']]>', index + 9)
        opening.lastIndex = close < 0 ? html.length : close + 3
        // CDATA is text. It can contain visible placeholders, even beside a comment.
        continue
      }
      // Declarations, processing instructions and bogus comments also consume
      // their markup without inserting text or an element into the body.
      yield { kind: 'comment', name: '', attrs: '', selfClosing: false, body: '', index, end: opening.lastIndex }
      continue
    }
    const start = opening.lastIndex
    const tag = tagEnd(start)
    if (!tag) return
    const { end, slash } = tag
    // readAttr uses JS whitespace. Protect non-HTML separators only in attributes,
    // leaving text, script bodies and offsets in the original document unchanged.
    const attrs = html.slice(start, end - 1).replace(/[^\S\t\n\f\r ]/g, (char) => '&#' + char.charCodeAt(0) + ';')
    opening.lastIndex = end
    if ((parent === 'svg' || parent === 'math') && exitsForeignContent(name, attrs, !!match[1])) {
      do {
        scopes.pop()
        parent = scopes.at(-1)
      } while (parent === 'svg' || parent === 'math')
    }
    const foreign = parent === 'svg' || parent === 'math'
    if (match[1]) {
      // An enclosing SVG can end with a title still open.
      const scope = scopes.lastIndexOf(name)
      if (scope >= 0) scopes.length = scope
    } else if (!slash && (name === 'svg' || name === 'math' || htmlIntegrationPoint(parent, name, attrs))) {
      scopes.push(name)
    }
    const token: MarkupToken = {
      foreign,
      kind: match[1] ? 'close' : 'open',
      name,
      attrs,
      body: '',
      index,
      end,
      selfClosing: slash && (foreign || name !== 'template'),
    }
    const raw = name === 'script' || name === 'style'
    const text =
      raw || /^(?:title|textarea|iframe|xmp|noembed|noframes)$/.test(name) || (scripting && name === 'noscript')
    if (match[1] || !text || (foreign && (!raw || slash))) {
      yield token
      continue
    }
    // A trailing slash on an HTML start tag does not end a text element.
    const stop = foreign ? foreignTextEnd(html, end, name) : textEnd(html, end, name)
    if (stop === undefined) {
      yield token
      continue
    }
    opening.lastIndex = stop
    if (raw) {
      opening.lastIndex = tagEnd(stop + 2 + name.length)?.end ?? html.length
      yield { ...token, kind: 'raw', body: html.slice(end, stop), end: opening.lastIndex }
    } else yield { ...token, selfClosing: false }
  }
}

// HTML inert boundaries do not apply to foreign elements. In particular,
// SVG title can contain live HTML, including a base or JSON-LD script.
export function activeTokens(tokens: Iterable<MarkupToken>) {
  return documentTokens(
    Iterator.from(tokens).filter(
      (token) =>
        !token.foreign || !/^(?:template|textarea|title|noscript|iframe|xmp|noembed|noframes)$/.test(token.name),
    ),
  )
}

// Without scripting, noscript metadata is live. Keep the usual inert boundaries in the body.
export function* metadataTokens(tokens: Iterable<HtmlToken>) {
  let head = true
  const visible = Iterator.from(tokens).filter((token) => !head || token.name.toLowerCase() !== 'noscript')
  for (const token of activeTokens(visible)) {
    const name = token.name.toLowerCase()
    if (name === 'body' || (token.kind === 'close' && name === 'head')) head = false
    yield token
  }
}

function alternate(token: HtmlToken) {
  const locale = readAttr(token.attrs, 'hreflang')
  if (locale === undefined) return
  const rel = decodeEntities(readAttr(token.attrs, 'rel') ?? '')
    .toLowerCase()
    .split(/[\t\n\f\r ]+/)
  if (!rel.includes('alternate')) return
  // An authored alternate stylesheet is a resource, even with hreflang.
  // A stylesheet cannot take the place of an owned translation.
  const owned = readAttr(token.attrs, 'data-snz-hreflang') !== undefined
  if (rel.includes('stylesheet')) return owned ? null : undefined
  const type = decodeEntities(readAttr(token.attrs, 'type') ?? '')
  // Authored representations can have their own language but cannot stand in
  // for a generated HTML translation, even when their URLs match.
  if (
    !owned &&
    /^[\t\n\f\r ]*(?:application\/(?:rss\+xml|atom\+xml|feed\+json)|text\/markdown)[\t\n\f\r ]*(?:;|$)/i.test(type)
  )
    return
  if (type && !/^[\t\n\f\r ]*(?:text\/html|application\/xhtml\+xml)[\t\n\f\r ]*(?:;|$)/i.test(type)) return null
  return { locale: decodeEntities(locale), canonical: decodeEntities(readAttr(token.attrs, 'href') ?? '') }
}

const HEAD_TAG = /^(?:html|head|base|basefont|bgsound|link|meta|title|script|style|template|noframes)$/

export function noindex(content: string) {
  // A parameter such as max-image-preview: none is not a standalone directive.
  return /(?:^|[\s,])(?:noindex|none)(?:[\s,]|$)/i.test(content.replace(/:\s+/g, ':'))
}

// Browsers attach link and meta tags to the head even after </head>, until the
// body starts. Text can start the body even before the shell's opening <head>.
export function translationHead(html: string, localized: boolean) {
  if (!localized && !html.includes('data-snz-hreflang'))
    return { alternates: undefined, unlisted: false, language: undefined }
  const withoutScripts = scanHead(html, localized)
  if (!/<noscript(?=[\t\n\f\r />])/i.test(html)) return withoutScripts

  // With scripting enabled, noscript holds raw text. In particular a fallback
  // that started the body without scripts can leave the rest of the head live.
  const withScripts = scanHead(html, localized, true)
  const same =
    withScripts.unlisted === withoutScripts.unlisted &&
    withScripts.alternates !== null &&
    matchesAlternates(withScripts.alternates, withoutScripts.alternates)
  return {
    language: Bun.deepEquals(withScripts.language, withoutScripts.language) ? withScripts.language : undefined,
    alternates: same ? withScripts.alternates : null,
    unlisted: withScripts.unlisted || withoutScripts.unlisted,
  }
}

function scanHead(html: string, localized: boolean, scripting = false) {
  let lang: string | undefined
  let graphIndex: number | undefined
  const og: string[] = []
  const links: Alternate[] = []
  const tokens = markupTokens(html, scripting)
  let cursor = html.startsWith('\uFEFF') ? 1 : 0
  let afterHead = false
  let invalid = false
  let unlisted = false
  for (const token of tokens) {
    const { name } = token
    const gap = html.slice(cursor, token.index)
    if (/[^\t\n\f\r ]/.test(decodeEntities(gap))) break
    cursor = token.end
    if (token.kind === 'comment') continue
    if (token.kind === 'close') {
      if (name === 'html' || name === 'body' || name === 'br') break
      if (name === 'head') afterHead = true
      continue
    }
    if (name === 'noscript') {
      if (afterHead) break
      if (!scripting) continue
    } else if (!HEAD_TAG.test(name)) break
    if (token.kind === 'open' && /^(?:title|template|noframes|noscript)$/.test(name)) {
      const end = closingToken(tokens, name)
      if (!end) break
      cursor = end.end
      continue
    }
    if (localized && name === 'html') lang ??= decodeEntities(readAttr(token.attrs, 'lang') ?? '')
    if (localized && name === 'meta') {
      if (decodeEntities(readAttr(token.attrs, 'name') ?? '').toLowerCase() === 'robots')
        unlisted ||= noindex(decodeEntities(readAttr(token.attrs, 'content') ?? ''))
      if (/(?:^|[\t\n\f\r ])og:locale(?:[\t\n\f\r ]|$)/i.test(decodeEntities(readAttr(token.attrs, 'property') ?? '')))
        og.push(decodeEntities(readAttr(token.attrs, 'content') ?? ''))
    }
    // Require generated schema in the active head. The checker reads claims across the document.
    if (
      localized &&
      name === 'script' &&
      readAttr(token.attrs, 'data-snz-head') !== undefined &&
      decodeEntities(readAttr(token.attrs, 'type') ?? '') === 'application/ld+json'
    )
      graphIndex ??= token.index
    if (name !== 'link' || (!localized && readAttr(token.attrs, 'data-snz-hreflang') === undefined)) continue
    const link = alternate(token)
    if (link === undefined) continue
    if (link === null) invalid = true
    else links.push(link)
  }
  return {
    alternates: invalid ? null : links,
    unlisted,
    language: { lang, og: og.length === 1 ? og[0] : undefined, graphIndex },
  }
}

function elements(node: Bun.XML.Node) {
  return node.children.filter((child) => typeof child !== 'string' && 'name' in child)
}

// Bun checks XML names but does not expand namespace aliases or enforce reserved bindings.
export function validNamespace(key: string, uri: string) {
  if (key !== 'xmlns' && (!/^xmlns:(?![\u0300-\u036f.\d\u00b7\u203f\u2040-])[^:]+$/u.test(key) || !uri.trim()))
    return false
  if (key === 'xmlns:xmlns' || uri === 'http://www.w3.org/2000/xmlns/') return false
  return (key === 'xmlns:xml') === (uri === 'http://www.w3.org/XML/1998/namespace')
}

// Bun preserves qualified names. Resolve the closest declaration, including a default namespace.
function sitemapName(node: Bun.XML.Node, ...parents: Bun.XML.Node[]) {
  const colon = node.name.indexOf(':')
  const name = node.name.slice(colon + 1)
  // Bun checks repeated literal attributes but does not expand qualified names.
  // Accept only STTC's link fields, xml:lang and namespace declarations.
  for (const [key, uri] of Object.entries(node.attributes)) {
    if (key === 'xml:lang' || (name === 'link' && ['rel', 'hreflang', 'href'].includes(key))) continue
    if (!validNamespace(key, uri)) return
  }
  const key = colon < 0 ? 'xmlns' : 'xmlns:' + node.name.slice(0, colon)
  const namespace = [node, ...parents].find((item) => Object.hasOwn(item.attributes, key))?.attributes[key]
  if (namespace === 'http://www.w3.org/1999/xhtml' && name === 'link') return 'alternate'
  if (namespace === 'http://www.sitemaps.org/schemas/sitemap/0.9' && ['urlset', 'url', 'loc', 'lastmod'].includes(name))
    return name
}

type SitemapEntry = { canonical: string; lastModified?: string; alternates?: Alternate[] }

export function readSitemap(xml: string, localized: boolean): SitemapEntry[] | null {
  if (!localized && !xml.includes('hreflang'))
    return [...xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/g)].map(([, entry]) => ({
      canonical: decodeEntities(entry.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/)?.[1]?.trim() ?? ''),
      lastModified: entry.match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/)?.[1]?.trim(),
      alternates: undefined,
    }))
  let root: Bun.XML.Node
  try {
    root = Bun.XML.parse(xml, { compact: false })
  } catch {
    return null
  }
  if (sitemapName(root) !== 'urlset') return null
  const entries = []
  for (const url of elements(root)) {
    if (sitemapName(url, root) !== 'url') return null
    let canonical: string | undefined
    let lastModified: string | undefined
    const alternates: Alternate[] = []
    for (const child of elements(url)) {
      if (elements(child).length) return null
      const name = sitemapName(child, url, root)
      const text = child.children
        .filter((part) => typeof part === 'string')
        .join('')
        .trim()
      if (name === 'loc' && canonical === undefined) canonical = text
      else if (name === 'lastmod' && lastModified === undefined) lastModified = text
      else if (name === 'alternate' && !text) {
        const { rel, hreflang, href } = child.attributes
        if (rel !== 'alternate' || !hreflang || !href) return null
        alternates.push({ locale: hreflang, canonical: href })
      } else return null
    }
    if (!canonical) return null
    entries.push({ canonical, lastModified, alternates })
  }
  return entries
}

export function matchesAlternates(expected: readonly Alternate[], actual: readonly Alternate[] | null = []) {
  if (!actual || actual.length !== expected.length) return false
  if (!expected.length) return true
  const targets = new Map(actual.map(({ locale, canonical }) => [locale, canonical]))
  return expected.every(({ locale, canonical }) => targets.get(locale) === canonical)
}
