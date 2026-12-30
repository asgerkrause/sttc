import { lstatSync, readFileSync } from 'fs'
import { join } from 'path'
import {
  publicMarkdownPathFromSlug,
  publicPathFromSlug,
  routeJsonPathFromSlug,
  routeMarkdownPathFromSlug,
} from '../runtime/lib/paths.js'
import { llmsHeading, MANIFEST_SCHEMA_VERSION, ROUTE_HEAD_END } from './discovery'
import { serializeFeeds } from './feeds'
import type { Publication } from './index'
import { BuildError } from './errors'
import { decodeEntities, extractHtmlMetadata } from './html'
import { isJsonObject, type Json, type JsonObject } from './json'
import { markupTokens, matchesAlternates, metadataTokens, noindex, readSitemap, translationHead } from './localization'
import { htmlToMarkdown } from './markdown-output'
import { absoluteUrl, buildSchemaGraph, type SiteConfig } from './seo'
import { localization, type BuildSiteConfig } from './site-config'
import { documentTokens, htmlTokens, readAttr } from './tags'
import { GENERATOR_NAME, GENERATOR_VERSION } from './version'

// Only build slugs and fixed names select files. Never resolve a published URL or follow a symlink.
// Missing files are undefined. Unsafe or unreadable entries still exist for exclusion checks.
function read(dist: string, file: string) {
  try {
    let path = dist
    if (!lstatSync(path).isDirectory()) return null
    const parts = file.split('/')
    for (const [index, part] of parts.entries()) {
      if (!part || part === '.' || part === '..' || part.includes('\\')) return
      path = join(path, part)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return
      if (stat.isFile() && stat.nlink !== 1) return null
      if (stat.isFile()) return index === parts.length - 1 ? readFileSync(path, 'utf8') : undefined
      if (!stat.isDirectory()) return null
    }
    // A public descendant can require a directory named index.md.
  } catch {
    return null
  }
}

function object(text: string | undefined) {
  if (!text) return
  try {
    const value: Json = JSON.parse(text)
    if (isJsonObject(value)) return value
  } catch {
    // Parser errors can quote private text.
  }
}

function objects(value: Json | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : []
}

