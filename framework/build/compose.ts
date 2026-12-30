import { AsyncLocalStorage } from 'async_hooks'
import { buildErrorAt, BuildError, lineOf, type BuildErrorFrame } from './errors'
import { resolveImageAttrs, type ImageMeta } from './images'
import { extractRouteStyleBlocks, rejectStyleInRoute } from './extract-css'
import { extractRouteTopScripts, extractShellHeadScripts, HEAD_WRAPPER_RE } from './extract-js'
import { extractTemplateData } from './template-data'
import { absoluteUrl, buildSchemaGraph } from './seo'
import { loadSiteConfig as readSiteConfig, localization } from './site-config'
import type { Language } from './localization'
import { buildYear } from './source-files'
import {
  publicPath,
  publicPathFromSlug,
  publicMarkdownPathFromSlug,
  routeJsonPathFromSlug,
  slugFromPath,
} from '../runtime/lib/paths.js'
import {
  blankComments,
  closingToken,
  documentTokens,
  components,
  htmlTokens,
  isComponentOpen,
  markLines,
  parseAttrs,
  readAttr,
  readAttrs,
  rootLinks,
  setAttr,
  type ComponentMatch,
  type HtmlToken,
} from './tags'
import { dropLines, LINE_MARK_END_RE, readLine, signLines, SLOT_MARK_RE, slotMark } from './marks'
import { decodeEntities, escapeHtml } from './html'
import {
  html as safeHtml,
  renderPlaceholders,
  renderTemplate,
  SafeHtml,
  type TemplateBinding,
  type TemplateContext,
} from './template-directives'
import { ensureHeadingIds } from './heading-ids'