function normalized(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

// The shell indents multiline head values after the renderer records their original spelling.
function original(text: string, recorded: Json | undefined) {
  return typeof recorded === 'string' && normalized(text) === normalized(recorded) ? recorded : text
}

function pageFacts(html: string, localized: boolean) {
  const fields = new Map<string, string[]>()
  const graphs: JsonObject[] = []
  const mains: { body: string; markdown: string; excluded: boolean }[] = []
  const starts: number[] = []
  let slot: number | undefined
  let head = ''
  const translations = translationHead(html, localized)
  let unlisted = translations.unlisted
  const tokens = htmlTokens(html)
  for (const token of localized ? metadataTokens(tokens) : documentTokens(tokens)) {
    const name = token.name.toLowerCase()
    const attr = (key: string) => decodeEntities(readAttr(token.attrs, key) ?? '')
    if (name === 'head' && token.kind === 'close') head = html.slice(0, token.end)
    if (name === 'main' && token.kind === 'open' && !token.selfClosing) {
      if (localized && !starts.length && readAttr(token.attrs, 'data-snz-main') !== undefined) slot = mains.length
      starts.push(token.end)
    }
    if (name === 'main' && token.kind === 'close') {
      const start = starts.pop()
      if (!start || starts.length) continue
      const body = html.slice(start, token.index)
      // Ask the Markdown parser whether text here survives the main and all its ancestors.
      const shell = html.slice(0, start)
      const excluded = htmlToMarkdown(shell + 'x') === htmlToMarkdown(shell)
      mains.push({ body, markdown: htmlToMarkdown(body), excluded })
    }
    if (head) continue
    if (name === 'script' && attr('type') === 'application/ld+json') {
      const graph = object(token.body)
      if (graph) graphs.push(graph)
    }
    if (name === 'link' && /(?:^|[\t\n\f\r ])canonical(?:[\t\n\f\r ]|$)/i.test(attr('rel'))) {
      fields.set('canonical', [...(fields.get('canonical') ?? []), attr('href').trim()])
    }
    if (name !== 'meta') continue
    const key = attr('name').toLowerCase()
    const property = attr('property')
    const value = attr('content').trim()
    if (!localized && key === 'robots' && noindex(value)) unlisted = true
    if (key === 'description' || key.startsWith('twitter:')) fields.set(key, [...(fields.get(key) ?? []), value])
    if (property.startsWith('og:') || property.startsWith('article:'))
      fields.set(property, [...(fields.get(property) ?? []), value])
  }
  // moveRouteCssLinksLast can place a marked stylesheet on either side of the SEO block.
  // With no shared stylesheet it also inserts a newline just before </head>.
  const withoutRouteCss = head.replace(
    /\n  <link rel="stylesheet" href="\/assets\/css\/routes\/[^"]+" data-snz-route-css data-snz-head>/g,
    '',
  )
  let routeStart: number | undefined
  let routeEnd: number | undefined
  const routeTokens = htmlTokens(withoutRouteCss)
  for (const token of localized ? markupTokens(routeTokens) : routeTokens) {
    if (routeStart === undefined) {
      if (readAttr(token.attrs, 'data-snz-head') === undefined) continue
      routeStart = token.index
      if (!localized) break
    }
    if (token.kind === 'comment' && withoutRouteCss.slice(token.index, token.end) === ROUTE_HEAD_END)
      routeEnd = token.index
  }
  const routeHead =
    routeStart === undefined ? '' : withoutRouteCss.slice(routeStart, routeEnd).replace(/\s*<\/head>$/i, '')
  // Only document titles count. A template can contain a title even before the route head.
  const activeHead = /<(?:svg|template|noscript)\b/i.test(head)
    ? new HTMLRewriter()
        .on('svg, template, noscript', {
          element(element) {
            element.remove()
          },
        })
        .transform(head)
    : head
  const { title } = extractHtmlMetadata(activeHead)
  const description = fields.get('description')?.[0] ?? ''
  const titleTokens = htmlTokens(activeHead)
  const titleCount = [...(localized ? markupTokens(titleTokens) : titleTokens)].filter(
    (token) => token.kind === 'open' && token.name.toLowerCase() === 'title',
  ).length
  return {
    title,
    description,
    fields,
    graphs,
    alternates: translations.alternates,
    unlisted,
    titleCount,
    routeHead,
    mains,
    slot,
  }
}

// applyRouteHead replaces an existing SEO block in place. Only the unmarked suffix shared by
// every document (including 404) can belong to the shell. Keep each template together.
function sharedShellLength(
  documents: { routeHead: string; record: JsonObject | undefined; data: JsonObject | undefined }[],
) {
  if (
    documents.length < 2 ||
    !documents.every(({ routeHead }) => /^<title data-snz-head>[^<]*<\/title>\n<meta/.test(routeHead))
  )
    return 0
  const tails = documents.map(({ routeHead }) => {
    const starts: number[] = []
    let depth = 0
    for (const token of htmlTokens(routeHead)) {
      if (readAttr(token.attrs, 'data-snz-head') !== undefined) starts.length = 0
      else if (!depth && (token.kind === 'open' || token.kind === 'raw')) starts.push(token.index)
      if (token.name.toLowerCase() === 'template') depth += token.kind === 'close' ? -1 : 1
    }
    return starts.map((start, i) => routeHead.slice(start, starts[i + 1]))
  })
  // composeRoute starts extra markup on a new line after JSON-LD. If every route can have
  // extras, retain the ordered prefix confirmed by either inventory for each public page.
  const ambiguous = documents.every(({ routeHead }) => routeHead.includes('</script>\n'))
  const recorded = (length: number) =>
    documents.every(({ routeHead, record, data }) => {
      if (!record && !data) return true
      const { internalLinks, schemas } = extractHtmlMetadata(routeHead.slice(0, routeHead.length - length))
      return [record, data].some((entry) => {
        if (!Array.isArray(entry?.internalLinks) || !Array.isArray(entry.schemas)) return false
        const types = [...new Set([entry.schemas[0], ...schemas])]
        return (
          Bun.deepEquals(entry.internalLinks.slice(0, internalLinks.length), internalLinks) &&
          Bun.deepEquals(entry.schemas.slice(0, types.length), types)
        )
      })
    })
  let length = 0
  for (const [i, part] of tails[0].toReversed().entries()) {
    if (!tails.every((tail) => tail.at(-i - 1) === part)) break
    if (ambiguous && /<a\s|itemtype/i.test(part) && recorded(length)) break
    length += part.length
  }
  return length
}

// applyRouteHead indents each line unless it replaces an existing SEO block.
// Undo that step before link deduplication, and only if the destination stayed the same.
function originalHeadLinks(head: string, canonical: string) {
  if (!/<a\s/i.test(head) || !/<title data-snz-head>[^<]*<\/title>\n  <meta/.test(head)) return head
  return new HTMLRewriter()
    .on('a[href]', {
      element(el) {
        const href = el.getAttribute('href') ?? ''
        const authored = href.replaceAll('\n  ', '\n')
        if (href === authored) return
        const target = URL.parse(decodeEntities(href), canonical)
        if (target && target.href === URL.parse(decodeEntities(authored), canonical)?.href)
          el.setAttribute('href', authored)
      },
    })
    .transform(head)
}

function expectedFields(
  site: BuildSiteConfig,
  { title, description, canonical, slug }: { title: string; description: string; canonical: string; slug: string },
  fields: Map<string, string[]>,
  article: JsonObject | undefined,
) {
  const image = fields.get('og:image')?.[0] ?? ''
  const required = new Map(
    Object.entries({
      description,
      canonical,
      'og:title': title,
      'og:description': description,
      'og:url': canonical,
      'og:site_name': site.name,
      'og:locale': site[localization]?.forPath(publicPathFromSlug(slug)).ogLocale ?? site.locale ?? 'en',
      'og:type': article ? 'article' : 'website',
      'twitter:title': title,
      'twitter:description': description,
      'twitter:card': 'summary_large_image',
    }),
  )
  if (image || fields.get('twitter:image')?.[0] || site.image || site.ogImage) {
    required.set('og:image', image)
    required.set('twitter:image', image)
  }
  if (typeof article?.datePublished === 'string' && article.datePublished)
    required.set('article:published_time', article.datePublished)
  if (typeof article?.dateModified === 'string' && article.dateModified)
    required.set('article:modified_time', article.dateModified)
  const handle = site.twitter?.trim()
  if (handle && !/^https?:\/\//i.test(handle))
    required.set('twitter:site', handle.startsWith('@') ? handle : '@' + handle)
  return required
}

function indexPrefix(site: SiteConfig) {
  const { name, description, organization, sameAs, contact, topics, url } = site
  const notes = site.discovery?.notes
    ?.trim()
    .split(/\n\s*\n/)
    .map((note) => note.trim())
    .join('\n\n')
  const accounts = organization?.sameAs ?? sameAs
  const details = organization?.contact ?? contact
  const lines = ['# ' + name, '', '> ' + description, '']
  if (notes) lines.push(notes, '')
  if (accounts?.length || details || topics?.length) {
    lines.push('## Site facts', '')
    if (topics?.length) lines.push('- Topics: ' + topics.join(', '))
    if (accounts?.length) lines.push('- Same-as: ' + accounts.join(', '))
    if (details?.email) lines.push('- Contact: ' + details.email)
    if (details?.url) lines.push('- Contact URL: ' + absoluteUrl(url, details.url))
    lines.push('')
  }
  return lines.join('\n') + '\n'
}

function representations(slug: string) {
  return [publicMarkdownPathFromSlug(slug), routeMarkdownPathFromSlug(slug), routeJsonPathFromSlug(slug)]
}

type Finding = ReturnType<BuildError['toJSON']> & { severity: 'error'; route: string }

/** Call immediately after a successful full production build, with its complete slug list. */
export function auditDiscovery(dist: string, slugs: string[], site: BuildSiteConfig) {
  const findings: Finding[] = []
  const report = (route: string, file: string, message: string, hint: string) => {
    const error = new BuildError(message, { file: 'dist/' + file, hint })
    findings.push({ ...error.toJSON(), severity: 'error', route })
  }
  const load = (file: string) => read(dist, file) ?? undefined
  const inventory = object(load('site.manifest.json'))
  const manifest = objects(inventory?.routes)
  const { name, url, description, locale, organization, brand, product, sameAs, contact, address, topics } = site
  const publicSite = object(
    JSON.stringify({
      name,
      url,
      description,
      locale,
      organization,
      brand,
      product,
      sameAs,
      contact,
      address,
      topics,
      image: site.image ?? site.ogImage,
    }),
  )
  const generator = { name: GENERATOR_NAME, version: GENERATOR_VERSION }
  if (
    !Bun.deepEquals(inventory, {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      generator,
      site: publicSite,
      graph: '/site.jsonld',
      routes: manifest,
      components: objects(inventory?.components)
        .filter(
          ({ name, uses, schema }) =>
            typeof name === 'string' &&
            typeof uses === 'number' &&
            Number.isSafeInteger(uses) &&
            uses > 0 &&
            isJsonObject(schema),
        )
        .map(({ name, uses, schema }) => ({ name, uses, schema })),
    })
  )
    report(
      '/',
      'site.manifest.json',
      'Invalid site manifest',
      'Regenerate the public site facts and inventory from src/site.json.',
    )
  const entries = Map.groupBy(manifest, (entry) => entry.slug)
  const xml = load('sitemap.xml') ?? ''
  const languages = site[localization]
  const sitemapEntries = languages || xml.includes('hreflang') ? readSitemap(xml, true) : undefined
  if (sitemapEntries === null)
    report('/', 'sitemap.xml', 'Invalid sitemap XML or hreflang structure', 'Rebuild sitemap.xml from public routes.')
  const translations = sitemapEntries && new Map(sitemapEntries.map((entry) => [entry.canonical, entry.alternates]))
  const sitemap =
    sitemapEntries?.map((entry) => entry.canonical) ??
    [...xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/g)].map((m) => decodeEntities(m[1].trim()))
  // Even a site with no listed routes publishes a urlset.
  if (!sitemap.length && !/^\s*(?:<\?xml[^>]*>\s*)?<urlset\b[^>]*>\s*<\/urlset>\s*$/.test(xml))
    report(
      '/',
      'sitemap.xml',
      'Missing, unsafe or invalid sitemap',
      'Rebuild sitemap.xml as a regular file from public routes.',
    )
  const locations = Map.groupBy(sitemap, (url) => url)
  const graph = object(load('site.jsonld'))
  const nodes = objects(graph?.['@graph'])
  if (!Bun.deepEquals(graph, { '@context': 'https://schema.org', '@graph': nodes }))
    report('/', 'site.jsonld', 'Invalid site graph', 'Rebuild the Schema.org graph from public routes.')
  const byId = Map.groupBy(nodes, (node) => node['@id'])
  const expectedNodes = new Set<string>()
  const anonymous = new Set(nodes.filter((node) => !node['@id']).map((node) => JSON.stringify(node)))
  const index = load('llms.txt') ?? ''
  const full = load('llms-full.txt')
  const prefix = indexPrefix(site)
  const listing = index.slice(prefix.length)
  const featured = new Set(site.discovery?.featured)
  const errorPage = load('404.html')
  if (errorPage && !matchesAlternates([], translationHead(errorPage, !!languages).alternates))
    report('/404/', '404.html', 'Unexpected hreflang links', 'Remove translation links from the host error page.')
  const documents = slugs.map((slug) => {
    const route = publicPathFromSlug(slug)
    const file = route.slice(1) + 'index.html'
    const html = load(file)
    if (!html) report(route, file, 'Missing or unreadable HTML', 'Rebuild the route as a regular file.')
    const facts = pageFacts(html ?? '', !!site[localization])
    const record = entries.get(slug)?.[0]
    facts.title = original(facts.title, record?.title)
    facts.description = original(facts.description, record?.description)
    const canonical = absoluteUrl(site.url, route)
    const listed = slug !== '404' && !facts.unlisted
    if (languages || translations || facts.alternates !== undefined) {
      const expected = listed && languages ? languages.forPath(route).alternates : []
      const hint =
        'Rebuild from the translation groups in src/site.json. Include each member once, including this page.'
      if (facts.alternates === null)
        report(
          route,
          file,
          'Invalid or conditional hreflang or robots metadata',
          'Keep HTML translation links and robots visibility consistent with and without scripts.',
        )
      else if (!matchesAlternates(expected, facts.alternates)) report(route, file, 'Inconsistent hreflang links', hint)
      if (!matchesAlternates(expected, translations?.get(canonical)))
        report(route, 'sitemap.xml', 'Inconsistent hreflang links', hint)
      // For a verified directory index, findDistFile first tries its .html sibling.
      // Keep the synchronous audit on the same no-symlink reader as the page itself.
      if (expected.length && slug !== 'index' && read(dist, slug + '.html') !== undefined)
        report(route, file, 'Shadowed hreflang target', 'Remove the .html file shadowing this directory route.')
    }
    const count = listed ? 1 : 0
    for (const [name, actual] of Object.entries({
      'site.manifest.json': entries.get(slug)?.length ?? 0,
      'sitemap.xml': locations.get(canonical)?.length ?? 0,
      'site.jsonld': byId.get(canonical + '#webpage')?.length ?? 0,
    }))
      if (actual !== count)
        report(
          route,
          name,
          'Incorrect public membership',
          listed ? 'List this public route exactly once.' : 'Remove this excluded route from discovery.',
        )
    const metadata = routeJsonPathFromSlug(slug).slice(1)
    const data = listed ? object(load(metadata)) : undefined
    return { ...facts, slug, route, file, canonical, listed, record, metadata, data }
  })
  const pages = documents.filter((page) => page.listed)
  const shellLength = site[localization] ? 0 : sharedShellLength(documents)
  // writeStaticRoutes wraps the inserted body in fixed line breaks. If a preload has the same layout,
  // compare text across documents, since static navigation can change aria-current in the shell.
  const sample = site[localization] ? [] : (documents.find(({ mains }) => mains.length > 1)?.mains ?? [])
  const framed = sample.filter(({ body }) => body.startsWith('\n') && body.endsWith('\n  '))
  const slot =
    framed.length === 1
      ? sample.indexOf(framed[0])
      : sample.findIndex(({ markdown }, i) => documents.some(({ mains }) => mains[i] && mains[i].markdown !== markdown))
  for (const [file, count] of Object.entries({
    'site.manifest.json': manifest.length,
    'sitemap.xml': sitemap.length,
    'site.jsonld': nodes.filter((node) => typeof node['@id'] === 'string' && node['@id'].endsWith('#webpage')).length,
  }))
    if (count > pages.length)
      report('/', file, 'Extra public routes', 'Remove stale and excluded routes from the public inventory.')
  const titlesBySlug = Object.fromEntries(pages.map((page) => [page.slug, page.title]))
  // An excluded route can share a Markdown path with a public route.
  const published = new Set(pages.flatMap(({ slug }) => representations(slug)))
  for (const slug of slugs) {
    if (Object.hasOwn(titlesBySlug, slug)) continue
    for (const path of representations(slug)) {
      if (!published.has(path) && read(dist, path.slice(1)) !== undefined)
        report(
          publicPathFromSlug(slug),
          path.slice(1),
          'Published representation of an excluded route',
          'Remove the stale file and rebuild from public routes.',
        )
    }
  }
  const blocks = new Map<string, { route: string; block: string; link: string; primary: boolean; count: number }>()
  const rebuild =
    'Rebuild discovery from this route’s public main content. Exclude inactive responses with hidden or data-snz-no-markdown.'
  for (const page of pages) {
    const { slug, route, file, canonical, title, description } = page
    const { mains, routeHead, fields, graphs, titleCount, record: entry, metadata, data } = page
    const main = mains[page.slot ?? slot] ?? mains.find((item) => !item.excluded) ?? mains[0]
    // Links and microdata stay in the route inventory even when the shell excludes its Markdown.
    const head = routeHead.slice(0, routeHead.length - shellLength)
    const { internalLinks, schemas } = extractHtmlMetadata(originalHeadLinks(head, canonical) + (main?.body ?? ''))
    const markdown = (main && !main.excluded ? main.markdown : '') + '\n'
    const extras = objects(data?.extraJsonLd)
    const article = extras.find((node) => node['@type'] === 'BlogPosting')
    const dateModified = typeof article?.dateModified === 'string' ? article.dateModified : undefined
    const locale = site[localization]?.forPath(route).locale
    const facts = { slug, title, description, canonical, titlesBySlug, locale }
    const expected = object(JSON.stringify(buildSchemaGraph(site, { ...facts, dateModified }, extras)))
    const schemaHint = 'Regenerate the WebPage and its connected nodes from SEO and declared schemas.'
    const pageGraphs = graphs.filter((graph) =>
      [graph, ...objects(graph['@graph'])].some((node) => node['@id'] === canonical + '#webpage'),
    )
    if (!Bun.deepEquals(pageGraphs, [expected])) report(route, file, 'Inconsistent page JSON-LD', schemaHint)
    // The site graph omits WebPage.dateModified and deduplicates nodes across pages.
    const siteGraph = dateModified ? object(JSON.stringify(buildSchemaGraph(site, facts, extras))) : expected
    let inconsistent = false
    for (const node of objects(siteGraph?.['@graph'])) {
      const id = node['@id']
      expectedNodes.add(typeof id === 'string' ? id : JSON.stringify(node))
      if (typeof id === 'string' ? Bun.deepEquals(byId.get(id), [node]) : anonymous.has(JSON.stringify(node))) continue
      inconsistent = true
    }
    if (inconsistent) report(route, 'site.jsonld', 'Inconsistent site JSON-LD', schemaHint)
    if (!title || titleCount !== 1)
      report(route, file, 'Missing or duplicate title', 'Keep one nonempty SEO title in the route head.')
    for (const [key, value] of expectedFields(site, facts, fields, article)) {
      const values = fields.get(key) ?? []
      const actual = key === 'og:image' ? values.slice(0, 1) : values
      const invalidImage = key === 'og:image' && !/^https?:$/i.test(URL.parse(value)?.protocol ?? '')
      if (invalidImage || !value.trim() || !Bun.deepEquals(actual.map(normalized), [normalized(value)]))
        report(
          route,
          file,
          'Missing or inconsistent ' + key,
          'Keep one ' + key + ' matching the route SEO and site settings.',
        )
    }
    const base = Array.isArray(entry?.schemas) && entry.schemas[0] === 'CollectionPage' ? 'CollectionPage' : 'WebPage'
    const types = [...new Set([base, ...schemas, ...extras.map((node) => node['@type'])])]
    const identity: JsonObject = {
      slug,
      title,
      description,
      canonical,
      id: canonical + '#webpage',
      path: route,
      internalLinks,
      schemas: types,
      representations: { html: route, markdown: publicMarkdownPathFromSlug(slug), metadata: '/' + metadata },
    }
    if (locale) identity.locale = locale
    const routeFacts = entry?.lastModified === undefined ? identity : { ...identity, lastModified: entry.lastModified }
    const json = {
      ...routeFacts,
      extraJsonLd: extras,
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      generator,
    }
    for (const [name, valid] of Object.entries({
      [metadata]: Bun.deepEquals(data, json),
      'site.manifest.json': Bun.deepEquals(entry, routeFacts),
    }))
      if (!valid)
        report(
          route,
          name,
          'Route JSON disagrees with HTML',
          'Regenerate route metadata, links and schemas from the composed page.',
        )
    for (const path of [publicMarkdownPathFromSlug(slug), routeMarkdownPathFromSlug(slug)]) {
      if (load(path.slice(1)) !== markdown)
        report(route, path.slice(1), 'Published Markdown disagrees with HTML', rebuild)
    }
    const link =
      '- [' + title + '](' + absoluteUrl(site.url, publicMarkdownPathFromSlug(slug)) + '): ' + description + '\n'
    const primary = !featured.size || featured.has(slug)
    const block =
      llmsHeading(site, { slug, title, description, components: [], internalLinks, schemas }) + '\n' + markdown
    blocks.set(slug, { route, block, link, primary, count: 0 })
  }
  if (nodes.length > expectedNodes.size)
    report('/', 'site.jsonld', 'Unexpected site graph nodes', 'Remove undeclared nodes and rebuild the public graph.')
  const footer = '- [Entity graph](' + absoluteUrl(site.url, '/site.jsonld') + '): Connected Schema.org site graph.\n'
  // Each record follows a heading or another record. A multiline field can quote another listing.
  const byLine = Map.groupBy(blocks.values(), ({ link }) => link.slice(0, link.indexOf('\n') + 1))
  for (const group of byLine.values()) group.sort((a, b) => b.link.length - a.link.length)
  let rest = ''
  let cursor = 0
  for (const match of listing.matchAll(/(?<=\n)-[^\n]*\n/g)) {
    if (match.index < cursor) continue
    const item = byLine.get(match[0])?.find(({ link }) => listing.startsWith(link, match.index))
    if (!item) continue
    rest += listing.slice(cursor, match.index)
    const { route, primary } = item
    const inPrimary = !/^## Optional$/m.test(rest)
    if (inPrimary !== primary)
      report(
        route,
        'llms.txt',
        'Incorrect route listing',
        'Place featured routes before Optional and all remaining routes after it.',
      )
    item.count++
    cursor = match.index + item.link.length
  }
  rest += listing.slice(cursor)
  const incorrect = [...blocks.values()].filter(({ count }) => count !== 1)
  for (const { route } of incorrect)
    report(route, 'llms.txt', 'Incorrect route listing', 'Regenerate exactly one Markdown link for this route.')
  const tail =
    '## Optional\n\n- [Site manifest](' +
    absoluteUrl(site.url, '/site.manifest.json') +
    '): Machine-readable public route inventory.\n' +
    footer
  if (
    !index.startsWith(prefix) ||
    incorrect.length ||
    !rest.endsWith(tail) ||
    !/^(?:## Pages\n\n\n)?(?:## Posts\n\n\n)?$/.test(rest.slice(0, -tail.length))
  )
    report(
      '/',
      'llms.txt',
      'Unexpected discovery index content',
      'Rebuild the index with the configured notes, site facts and public pages.',
    )
  if (!full) {
    report(
      '/',
      'llms-full.txt',
      'Missing or unreadable aggregate index',
      'Rebuild llms-full.txt from the index and public route text.',
    )
    return findings
  }
  let offset = full.startsWith(index) ? index.length : full.indexOf(footer, prefix.length) + footer.length
  if (full.slice(0, offset) !== index) report('/', 'llms-full.txt', 'Aggregate index differs from llms.txt', rebuild)
  for (const entry of manifest) {
    const item = typeof entry.slug === 'string' && blocks.get(entry.slug)
    if (!item) continue
    if (!full.startsWith('\n' + item.block, offset)) {
      report(item.route, 'llms-full.txt', 'Missing or stale route text', rebuild)
      return findings
    }
    offset += item.block.length + 1
  }
  if (offset !== full.length) report('/', 'llms-full.txt', 'Unexpected aggregate text', rebuild)
  return findings
}

function matchesFeed(dist: string, file: string, expected: string | undefined, routes: string[]) {
  try {
    if (!lstatSync(dist).isDirectory()) return false
    const path = join(dist, file)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (expected !== undefined)
      return stat?.isFile() && stat.nlink === 1 && readFileSync(path).equals(Buffer.from(expected))
    return !stat || (stat.isDirectory() && routes.some((slug) => slug === file || slug.startsWith(file + '/')))
  } catch {
    return false
  }
}

export function auditPublication({ dist, routes, site, posts }: Publication) {
  const findings = auditDiscovery(dist, routes, site)
  const expected = serializeFeeds(site, posts)
  const files: (keyof NonNullable<typeof expected>)[] = ['feed.xml', 'feed.json']
  for (const file of files) {
    if (matchesFeed(dist, file, expected?.[file], routes)) continue
    const error = new BuildError(expected ? 'Missing, unsafe or inconsistent feed' : 'Unexpected or unsafe feed', {
      file: 'dist/' + file,
      hint: expected
        ? 'Regenerate this regular file from public posts in publication order.'
        : 'Remove stale feeds when there are no public posts.',
    })
    findings.push({ ...error.toJSON(), severity: 'error', route: '/' })
  }
  return findings
}