const SLOT_NAMED_RE = /\{\{slot:([\w-]+)\}\}/g
const SLOT_NAME_ATTR_RE = /^\s+name=["']([\w-]+)["']\s*$/i
const MAX_DEPTH = 100
// Characters of one component call. A cycle that doubles its slot or an attribute gets here long before MAX_DEPTH.
const MAX_CALL_LENGTH = 3_000_000
const SEO_RE = /<SEO((?:\s+(?:[\w-]+(?:="[^"]*")?))*)\s*\/>/i
// CSS strings, unquoted url(...), and comments are one token. `\0` fills the place of a decoded entity.
const STYLE_TOKEN_RE =
  /\\\0*[^]|"(?:\\\0*[^]|[^"\\])*"|'(?:\\\0*[^]|[^'\\])*'|\/\*[^]*?(?:\*\/|$)|url\((?![\s\0]*["'])(?:\\\0*[^]|[^)\\])*(?:\)|$)|;\0*|[()[\]{}]/gi
// A placeholder with no value, as a component file can write it.
const UNSET = '\\{\\{[\\w.-]+(?::[\\w.-]+)?(?:\\s*\\|\\s*[\\w$]+)?\\}\\}'
const UNSET_RE = new RegExp(UNSET)
const COMPONENT_VALUE_RE = /([\w-]+)="([^"]*)"/g
const CLEANUP_RE = /\{\{|class="|style="/
const UNSET_ATTR_RE = new RegExp(`(\\s)([\\w:-]+)(=)("${UNSET}")`, 'g')
const UNSET_VALUE_RE = new RegExp(`^(["']?)${UNSET}\\1$`)
const CLASS_TOKEN_RE = new RegExp(`(?:${UNSET}|\\S)+`, 'g')
const TAG_ATTR_RE = new RegExp(`([\\s/]+)([^\\s"'<>/=]+)(?:(\\s*=\\s*)("[^"]*"|'[^']*'|(?:${UNSET}|[^\\s"'>])+))?`, 'g')
// An HTML tag up to its end, or to a component in one of its attributes.
const TAG_START_RE = new RegExp(`^<[a-z][^\\s/>]*(?:${TAG_ATTR_RE.source})*`)
const SEO_ATTRS = new Set(['title', 'description', 'image', 'ogImage', 'path', 'unlisted'])

export function runtimeRequired(file: string, feature: string): never {
  throw new BuildError(`"runtime": "none" is incompatible with ${feature}`, {
    file,
    hint: 'Remove the behavior or omit "runtime" in src/site.json to keep JavaScript.',
  })
}

function outsideTemplates(html: string, selector: string, visit: (el: HTMLRewriterTypes.Element) => void) {
  let inTemplate = false
  return new HTMLRewriter()
    .on('template', {
      element(el) {
        if (inTemplate) return
        inTemplate = true
        el.onEndTag(() => {
          inTemplate = false
        })
      },
    })
    .on(selector, {
      element(el) {
        if (!inTemplate) visit(el)
      },
    })
    .transform(html)
}

/** Match syncNavCurrent. A generated body can inherit its base from the surrounding shell. */
export function staticNavigation(html: string, page: URL, localizedDocument?: string) {
  let base: URL | undefined
  if (localizedDocument && /<base\b/i.test(localizedDocument)) {
    outsideTemplates(localizedDocument, 'base[href]', (el) => {
      if (base || el.namespaceURI !== 'http://www.w3.org/1999/xhtml') return
      // Only the first href counts. Chromium gives malformed bases an opaque document base.
      const url = URL.parse(decodeEntities(el.getAttribute('href') ?? ''), page) ?? new URL('about:blank')
      base = url.protocol === 'data:' || url.protocol === 'javascript:' ? page : url
    })
  }
  return outsideTemplates(html, 'nav a[href]', (el) => {
    const url = URL.parse(decodeEntities(el.getAttribute('href') ?? ''), base ?? page)
    if (url?.origin !== page.origin) return
    if (publicPath(url.pathname) === publicPath(page.pathname)) el.setAttribute('aria-current', 'page')
    else el.removeAttribute('aria-current')
  })
}

export function staticMarkup(html: string, file: string, shell = false) {
  let out = ''
  let cursor = 0
  let manualUntil = 0
  // documentTokens skips both iframe attributes and active declarative shadow roots.
  let inert = ''
  let depth = 0
  for (const { kind, name, attrs, index, end } of htmlTokens(html)) {
    const tag = name.toLowerCase()
    if (inert) {
      if (tag === inert && kind === 'close' && --depth === 0) inert = ''
      else if (tag === 'template' && tag === inert && kind === 'open') depth++
      continue
    }
    if (kind !== 'open' && kind !== 'raw') continue
    if (
      tag === 'noscript' ||
      (tag === 'template' && !/^(open|closed)$/i.test(decodeEntities(readAttr(attrs, 'shadowrootmode') ?? '')))
    ) {
      inert = tag
      depth = 1
      continue
    }
    if (
      shell &&
      tag === 'script' &&
      [
        '<script src="/router.js" type="module"></script>',
        '<script src="/assets/js/app.js" type="module"></script>',
        '<script src="/assets/js/scroll.js" defer></script>',
      ].includes(html.slice(index, end))
    ) {
      out += html.slice(cursor, index)
      cursor = end
      continue
    }
    // HTML keeps the first occurrence of a duplicate attribute.
    const attributes = new Map<string, string>()
    for (const [key, raw] of readAttrs(attrs)) {
      if (!attributes.has(key)) attributes.set(key, raw)
    }
    const value = (key: string) =>
      decodeEntities(attributes.get(key) ?? '')
        .trim()
        .toLowerCase()
    if (
      tag === 'script' &&
      (attributes.has('src') ||
        !['application/json', 'application/ld+json', 'speculationrules'].includes(value('type')))
    )
      runtimeRequired(file, '<script>')
    if (index >= manualUntil && attributes.get('data-active') === 'manual')
      manualUntil = closingToken(htmlTokens(html, end), name)?.end ?? end
    if (index >= manualUntil && (tag === 'video' || tag === 'audio') && attributes.has('autoplay'))
      runtimeRequired(file, 'autoplay with automatic pause (use data-active="manual" for native playback)')
    if (tag === 'iframe' && attributes.has('srcdoc')) staticMarkup(decodeEntities(attributes.get('srcdoc') ?? ''), file)
    if (tag === 'link') {
      const rel = value('rel').split(/\s+/)
      if (
        rel.includes('modulepreload') ||
        value('as') === 'script' ||
        (rel.includes('prefetch') && /\.m?js(?:[?#]|$)/i.test(value('href').replace(/[\t\n\r]/g, '')))
      )
        runtimeRequired(file, 'script preload or prefetch')
    }
    if (
      tag === 'button' &&
      attributes.has('aria-controls') &&
      attributes.has('aria-expanded') &&
      !attributes.has('data-snz-ignore')
    )
      runtimeRequired(file, 'a disclosure button (use <details> and <summary>)')
    for (const key of attributes.keys()) {
      if (/^on[a-z]+$/.test(key) || key === 'data-snz-track' || key === 'data-snz-component') runtimeRequired(file, key)
      if (
        ['href', 'src', 'action', 'formaction', 'xlink:href'].includes(key) &&
        URL.parse(value(key))?.protocol === 'javascript:'
      )
        runtimeRequired(file, 'a javascript: URL')
    }
  }
  return out + html.slice(cursor)
}

function localeMetaIndex(html: string) {
  // Without scripting, noscript's head metadata is live. Keep all other inert boundaries.
  const tokens = htmlTokens(html).filter((token) => token.name.toLowerCase() !== 'noscript')
  for (const { kind, name, attrs, index } of documentTokens(tokens)) {
    if (kind === 'close' && name.toLowerCase() === 'head') break
    if (kind !== 'open' || name.toLowerCase() !== 'meta') continue
    if (!/(?:^|\s)og:locale(?:\s|$)/i.test(decodeEntities(readAttr(attrs, 'property') ?? ''))) continue
    return index
  }
}

function rejectLocaleMeta(html: string, file: string, source = html, ranges?: PostRanges) {
  const index = localeMetaIndex(html)
  if (index === undefined) return
  const at = ranges?.copies.find((copy) => copy.start === index)?.origin
  throw buildErrorAt(
    'The renderer supplies og:locale for localized routes',
    at === undefined ? html : source,
    at ?? index,
    { file, hint: 'Remove the og:locale meta tag and assign the language in src/site.json.' },
  )
}

/** STTC supplies the generator for every page, including pages without a route head. */
function withoutGenerator(html: string, ranges?: PostRanges) {
  let out = ''
  let cursor = 0
  for (const { kind, name, attrs, index, end } of documentTokens(htmlTokens(html))) {
    if (kind === 'close' && name.toLowerCase() === 'head') break
    if (kind !== 'open') continue
    if (name.toLowerCase() !== 'meta' || decodeEntities(readAttr(attrs, 'name') ?? '').toLowerCase() !== 'generator')
      continue
    out += html.slice(cursor, index)
    ranges?.replace(out.length, out.length + end - index, 0)
    cursor = end
  }
  return out + html.slice(cursor)
}

export type SchemaAttr = {
  required?: boolean
  enum?: string[]
  description?: string
  /** When true, the attribute's value is appended as a class on the template's root element. */
  asClass?: boolean
}

export type ComponentSchema = {
  description?: string
  attrs?: Record<string, SchemaAttr>
  /** Optional structured-data emitter — see build/discovery.ts. */
  schema?: { type: string; map?: Record<string, string> }
}

export type ComposeInstance = {
  name: string
  attrs: Record<string, string>
  route?: string
}

export type RouteComposeInput = {
  slug: string
  fileHint: string
  headLinks?: string[]
  data?: TemplateContext
  post?: PostBody
}

export type PostBlock = { start: number; end: number; html: string }

type PostRange = { start: number; end: number; plain: boolean; origin?: number }
type PostPoint = { at: number; kind: 'gap' | 'discarded' | 'block'; block?: PostBlock; owner?: PostRange }
// The same diagnostic marks as LINE_MARK_END_RE, anywhere in a fragment.
const LINE_MARKS = new RegExp(LINE_MARK_END_RE.source.slice(0, -1), 'g')

/** Offsets into the string being composed. Nothing here is inserted into parser input. */
class PostRanges {
  copies: PostRange[] = []
  points: PostPoint[] = []

  /** Raw slots are filled after filtered bindings. Readers that advance a
   * cursor through the output need page order, independent of insertion order. */
  renderedCopies() {
    return this.copies.length < 2 ? this.copies : this.copies.sort((a, b) => a.start - b.start)
  }

  append(other: PostRanges, offset: number) {
    for (const copy of other.copies) this.copies.push({ ...copy, start: copy.start + offset, end: copy.end + offset })
    for (const point of other.points) this.points.push({ ...point, at: point.at + offset })
  }

  /** A call inside a post inherits the surrounding copy. Only a copy inside an
   * input follows that input into another template. Each use gets new offsets. */
  slice(start: number, end: number, offset = 0) {
    const part = new PostRanges()
    for (const copy of this.copies) {
      if (copy.start >= start && copy.end <= end)
        part.copies.push({ ...copy, start: offset + copy.start - start, end: offset + copy.end - start })
    }
    for (const point of this.points) {
      if (!point.owner && point.at >= start && point.at <= end)
        part.points.push({ ...point, at: offset + point.at - start })
    }
    return part
  }

  /** Apply the same splice as the renderer. Preserve a containing copy across
   * the expansion of a component, including one that fills the entire copy. */
  replace(start: number, end: number, size: number, inserted?: PostRanges) {
    if (start === end && !size && !inserted) return
    const delta = size - (end - start)
    for (const copy of this.copies) {
      if (copy.end <= start) continue
      if (copy.start >= end) copy.start += delta
      else if (copy.start > start || copy.end < end) {
        copy.end = copy.start
        continue
      }
      copy.end += delta
    }
    this.copies = this.copies.filter((copy) => copy.start < copy.end)
    this.points = this.points.filter((point) => {
      if (point.at <= start) return true
      if (point.at < end) return false
      point.at += delta
      return true
    })
    if (inserted) this.append(inserted, start)
  }

  /** Move the expanded result into place. A skipped input belongs to the
   * enclosing post, never to an adjacent copy at the same output position. */
  expand(start: number, end: number, size: number, result: PostRanges) {
    const owner = this.copies.find((copy) => copy.start <= start && copy.end >= end)
    this.replace(start, end, size)
    for (const copy of result.copies) {
      copy.start += start
      copy.end += start
      this.copies.push(copy)
    }
    for (const point of result.points) {
      point.owner ??= owner
      point.at += start
      this.points.push(point)
    }
  }

  trim(start: number, end: number) {
    for (const copy of this.copies) {
      copy.start = Math.max(0, copy.start - start)
      copy.end = Math.min(end, copy.end) - start
    }
    this.copies = this.copies.filter((copy) => copy.start < copy.end)
    for (const point of this.points) point.at = Math.max(0, Math.min(end, point.at) - start)
  }

  /** Source-line diagnostics are the only markup added outside template rendering. */
  lines(html: string, adding: boolean) {
    let removed = 0
    for (const mark of html.matchAll(LINE_MARKS)) {
      const start = mark.index - removed
      if (adding) this.replace(start, start, mark[0].length)
      else {
        this.replace(start, start + mark[0].length, 0)
        removed += mark[0].length
      }
    }
  }
}

export type PostBody = {
  original: (PostBlock & { ordinary: boolean })[]
  html: string
  input?: PostRanges
  blocks: (PostBlock & { offset: number })[]
  copies: (PostRange & {
    convert: boolean
    omissions?: number[]
    originals?: Map<number, PostBlock>
  })[]
}

/** A character shared by the template and the post belongs to neither. Project
 * cuts through decoded attribute values, but keep HTML offsets for Markdown. */
function references(html: string, copies: PostRange[], attribute: boolean) {
  if (!html.includes('&') || !copies.length) return
  let index = 0
  let edge: 'start' | 'end' = 'start'
  let removed = 0
  const moveBefore = (end: number, start = end, replacementEnd = end) => {
    while (copies[index]?.[edge] < end) {
      const copy = copies[index]
      if (copy[edge] > start) {
        copy[edge] = edge === 'start' ? replacementEnd : start
        if ('convert' in copy) copy.convert = true
      }
      copy[edge] -= removed
      if (edge === 'end') index++
      edge = edge === 'start' ? 'end' : 'start'
    }
  }
  decodeEntities(html, (start, end, value) => {
    moveBefore(end, start, attribute ? start + value.length : end)
    if (attribute) removed += end - start - value.length
  })
  moveBefore(Infinity)
}

function finishPost(post: PostBody, ranges: PostRanges, html: string) {
  ranges.lines(html, false)
  post.html = dropLines(html)
  post.copies = []
  ranges.points.sort((a, b) => a.at - b.at)
  for (const copy of ranges.renderedCopies()) {
    const omissions: number[] = []
    const originals = new Map<number, PostBlock>()
    let convert = copy.plain
    let index = 0
    for (const { at, kind, block, owner } of ranges.points) {
      if (at < copy.start || at > copy.end) continue
      if (block) {
        if (at < copy.end && block === post.blocks[index++] && post.html.startsWith(block.html, at))
          originals.set(at, block)
      } else {
        if (owner !== copy) continue
        omissions.push(at)
        if (kind === 'discarded') convert = true
      }
    }
    post.copies.push({ ...copy, convert, omissions, originals: index === post.blocks.length ? originals : undefined })
  }
  references(post.html, post.copies, false)
  post.copies = post.copies.filter((copy) => copy.start < copy.end)
}

/** A filtered slot or an escaped attribute prints plain text. Measure each
 * piece after escaping and casing, keeping the renderer's whole-string result. */
function printedRanges(
  value: string,
  input: PostRanges,
  text: string,
  print: (part: string) => string,
  filter?: string,
) {
  const output = new PostRanges()
  if (!input.copies.length) return output
  if (input.copies.length === 1 && input.copies[0].start === 0 && input.copies[0].end === value.length) {
    if (text) output.copies.push({ start: 0, end: text.length, plain: true })
    return output
  }
  let cursor = 0
  let from = 0
  const measure = (end: number) => {
    const width = print(value.slice(cursor, end)).length
    if (filter === 'slug' && width && text[from] === '-') from++
    cursor = end
    return width
  }
  for (const copy of input.renderedCopies()) {
    const prefix = measure(copy.start)
    from += prefix
    const width = measure(copy.end)
    if (width) output.copies.push({ start: from, end: from + width, plain: true })
    from += width
  }
  const tail = measure(value.length)
  return from + tail === text.length ? output : new PostRanges()
}

/** Observe the content template's actual interpolations. The same template can
 * run again after unlisted tag pages are removed, replacing the first offsets. */
export function renderPostTemplate(
  template: string,
  context: TemplateContext,
  options: Parameters<typeof renderTemplate>[2],
  post: PostBody | undefined,
) {
  if (!post) return renderTemplate(template, context, options)
  const input = new PostRanges()
  post.input = input
  const body: TemplateBinding = {
    observe(at, text, _print, filter) {
      const end = at + (filter ? text : text.trimEnd()).length
      if (end > at) input.copies.push({ start: at, end, plain: !!filter })
      if (!filter) {
        for (const block of post.blocks) input.points.push({ at: at + block.offset, kind: 'block', block })
      }
    },
  }
  return renderTemplate(template, context, { ...options, bindings: new Map([['body', body]]) })
}

/** Where a component tag was written. */
type Origin = {
  file: string
  line: number
  /** Components whose templates led here, outermost first. */
  chain: string[]
}

/**
 * Rewrites tags, comments, scripts, and styles with `change`, and what is between them with `text`. `nested` says that
 * an attribute of the tag holds a component.
 */
function mapTokens(
  html: string,
  change: (token: string, nested: boolean) => string,
  text = (between: string) => between,
) {
  let out = ''
  let start = 0
  let end = 0
  let nested = false
  for (const token of htmlTokens(html, 0, undefined, true)) {
    // A component inside an attribute belongs to the tag around it.
    if (token.index < end) {
      nested = true
      continue
    }
    out += change(html.slice(start, end), nested) + text(html.slice(end, token.index))
    start = token.index
    end = token.end
    nested = false
  }
  return out + change(html.slice(start, end), nested) + text(html.slice(end))
}

type BuildSiteConfig = Awaited<ReturnType<typeof readSiteConfig>>

/** Attribute values are HTML attribute text: entities decode here and every placeholder escapes on render. */
function decodeAttrs(attrs: Record<string, string>) {
  return Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, decodeEntities(value)]))
}

function readRouteSeo(source: string) {
  const head = dropLines(source)
  const live = blankComments(head)
  const seoMatch = live.match(SEO_RE)
  const seoAttrs = seoMatch ? decodeAttrs(parseAttrs(seoMatch[1] ?? '')) : {}
  return { head, live, seoMatch, seoAttrs }
}

function seoFlag(value: string | undefined) {
  if (value === undefined || value === 'false') return false
  if (value === '1' || value === 'true') return true
}

export async function extractAuthoredRoute(source: string, options: Parameters<typeof extractTemplateData>[1]) {
  const { html, data } = await extractTemplateData(markLines(source, 'links'), options)
  const { body, scripts } = extractRouteTopScripts(html, options.file)
  const { html: markup, css } = extractRouteStyleBlocks(body)
  return { body: markup, css, scripts, data }
}

function routeTemplate(raw: string, data?: TemplateContext, file?: string) {
  if (!data || !Object.keys(data).length) return raw
  return renderTemplate(raw, data, { allowEach: true, placeholders: true, preserveUnknownPlaceholders: true, file })
}

/** Tag links need visibility before composition. Leave malformed directives to the route diagnostics. */
export function isUnlisted(raw: string, data?: TemplateContext, file?: string) {
  const match = routeTemplate(raw, data, file).trimStart().match(HEAD_WRAPPER_RE)
  return !!match && seoFlag(readRouteSeo(match[1]).seoAttrs.unlisted) === true
}

export type Composer = ReturnType<typeof createComposer>

export function createComposer(
  templates: Map<string, string>,
  schemas: Map<string, ComponentSchema>,
  getImageMeta: (src: string) => Record<string, ImageMeta> | Promise<Record<string, ImageMeta>>,
  onInstance?: (inst: ComposeInstance) => void,
  /** Names of components that have a lifecycle <script>. Their root gets data-snz-component. */
  scriptsByComponent?: Set<string>,
  dataByComponent = new Map<string, TemplateContext>(),
  options: {
    inMemory?: { site: BuildSiteConfig; year: string }
    siteFile?: string
    linkSources?: Map<string, BuildErrorFrame | null>
    onImage?: (route: string | undefined, token: HtmlToken) => void
  } = {},
) {
  let siteConfig: BuildSiteConfig | null = null
  // Routes compose at the same time, so each one carries its own slug.
  const currentRoute = new AsyncLocalStorage<RouteComposeInput>()
  const sources: Omit<Origin, 'line'>[] = []

  async function loadSiteConfig() {
    if (siteConfig) return siteConfig
    siteConfig = options.inMemory?.site ?? (await readSiteConfig(options.siteFile ?? 'src/site.json'))
    return siteConfig
  }

  function resetSiteConfig() {
    siteConfig = null
  }

  function escapeAttr(value: string) {
    return escapeHtml(value)
  }

  const UNRESOLVED_PLACEHOLDER_RE = /\{\{[\w.-]+(?::[\w.-]+)?\}\}/

  type Kept = { start: number; end: number; at: number }

  /** Cleanup only reads ordinary attributes. Record the retained slices so that
   * dropping half a post never transfers its ownership to a template separator. */
  function attributeParts(value: string, kept?: Kept[]) {
    let out = ''
    let separator = ''
    return {
      add(start: number, end: number, next: string) {
        const part = value.slice(start, end).trim()
        if (!part || UNSET_RE.test(part)) return
        out += separator
        if (kept) {
          const from = value.indexOf(part, start)
          kept.push({ start: from, end: from + part.length, at: out.length })
        }
        out += part
        separator = next
      },
      result: () => out,
    }
  }

  function cleanClassAttr(value: string, kept?: Kept[]) {
    if (!kept) return (value.match(CLASS_TOKEN_RE) ?? []).filter((token) => !UNSET_RE.test(token)).join(' ')
    const parts = attributeParts(value, kept)
    for (const token of value.matchAll(CLASS_TOKEN_RE)) parts.add(token.index, token.index + token[0].length, ' ')
    return parts.result()
  }

  /** Drops declarations with an unresolved placeholder. A `;` in a string, brackets, or an entity does not end one. */
  function cleanStyleAttr(value: string, kept?: Kept[]) {
    const parts = attributeParts(value, kept)
    // Decoded at the same length, so a position in `css` is a position in `value`.
    const css = value.replace(/&#?\w+;/g, (entity) => {
      const text = decodeEntities(entity)
      // `&bogus;` and `&ampx;` keep a `;` of their own.
      return text.length > 2 ? entity : text.padEnd(entity.length, '\0')
    })
    let start = 0
    let depth = 0
    for (const { 0: token, index } of css.matchAll(STYLE_TOKEN_RE)) {
      if (/^[([{]$/.test(token)) depth++
      else if (/^[)\]}]$/.test(token)) depth = Math.max(0, depth - 1)
      else if (token.startsWith(';') && depth === 0) {
        const end = index + token.length
        parts.add(start, index, value.slice(index, end) + ' ')
        start = end
      }
    }
    parts.add(start, value.length, '')
    return parts.result()
  }

  /** Project a changed class or style onto its surviving tokens or declarations.
   * Do not give template separators to copies that were removed entirely. */
  function retainedRanges(input: PostRanges, kept: Kept[], start: number) {
    const projected = new PostRanges()
    for (const copy of input.copies) {
      let from
      let to = 0
      for (const part of kept) {
        if (part.end <= copy.start || part.start >= copy.end) continue
        from ??= part.at + Math.max(0, copy.start - part.start)
        to = part.at + Math.min(copy.end, part.end) - part.start
      }
      if (from !== undefined) projected.copies.push({ start: start + from, end: start + to, plain: copy.plain })
    }
    if (input.points.length) projected.points.push({ at: start, kind: 'gap' })
    return projected
  }

  /** Apply each cleanup at its actual position. A raw slot can contain a
   * component with its own quotes, so its enclosing value cannot be reparsed. */
  function pruneAttrs(text: string, pattern: RegExp, ranges: PostRanges | undefined, offset: number) {
    return text.replace(pattern, (attr, lead: string, name: string, equals: string, value = '', index: number) => {
      const plain = equals === '=' && value.startsWith('"') && /\s$/.test(lead)
      if (!UNSET_RE.test(value) && !(plain && /^(?:class|style)$/.test(name))) return attr
      const space = plain ? lead.slice(0, -1) : ''
      const change = (replacement: string, projected?: PostRanges) => {
        if (ranges && replacement !== attr) {
          ranges.replace(offset + index, offset + index + attr.length, replacement.length, projected)
          offset += replacement.length - attr.length
        }
        return replacement
      }
      if (UNSET_VALUE_RE.test(value)) return change(space)
      const clean = { class: cleanClassAttr, style: cleanStyleAttr }[name.toLowerCase()]
      if (!clean) return attr
      const quote = value.match(/^["']/)?.[0]
      const raw = quote ? value.slice(1, -1) : value
      const kept: Kept[] | undefined = ranges ? [] : undefined
      const cleaned = clean(raw, kept)
      if (!cleaned) return change(space)
      // A space between declarations would end an unquoted value.
      const mark = quote ?? '"'
      const prefix = `${space} ${name}${equals}${mark}`
      const replacement = prefix + cleaned + mark
      if (!ranges || !kept || replacement === attr) return replacement
      const start = offset + index + attr.length - value.length + (quote ? 1 : 0)
      const input = ranges.slice(start, start + raw.length)
      return change(replacement, retainedRanges(input, kept, prefix.length))
    })
  }

  /** The plain spelling is found anywhere in comments and tags containing
   * nested components. Elsewhere only clean attributes, never text inside a value. */
  function pruneOptionalPlaceholders(tag: string, nested: boolean, ranges?: PostRanges, offset = 0) {
    // The text of a data script is not markup of this template.
    if (nested || !/^<script[\s/>]/i.test(tag)) {
      const start = nested ? '' : (tag.match(TAG_START_RE)?.[0] ?? '')
      const at = offset + start.length
      let rest = pruneAttrs(tag.slice(start.length), /(\s)(class)(=)("[^"]*")/g, ranges, at)
      rest = pruneAttrs(rest, /(\s)(style)(=)("[^"]*")/g, ranges, at)
      tag = start + pruneAttrs(rest, UNSET_ATTR_RE, ranges, at)
    }
    return tag.replace(TAG_START_RE, (attrs) => pruneAttrs(attrs, TAG_ATTR_RE, ranges, offset))
  }

  /**
   * A content template may leave an optional field unset. Inside a component's children that drops the
   * attribute, as it does in a component template.
   */
  function pruneUnsetFields(html: string, file: string, ranges?: PostRanges) {
    if (!UNRESOLVED_PLACEHOLDER_RE.test(html)) return html
    let out = ''
    let cursor = 0
    for (const m of components(html, file, (index) => originAt(html, index, file))) {
      out += html.slice(cursor, m.childrenIndex)
      let offset = out.length
      const advance = (text: string) => {
        offset += text.length
        return text
      }
      out += mapTokens(
        m.children,
        (tag, nested) =>
          advance(UNRESOLVED_PLACEHOLDER_RE.test(tag) ? pruneOptionalPlaceholders(tag, nested, ranges, offset) : tag),
        advance,
      )
      cursor = m.childrenIndex + m.children.length
    }
    return out + html.slice(cursor)
  }

  function titleCase(slug: string) {
    if (slug === '404') return 'Not found'
    const label = slug.split('/').filter(Boolean).at(-1) ?? slug
    return label
      .split(/[-_]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')
  }

  async function enrichSeoAttrs(attrs: Record<string, string>) {
    const site = await loadSiteConfig()
    const title = attrs.title ?? site.name
    const description = attrs.description ?? site.description
    const path = attrs.path ?? '/'
    const canonical = absoluteUrl(site.url, path)
    const imagePath = attrs.image ?? attrs.ogImage ?? site.image ?? site.ogImage ?? ''
    const image = imagePath ? absoluteUrl(site.url, imagePath) : ''
    const schema = buildSchemaGraph(site, {
      title,
      description,
      canonical,
      slug: slugFromPath(path),
    })

    return {
      title,
      description,
      canonical,
      image,
      locale: site.locale ?? 'en',
      twitter: site.twitter ?? '',
      siteName: site.name,
      schemaJson: JSON.stringify(schema),
    }
  }

  async function enrichComponentAttrs(call: ComponentMatch, attrs: Record<string, string>): Promise<TemplateContext> {
    if (call.name === 'Image') {
      const meta = getImageMeta(attrs.src ?? '')
      const resolved = resolveImageAttrs(meta instanceof Promise ? await meta : meta, attrs)
      return { ...resolved, imgMain: safeHtml(resolved.imgMain) }
    }

    const site = await loadSiteConfig()
    return { siteName: site.name, currentYear: options.inMemory?.year ?? buildYear(), ...attrs }
  }

  function loadComponent(name: string, at: BuildErrorFrame) {
    const tpl = templates.get(name)
    if (tpl !== undefined) return tpl
    // No case-insensitive fallback. Suggest the right cased name if close.
    const candidates = [...templates.keys()].filter((k) => k.toLowerCase() === name.toLowerCase())
    const hint = candidates.length
      ? `Did you mean <${candidates[0]} ... />? (PascalCase required.)`
      : `Create src/components/${name}.html`
    throw new BuildError(`Unknown component <${name} />`, { ...at, hint })
  }

  function validateAttrs(name: string, attrs: Record<string, string>, at: BuildErrorFrame) {
    const schema = schemas.get(name)
    if (!schema) return // no schema = no validation (back-compat)

    const declared = schema.attrs ?? {}
    for (const [key, rule] of Object.entries(declared)) {
      const allowsEmptyAlt = name === 'Image' && key === 'alt' && attrs[key] === ''
      if (rule.required && !allowsEmptyAlt && (attrs[key] === undefined || attrs[key] === '')) {
        throw new BuildError(`<${name} /> missing required attribute "${key}"`, {
          ...at,
          hint: rule.description,
        })
      }
      if (rule.enum && attrs[key] !== undefined && attrs[key] !== '' && !rule.enum.includes(attrs[key])) {
        throw new BuildError(
          `<${name} /> attribute "${key}" must be one of ${rule.enum.join(', ')} — got "${attrs[key]}"`,
          at,
        )
      }
    }
    for (const key of Object.keys(attrs)) {
      if (declared[key] !== undefined) continue
      if (key === 'track') continue
      throw new BuildError(`<${name} /> has unknown attribute "${key}"`, {
        ...at,
        hint: `Declared attrs: ${Object.keys(declared).join(', ') || '(none)'} — add it to the inline schema comment if intended.`,
      })
    }
  }

  function templateSlotNames(template: string) {
    return new Set([...template.matchAll(SLOT_NAMED_RE)].map((m) => m[1]))
  }

  /** Split only the template's own named slots. A nested component keeps its children. */
  function readSlots(children: string, template: string, input?: PostRanges) {
    const ownSlots = templateSlotNames(template)
    const named = new Map<string, string>()
    const ranges = new Map<string, PostRanges>()
    let replaced = false
    let rest = ''
    let pos = 0
    if (ownSlots.size) {
      const tokens = htmlTokens(children)
      for (let next = tokens.next(); !next.done; next = tokens.next()) {
        const token = next.value
        if (token.kind !== 'open' || token.selfClosing) continue
        if (/^[A-Z]/.test(token.name)) closingToken(tokens, token.name)
        const slot = token.name === 'slot' ? token.attrs.match(SLOT_NAME_ATTR_RE)?.[1] : undefined
        if (slot === undefined || !ownSlots.has(slot)) continue
        const close = closingToken(tokens, 'slot')
        if (!close) break
        replaced ||= named.has(slot)
        named.set(slot, children.slice(token.end, close.index))
        rest += children.slice(pos, token.index)
        if (input) {
          const shift = token.index - rest.length
          ranges.set('slot:' + slot, input.slice(token.end - shift, close.index - shift))
          input.replace(rest.length, close.end - shift, 0)
        }
        pos = close.end
      }
    }
    rest += children.slice(pos)
    if (input) {
      const start = rest.length - rest.trimStart().length
      const end = start + rest.trim().length
      input.trim(start, end)
      ranges.set('slot', input)
    }
    return { rest: rest.trim(), named, replaced, ranges }
  }

  function attributeRanges(
    call: ComponentMatch,
    input: PostRanges,
    values: Map<string, PostRanges>,
    context: TemplateContext,
  ) {
    const opening = call.full.slice(0, call.childrenIndex - call.index)
    for (const match of opening.matchAll(COMPONENT_VALUE_RE)) {
      const [, name, raw] = match
      if (name === 'slot' || (call.name === 'Image' && name === 'imgMain')) continue
      const end = match.index + match[0].length - 1
      const value = input.slice(end - raw.length, end)
      value.lines(raw, false)
      references(dropLines(raw), value.renderedCopies(), true)
      value.copies = value.copies.filter((copy) => copy.start < copy.end)
      values.set(name, value)
    }
    const alt = values.get('alt')
    if (call.name === 'Image' && alt && context.imgMain instanceof SafeHtml && typeof context.alt === 'string') {
      const image = new PostRanges()
      const printed = printedRanges(context.alt, alt, escapeHtml(context.alt), escapeHtml)
      image.append(printed, context.imgMain.value.indexOf(' alt="') + 6)
      if (alt.points.length) image.points.push({ at: 0, kind: 'gap' })
      values.set('imgMain', image)
    }
  }

  function componentBindings(
    template: string,
    context: TemplateContext,
    values: Map<string, PostRanges>,
    output: PostRanges,
    rest: string,
    named: Map<string, string>,
  ) {
    const bindings = new Map<string, TemplateBinding>()
    const conditional = template.includes('{#if') || template.includes('{#each')
    for (const [key, input] of values) {
      const value = context[key]
      const raw = value instanceof SafeHtml
      const text = raw ? value.value : String(value ?? '')
      const omitted = input.points.some((point) => point.kind !== 'block')
      if (!input.copies.length && !omitted && !(conditional && text.trim())) continue
      bindings.set(key, {
        omitted,
        observe(at, printed, print, filter) {
          // Unfiltered slots are filled later, after tokenizing the template.
          if (raw && !filter) {
            if (key === 'imgMain') output.append(input, at)
          } else if (input.copies.length) {
            const plain = input.slice(0, Infinity)
            if (raw && key !== 'imgMain') plain.lines(key === 'slot' ? rest : (named.get(key.slice(5)) ?? ''), false)
            output.append(printedRanges(text, plain, printed, print, filter), at)
          }
        },
      })
    }
    return bindings
  }

  /** One pass. Slot tokens belong to the existing renderer. Feed ownership is
   * copied alongside the slot only when the renderer actually inserts it. */
  function renderTemplateOnce(
    call: ComponentMatch,
    template: string,
    attrs: TemplateContext,
    chain: string[],
    input?: PostRanges,
  ) {
    const { name, children } = call
    const file = componentFileHint(name)
    const start = call.childrenIndex - call.index
    const { rest, named, replaced, ranges } = readSlots(
      children,
      template,
      input?.slice(start, start + children.length),
    )
    const slots: { text: string; input?: PostRanges }[] = []
    const slotValue = (key: string, text: string) => {
      return safeHtml(dropLines(text), slotMark(slots.push({ text, input: ranges.get(key) }) - 1))
    }
    const componentData = dataByComponent.get(name)
    const context: TemplateContext = { ...componentData, ...attrs, slot: slotValue('slot', rest) }
    for (const slot of templateSlotNames(template))
      context['slot:' + slot] = slotValue('slot:' + slot, named.get(slot) ?? '')
    if (input) attributeRanges(call, input, ranges, context)
    const output = input && new PostRanges()
    const bindings = output && componentBindings(template, context, ranges, output, rest, named)
    const rendered = renderTemplate(signLines(template, sources.push({ file, chain }) - 1), context, {
      site: schemas.get(name)?.attrs?.site ? undefined : siteConfig,
      allowEach: !!componentData,
      placeholders: true,
      preserveUnknownPlaceholders: true,
      file,
      bindings,
    })
    if (bindings && output) {
      // Image's generated tag and its alt print the same input.
      const alt = bindings.get('alt')
      const image = bindings.get('imgMain')
      if (name === 'Image' && alt && image && (alt.printed || image.printed)) alt.printed = image.printed = true
      for (const binding of bindings.values()) {
        if (!binding.skipped) continue
        for (const at of binding.skipped) output.points.push({ at, kind: 'gap' })
        if (!binding.printed) output.points.push({ at: rendered.length, kind: 'discarded' })
      }
      if (children) {
        const text = mapTokens(rendered, () => '')
        if (replaced || slots.some(({ text: slot }, index) => slot.trim() && !text.includes(slotMark(index))))
          output.points.push({ at: rendered.length, kind: 'discarded' })
      }
    }
    let position = 0
    const fill = (text: string) => {
      let shift = 0
      const filled = text.replace(SLOT_MARK_RE, (token, index, at: number) => {
        const entry = slots[Number(index)]
        const slot = entry?.text ?? ''
        if (output) {
          const offset = position + at + shift
          output.replace(offset, offset + token.length, slot.length, entry?.input)
          shift += slot.length - token.length
        }
        return slot
      })
      position += filled.length
      return filled
    }
    // A broken component name can split a slot mark during tokenization. Keep its original diagnostic.
    if (!CLEANUP_RE.test(rendered) && !/<[A-Z]/.test(rendered)) {
      const filled = rendered.replace(SLOT_MARK_RE, (_, index) => slots[Number(index)]?.text ?? '')
      if (!CLEANUP_RE.test(filled)) return { html: output ? fill(rendered) : filled, ranges: output }
    }
    const fillTag = (tag: string, nested: boolean) => {
      const at = position
      const filled = fill(tag)
      const clean = pruneOptionalPlaceholders(filled, nested, output, at)
      position = at + clean.length
      return clean
    }
    const html = mapTokens(rendered, fillTag, fill)
    return { html, ranges: output }
  }

  function componentFileHint(name: string) {
    return `src/components/${name}.html`
  }

  async function expandOne(m: ComponentMatch, { chain: origin, ...at }: Origin, input?: PostRanges) {
    const chain = [...origin, m.name]
    // A cycle can pass through components that are not in it, so wait for a name that comes back.
    if ((chain.length > MAX_DEPTH || m.full.length > MAX_CALL_LENGTH) && origin.includes(m.name)) {
      const cycle = chain.slice(chain.lastIndexOf(m.name, -2))
      throw new BuildError(`Components nest more than ${MAX_DEPTH} levels deep: ${cycle.join(' > ')}`, {
        ...at,
        hint: 'A component that renders itself needs a condition, such as {#if ...}, that ends the cycle.',
      })
    }

    const rawAttrs = decodeAttrs(m.attrs)
    let attrs: TemplateContext
    try {
      validateAttrs(m.name, rawAttrs, at)
      attrs = await enrichComponentAttrs(m, rawAttrs)
    } catch (err) {
      if (err instanceof BuildError && err.line) throw err
      throw new BuildError(err instanceof Error ? err.message : String(err), {
        file: err instanceof BuildError ? (err.file ?? at.file) : at.file,
        line: at.line,
        hint: err instanceof BuildError ? err.hint : 'Check the component attributes and referenced source files.',
      })
    }
    if (onInstance) onInstance({ name: m.name, attrs: rawAttrs, route: currentRoute.getStore()?.slug })

    const template = loadComponent(m.name, at)
    try {
      const { html, ranges } = renderTemplateOnce(m, template, attrs, chain, input)
      const composed = await compose(html, componentFileHint(m.name), chain, ranges)
      return { html: augmentRoot(m.name, composed, rawAttrs, at, ranges), ranges }
    } catch (err) {
      if (!(err instanceof BuildError)) throw err
      err.file ??= componentFileHint(m.name)
      const frame = { ...at, label: `<${m.name} />` }
      // A deep recursion passes the same invocation many times; one frame says it.
      const seen = err.frames.some((f) => f.file === frame.file && f.line === frame.line && f.label === frame.label)
      throw seen ? err : err.addFrame(frame)
    }
  }

  /** Puts class-backed attrs, the lifecycle marker, and `track` on the first element of the composed output. */
  function augmentRoot(
    name: string,
    html: string,
    rawAttrs: Record<string, string>,
    at: BuildErrorFrame,
    ranges?: PostRanges,
  ) {
    const schema = schemas.get(name)
    const asClassAttrs = schema?.attrs
      ? Object.entries(schema.attrs)
          .filter(([, rule]) => rule.asClass)
          .map(([k]) => k)
      : []
    const extraClasses = asClassAttrs.flatMap((k) => (rawAttrs[k] ?? '').trim().split(/\s+/).filter(Boolean))
    for (const cls of extraClasses) {
      if (!/^[A-Za-z_][\w-]*$/.test(cls)) {
        throw new BuildError(`Invalid class token "${cls}" from <${name} /> attribute`, {
          ...at,
          hint: 'Class-backed attrs may contain space-separated class tokens only.',
        })
      }
    }
    const track = rawAttrs.track?.trim()

    // Built-in components don't get data-snz-component injected (chrome, primitives).
    const hasComponentScript = scriptsByComponent?.has(name) ?? false
    if (extraClasses.length === 0 && !hasComponentScript && !track) return html

    let pos = 0
    for (const token of htmlTokens(html)) {
      if (dropLines(html.slice(pos, token.index)).trim()) return html
      pos = token.end
      if (token.kind === 'comment') continue
      if (token.kind !== 'open' && token.kind !== 'raw') return html

      const start = token.index + 1 + token.name.length
      const edit =
        ranges && ((from: number, to: number, size: number) => ranges.replace(start + from, start + to, size))
      let { attrs } = token
      if (extraClasses.length) {
        attrs = setAttr(attrs, 'class', [readAttr(attrs, 'class'), ...extraClasses].filter(Boolean).join(' '), edit)
      }
      // A root that is another component keeps that component's name first.
      const mounted = (readAttr(attrs, 'data-snz-component') ?? '').split(/\s+/).filter(Boolean)
      if (hasComponentScript && !mounted.includes(name)) {
        attrs = setAttr(attrs, 'data-snz-component', [...mounted, name].join(' '), edit)
      }
      if (track && readAttr(attrs, 'data-snz-track') === undefined) {
        attrs = setAttr(attrs, 'data-snz-track', escapeAttr(track), edit)
      }
      return html.slice(0, start) + attrs + html.slice(start + token.attrs.length)
    }
    return html
  }

  async function composeAuthored(html: string, file: string, ranges?: PostRanges) {
    const source = sources.push({ file, chain: [] }) - 1
    const route = currentRoute.getStore()
    const post = route?.post
    const signed = signLines(markLines(html), source)
    ranges?.lines(html, false)
    ranges?.lines(signed, true)
    const composed = await compose(pruneUnsetFields(signed, file, ranges), file, [], ranges)
    if (post && ranges) finishPost(post, ranges, composed)
    else ranges?.lines(composed, false)
    // A slot can move a link into a comment or text. Match only tags the checker sees after expansion.
    const links = options.linkSources
    if (
      (links && /<(?:a|area)\s/i.test(composed)) ||
      (options.onImage &&
        (composed.includes('assets/images/') || composed.includes('&') || /<(?:img|script)\s/i.test(composed)))
    ) {
      for (const token of htmlTokens(composed)) {
        options.onImage?.(route?.slug, token)
        if (token.kind !== 'open' || !links || !/^(?:a|area)$/i.test(token.name)) continue
        const mark = readLine(composed, token.index)
        if (!mark) continue
        for (const href of rootLinks(token)) {
          links.set(href, links.has(href) ? null : { file: sources[mark.source].file, line: mark.line, label: href })
        }
      }
    }
    return post && ranges ? post.html : dropLines(composed)
  }

  /** Where the component at `index` was written: its mark says, or else it was made by this fragment. */
  function originAt(html: string, index: number, file: string, chain: string[] = []): Origin {
    const mark = readLine(html, index)
    const source = mark && sources[mark.source]
    return source ? { ...source, line: mark.line } : { file, chain, line: lineOf(html, index) }
  }

  async function compose(html: string, file: string, chain: string[], ranges?: PostRanges): Promise<string> {
    const at = (index: number) => originAt(html, index, file, chain)
    let out = ''
    let cursor = 0
    // expandOne resolves the components inside each fragment, so only the source is scanned here.
    for (const m of components(html, file, at)) {
      // Strip the call's mark so an expanded root link cannot inherit the call's line.
      const before = html.slice(cursor, m.index)
      const prefix = before.replace(LINE_MARK_END_RE, '')
      ranges?.replace(out.length + prefix.length, out.length + before.length, 0)
      out += prefix
      const end = out.length + m.full.length
      const expanded = await expandOne(m, at(m.index), ranges?.slice(out.length, end))
      if (ranges && expanded.ranges) ranges.expand(out.length, end, expanded.html.length, expanded.ranges)
      out += expanded.html
      cursor = m.index + m.full.length
    }
    return out + html.slice(cursor)
  }

  /**
   * Strips the leading head wrapper. The body keeps one newline per stripped line, so error lines in
   * the body still match the route source.
   */
  function stripHeadWrapper(raw: string, fileHint: string, post?: PostBody) {
    const html = raw.trimStart()
    const newlines = (text: string) => '\n'.repeat(text.split('\n').length - 1)
    const lead = raw.slice(0, raw.length - html.length)
    const match = html.match(HEAD_WRAPPER_RE)
    const removed = lead + (match?.[0] ?? '')
    const padding = newlines(removed)
    const body = padding + raw.slice(removed.length).trimEnd()
    const ranges = post?.input?.slice(removed.length, Infinity, padding.length)
    ranges?.trim(0, body.length)
    if (!match) return { seoAttrs: {}, extraHead: '', body, ranges }
    const { head, live, seoMatch, seoAttrs } = readRouteSeo(match[1])
    if (!seoMatch && /<SEO\b/i.test(live)) {
      throw new BuildError('<SEO> must be self-closing', { file: fileHint, hint: 'Use <SEO ... /> inside <head>.' })
    }
    let end = 0
    for (const token of htmlTokens(head)) {
      // A component name inside an attribute is text here.
      if (token.index < end) continue
      end = token.end
      if (!isComponentOpen(token) || token.index === seoMatch?.index) continue
      if (token.name !== 'SEO' && !templates.has(token.name)) continue
      throw buildErrorAt(
        `<${token.name} /> cannot render in the route <head>`,
        raw,
        lead.length + match[0].indexOf('>') + 1 + token.index,
        { file: fileHint, hint: 'The route <head> takes one <SEO ... /> and plain HTML. Move components to the body.' },
      )
    }
    const seoAt = seoMatch?.index ?? 0
    const extraHead = (head.slice(0, seoAt) + head.slice(seoAt + (seoMatch?.[0].length ?? 0))).trim()
    return { seoAttrs, extraHead: withoutGenerator(extraHead), body, ranges }
  }

  function validateSeoAttrs(attrs: Record<string, string>, fileHint: string) {
    for (const name of Object.keys(attrs)) {
      if (SEO_ATTRS.has(name)) continue
      throw new BuildError(`<SEO /> has unknown attribute "${name}"`, {
        file: fileHint,
        hint: `Supported attrs: ${[...SEO_ATTRS].join(', ')}.`,
      })
    }
  }

  function seoBooleanAttr(attrs: Record<string, string>, name: string, fileHint: string) {
    const value = seoFlag(attrs[name])
    if (value !== undefined) return value
    throw new BuildError(`<SEO /> attribute "${name}" must be bare, "true", or "false"`, {
      file: fileHint,
      hint: `Use ${name}, ${name}="true", or remove the attribute.`,
    })
  }

  function mergeSeoAttrs(site: BuildSiteConfig, slug: string, overrides: Record<string, string>, fileHint: string) {
    const path = publicPathFromSlug(slug)
    if (overrides.path && overrides.path !== path) {
      throw new BuildError('<SEO /> path does not match its route', {
        file: fileHint,
        hint: `Remove path, or use path="${path}". Canonical URLs are derived from the route filename.`,
      })
    }
    const title = slug === 'index' ? site.name : `${titleCase(slug)} — ${site.name}`
    return { title, path, description: site.description, ...overrides }
  }

  function twitterSiteMeta(handle: string) {
    const value = handle.trim()
    if (!value || /^https?:\/\//i.test(value)) return ''
    const site = value.startsWith('@') ? value : `@${value}`
    return `\n<meta name="twitter:site" content="${escapeAttr(site)}">`
  }

  async function expandSeoMarkup(attrs: Record<string, string>, unlisted: boolean, language?: Readonly<Language>) {
    const seo = await enrichSeoAttrs(attrs)
    const schemaJson = seo.schemaJson.replace(/</g, '\\u003c')
    const robots = unlisted ? '\n<meta name="robots" content="noindex,nofollow">' : ''
    const slug = slugFromPath(attrs.path ?? '/')
    const translations = (language?.alternates ?? [])
      .map(({ locale, canonical }) => `\n<link rel="alternate" hreflang="${locale}" href="${escapeAttr(canonical)}">`)
      .join('')
    const representations = unlisted
      ? ''
      : `
<link rel="alternate" type="text/markdown" href="${escapeAttr(publicMarkdownPathFromSlug(slug))}">
<link rel="describedby" type="application/json" href="${escapeAttr(routeJsonPathFromSlug(slug))}">
<link rel="describedby" href="/llms.txt">`
    return `<title>${escapeAttr(seo.title)}</title>
<meta name="description" content="${escapeAttr(seo.description)}">${robots}
<meta name="generator" content="STTC">
<link rel="canonical" href="${escapeAttr(seo.canonical)}">${translations}${representations}
<meta property="og:type" content="website">
<meta property="og:site_name" content="${escapeAttr(seo.siteName)}">
<meta property="og:title" content="${escapeAttr(seo.title)}">
<meta property="og:description" content="${escapeAttr(seo.description)}">
<meta property="og:url" content="${escapeAttr(seo.canonical)}">
<meta property="og:image" content="${escapeAttr(seo.image)}">
<meta property="og:locale" content="${escapeAttr(language?.ogLocale ?? seo.locale)}">${twitterSiteMeta(seo.twitter)}
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeAttr(seo.title)}">
<meta name="twitter:description" content="${escapeAttr(seo.description)}">
<meta name="twitter:image" content="${escapeAttr(seo.image)}">
<script type="application/ld+json">${schemaJson}</script>`
  }

  function prepareRoute(raw: string, route: RouteComposeInput) {
    return currentRoute.run(route, () => composeRoute(raw, route))
  }

  async function composeRoute(
    raw: string,
    route: RouteComposeInput,
  ): Promise<{ html: string; unlisted: boolean; renderedBody?: string; locale?: string }> {
    const { slug, fileHint, headLinks = [], data } = route
    const routedRaw = routeTemplate(raw, data, fileHint)
    rejectStyleInRoute(routedRaw, fileHint)

    const { seoAttrs, extraHead: seoHead, body, ranges } = stripHeadWrapper(routedRaw, fileHint, route.post)
    const inlineSeo = blankComments(body).search(/<SEO\b/i)
    if (inlineSeo !== -1) {
      throw buildErrorAt('<SEO /> is only accepted inside the route <head>', body, inlineSeo, {
        file: fileHint,
        hint: 'Keep exactly one self-closing <SEO ... /> inside the route <head>.',
      })
    }
    const seoOverrides = { ...seoAttrs }
    validateSeoAttrs(seoOverrides, fileHint)
    const unlisted = seoBooleanAttr(seoOverrides, 'unlisted', fileHint)
    delete seoOverrides.unlisted

    const site = await loadSiteConfig()
    const language = site[localization]?.forPath(publicPathFromSlug(slug))
    if (language && seoHead) rejectLocaleMeta(routedRaw, fileHint)
    const attrs = mergeSeoAttrs(site, slug, seoOverrides, fileHint)
    const seoMarkup = await expandSeoMarkup(attrs, unlisted || slug === '404', language)
    const composedBody = ensureHeadingIds(await composeAuthored(body, fileHint, ranges), fileHint).trimStart()
    const headExtras = [seoHead, ...headLinks].filter(Boolean)
    const extraHead = headExtras.length ? `\n${headExtras.join('\n')}` : ''
    return {
      html: `<head>\n${seoMarkup}${extraHead}\n</head>\n${composedBody}`,
      locale: language?.locale,
      unlisted,
      renderedBody: extraHead ? undefined : composedBody,
    }
  }

  async function prepareRouteSource(raw: string, route: RouteComposeInput) {
    return (await prepareRoute(raw, route)).html
  }

  async function prepareShellSource(raw: string, locale?: string, source = raw) {
    const fileHint = 'src/shell.html'
    if (/<SEO\b/i.test(blankComments(raw))) {
      throw new BuildError('<SEO /> is route-only and cannot appear in src/shell.html', {
        file: fileHint,
        hint: 'Put one <SEO ... /> directive in each route <head>.',
      })
    }
    // Substitute shell-level site config placeholders before component expansion.
    const site = await loadSiteConfig()
    const scroll = site.scroll ?? 'lenis'
    const shellVars = {
      siteName: site.name,
      currentYear: options.inMemory?.year ?? buildYear(),
      locale: locale ?? site.locale ?? 'en',
      scroll,
    }
    function substitute(input: string) {
      let substituted = renderPlaceholders(input, shellVars, {
        site,
        placeholders: true,
        preserveUnknownPlaceholders: true,
      })
      if (scroll === 'native') {
        substituted = substituted.replace(/\s+data-scroll=(['"])[^'"]*\1/i, '')
        if (site.runtime !== 'none')
          substituted = substituted.replace(
            /\n?[ \t]*<script\b[^>]*\bsrc=(['"])\/assets\/js\/scroll\.js\1[^>]*><\/script>[ \t]*/i,
            '',
          )
      }
      return substituted
    }
    const substituted = substitute(raw)
    // Components can supply the property value. Track authored meta openings
    // through slot and generator edits and check attributes only after composition.
    let ranges: PostRanges | undefined
    if (locale && /<meta/i.test(raw)) {
      const marked = source.replace(/<meta/gi, (tag: string, at: number) => slotMark(at) + tag)
      const selected =
        source === raw
          ? marked
          : extractShellHeadScripts(renderTemplate(marked, { isLocale: { [locale]: true } }, { file: fileHint })).html
      const tracked = new PostRanges()
      let removed = 0
      const clean = substitute(selected).replace(SLOT_MARK_RE, (mark: string, origin: string, at: number) => {
        const start = at - removed
        tracked.copies.push({ start, end: start + 1, plain: false, origin: Number(origin) })
        removed += mark.length
        return ''
      })
      if (clean === substituted) ranges = tracked
    }
    const shell = withoutGenerator(await composeAuthored(substituted, fileHint, ranges), ranges)
    if (locale) {
      rejectLocaleMeta(shell, fileHint, source, ranges)
      const root = documentTokens(htmlTokens(shell)).find(
        (token) => token.kind === 'open' && token.name.toLowerCase() === 'html',
      )
      if (!root || decodeEntities(readAttr(root.attrs, 'lang') ?? '') !== locale)
        throw buildErrorAt(`Expected HTML lang="${locale}"`, raw, raw.search(/<html\b/i), {
          file: fileHint,
          hint: 'Use <html lang="{{locale}}"> in the shell so every route receives its own language.',
        })
    }
    return shell
  }

  return {
    resetSiteConfig,
    prepareRoute,
    prepareRouteSource,
    prepareShellSource,
  }
}
