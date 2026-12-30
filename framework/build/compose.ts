import { AsyncLocalStorage } from 'async_hooks'
import { buildErrorAt, BuildError, lineOf, type BuildErrorFrame } from './errors'
import { resolveImageAttrs, type ImageMeta } from './images'
import { rejectStyleInRoute } from './extract-css'
import { HEAD_WRAPPER_RE } from './extract-js'
import { absoluteUrl, buildSchemaGraph } from './seo'
import { loadSiteConfig as readSiteConfig } from './site-config'
import { buildYear } from './source-files'
import { publicPath, publicMarkdownPathFromSlug, routeJsonPathFromSlug, slugFromPath } from '../runtime/lib/paths.js'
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
import { dropLines, lineMark, LINE_MARK_END_RE, readLine, signLines, SLOT_MARK_RE, slotMark } from './marks'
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
const UNSET_ATTR_RE = new RegExp(`\\s[\\w:-]+="${UNSET}"`, 'g')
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

/** Match the runtime's syncNavCurrent on the final document, leaving template contents alone. */
export function staticNavigation(html: string, page: URL) {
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
    .on('nav a[href]', {
      element(el) {
        if (inTemplate) return
        const url = URL.parse(decodeEntities(el.getAttribute('href') ?? ''), page)
        if (url?.origin !== page.origin) return
        if (publicPath(url.pathname) === publicPath(page.pathname)) el.setAttribute('aria-current', 'page')
        else el.removeAttribute('aria-current')
      },
    })
    .transform(html)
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

/** STTC supplies the generator for every page, including pages without a route head. */
function withoutGenerator(html: string) {
  let out = ''
  let cursor = 0
  for (const { kind, name, attrs, index, end } of documentTokens(htmlTokens(html))) {
    if (kind === 'close' && name.toLowerCase() === 'head') break
    if (kind !== 'open') continue
    if (name.toLowerCase() !== 'meta' || decodeEntities(readAttr(attrs, 'name') ?? '').toLowerCase() !== 'generator')
      continue
    out += html.slice(cursor, index)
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

// A reserved source line travels with ordinary blocks through unfiltered slots only.
export const POST_BLOCK = lineMark(Number.MAX_SAFE_INTEGER)
// A discarded slot requires HTML conversion, distinct from a template printing the post as text.
const POST_OMISSION = lineMark(Number.MAX_SAFE_INTEGER - 1)
const POST_GAP = lineMark(Number.MAX_SAFE_INTEGER - 2)
export type PostBlock = { start: number; end: number; html: string }

/** Each copy of {{body}} that survived template and slot expansion, in the unmarked page body. */
export type PostBody = {
  original: (PostBlock & { ordinary: boolean })[]
  html: string
  boundary: string
  blocks: PostBlock[]
  copies: {
    start: number
    end: number
    convert: boolean
    plain: boolean
    omissions?: number[]
    originals?: Map<number, PostBlock>
  }[]
}

/** Match only at recorded boundaries. A missing or duplicated mark makes this copy ambiguous. */
function originalBlocks(part: string, start: number, blocks: PostBlock[], marker: string) {
  if (!blocks.length || !part.includes(marker)) return
  const pieces = part.split(marker)
  if (pieces.length !== blocks.length + 1) return
  const originals = new Map<number, PostBlock>()
  let at = start + dropLines(pieces[0]).length
  for (const [i, block] of blocks.entries()) {
    const piece = dropLines(pieces[i + 1])
    if (piece.startsWith(block.html)) originals.set(at, block)
    at += piece.length
  }
  return originals
}

/** Keep the original boundaries for interpolation. Validation and metadata use the parsed, unmarked attributes. */
function postCall(call: ComponentMatch, post?: PostBody) {
  if (!post) return call
  const opening = call.full.slice(call.name.length + 1, call.childrenIndex - call.index)
  return opening.includes(post.boundary) || opening.includes(POST_GAP) ? { ...call, attrs: parseAttrs(opening) } : call
}

/** Odd parts are post copies when every boundary has a partner. Attributes use decoded offsets,
 * while Markdown needs the original HTML. A reference shared with the template belongs to neither. */
function postContent(parts: string[], attribute: boolean, blocks?: PostBlock[], marker = '') {
  const copies: PostBody['copies'] = []
  const paired = parts.length % 2 === 1
  let html = ''
  for (const [i, part] of parts.entries()) {
    const start = html.length
    const omissions: number[] = []
    const discarded = part.includes(POST_OMISSION)
    if (discarded || part.includes(POST_GAP)) {
      for (const [j, piece] of part.replaceAll(POST_OMISSION, POST_GAP).split(POST_GAP).entries()) {
        if (j) omissions.push(html.length)
        html += dropLines(piece)
      }
    } else html += dropLines(part)
    if (paired && i % 2 === 1 && html.length > start) {
      const originals = blocks && originalBlocks(part, start, blocks, marker)
      const plain = part.includes(lineMark(0))
      copies.push({ start, end: html.length, convert: plain || discarded, plain, omissions, originals })
    }
  }
  if (!html.includes('&') || (!attribute && !copies.length)) return { html, copies }

  // Walk the ordered boundaries and references together. Move a cut inside a reference
  // inward to exclude just that character, even if it straddles several copies.
  let index = 0
  let edge: 'start' | 'end' = 'start'
  let removed = 0
  const moveBefore = (end: number, start = end, replacementEnd = end) => {
    while (copies[index]?.[edge] < end) {
      const copy = copies[index]
      if (copy[edge] > start) {
        copy[edge] = edge === 'start' ? replacementEnd : start
        copy.convert = true
      }
      copy[edge] -= removed
      if (edge === 'end') index++
      edge = edge === 'start' ? 'end' : 'start'
    }
  }
  const decoded = decodeEntities(html, (start, end, value) => {
    moveBefore(end, start, attribute ? start + value.length : end)
    if (attribute) removed += end - start - value.length
  })
  moveBefore(Infinity)
  return { html: attribute ? decoded : html, copies: copies.filter((copy) => copy.start < copy.end) }
}

function postAttribute(raw: string, boundary: string) {
  const { html, copies } = postContent(raw.split(boundary), true)
  const parts: string[] = []
  let cursor = 0
  for (const { start, end } of copies) {
    parts.push(html.slice(cursor, start), html.slice(start, end))
    cursor = end
  }
  parts.push(html.slice(cursor))
  return parts
}

/** A filtered slot or an escaped attribute prints plain text. Reattach only its own body boundaries. */
function postBinding(raw: string, boundary: string, convert: string, slot: boolean): TemplateBinding {
  const parts = slot ? raw.split(boundary).map(dropLines) : postAttribute(raw, boundary)
  return {
    insert(text, print, filter) {
      // An unfiltered slot already carries the marks in its inserted HTML.
      if (slot && !filter) return text
      if (parts.length === 3 && !parts[0] && !parts[2]) return boundary + convert + text + boundary
      let out = ''
      let from = 0
      for (const [i, part] of parts.entries()) {
        // Measure after escaping and casing, but take the characters from the whole interpolation.
        // Greek Σ can become σ or ς depending on letters across a boundary.
        const width = print(part).length
        if (filter === 'slug' && width && text[from] === '-') {
          out += '-'
          from++
        }
        const printed = text.slice(from, from + width)
        out += i % 2 ? boundary + convert + printed + boundary : printed
        from += width
      }
      return from === text.length ? out : text
    },
  }
}

export function renderPostTemplate(
  template: string,
  context: TemplateContext,
  options: Parameters<typeof renderTemplate>[2],
  post: PostBody | undefined,
  slot: string,
  call?: ComponentMatch,
  named?: ReadonlyMap<string, string>,
) {
  if (!post) return renderTemplate(template, context, options)
  const { boundary } = post
  const bindings = new Map<string, TemplateBinding>()
  if (slot.includes(boundary) && template.includes('|')) {
    // An unsigned line zero requests conversion. Before route lines are signed, reserve a slot for it.
    bindings.set(call ? 'slot' : 'body', postBinding(slot, boundary, call ? lineMark(0) : slotMark(0), true))
  }
  if (call) {
    const conditional = template.includes('{#if') || template.includes('{#each')
    for (const [key, value] of Object.entries(context)) {
      if (!(value instanceof SafeHtml) || (key !== 'slot' && !key.startsWith('slot:'))) continue
      const raw = key === 'slot' ? slot : named?.get(key.slice(5))
      if (raw?.includes(POST_GAP)) bindings.set(key, { ...bindings.get(key), omitted: true })
      else if (conditional && value.value.trim() && !bindings.has(key)) bindings.set(key, {})
    }
    for (const [key, raw] of Object.entries(call.attrs)) {
      if (!raw || key === 'slot' || (call.name === 'Image' && key === 'imgMain')) continue
      if (raw.includes(boundary)) bindings.set(key, postBinding(raw, boundary, lineMark(0), false))
      else if (conditional) bindings.set(key, {})
      if (raw.includes(POST_GAP)) bindings.set(key, { ...bindings.get(key), omitted: true })
    }
    // Inside a post, either placeholder prints the alt. When the alt contains the post,
    // filters on imgMain instead apply to the entire generated tag.
    const alt = bindings.get('alt')
    if (call.name === 'Image' && alt && context.imgMain instanceof SafeHtml) {
      const { inserted } = context.imgMain
      if (!alt.insert) bindings.set('imgMain', alt)
      else if (template.includes('|') && inserted.includes(boundary))
        bindings.set('imgMain', postBinding(inserted, boundary, lineMark(0), true))
    }
  }
  if (!bindings.size) return renderTemplate(template, context, options)
  const rendered = renderTemplate(template, context, { ...options, bindings })
  if (!call) return rendered
  // A skipped input can be printed elsewhere. Only a wholly discarded input
  // forces conversion, but its position matters in every empty code wrapper.
  const positions = new Set<number>()
  let convert = false
  for (const field of bindings.values()) {
    if (!field.skipped) continue
    for (const at of field.skipped) positions.add(at)
    if (!field.printed) convert = true
  }
  if (!positions.size) return rendered
  // Forward gaps in quoted component values, never in tag syntax or native attributes.
  const tokens = htmlTokens(rendered)
  let next = tokens.next()
  let cursor = 0
  let out = ''
  for (const at of [...positions].sort((a, b) => a - b)) {
    while (!next.done && next.value.end <= at) next = tokens.next()
    if (!next.done && next.value.index < at) {
      if (!isComponentOpen(next.value)) continue
      const offset = at - next.value.index - next.value.name.length - 1
      const value = next.value.attrs.matchAll(COMPONENT_VALUE_RE).find((match) => {
        const end = match.index + match[0].length - 1
        return offset >= end - match[2].length && offset <= end
      })
      if (!value) continue
    }
    out += rendered.slice(cursor, at) + POST_GAP
    cursor = at
  }
  return out + rendered.slice(cursor) + (convert ? POST_OMISSION : '')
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

export type Composer = ReturnType<typeof createComposer>

export function createComposer(
  templates: Map<string, string>,
  schemas: Map<string, ComponentSchema>,
  getImageMeta: () => Record<string, ImageMeta>,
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

  /** Keep each post paired when cleanup drops a class or declaration containing one end.
   * Close before a template separator and reopen only when post text survives after it. */
  function attributeParts() {
    const boundary = currentRoute.getStore()?.post?.boundary
    let inside = false
    let resume = ''
    let out = ''
    let separator = ''
    return {
      add(part: string, next: string) {
        const cuts = boundary && part.includes(boundary) ? part.split(boundary).length - 1 : 0
        const after = cuts % 2 ? !inside : inside
        if (!part || UNSET_RE.test(part) || (cuts && !dropLines(part).trim())) {
          if (boundary && cuts) {
            if (inside && !resume) out += boundary
            resume = after ? boundary : ''
          }
        } else {
          out += separator + resume + part
          separator = next
          resume = ''
        }
        inside = after
      },
      value: () => out,
    }
  }

  function cleanClassAttr(value: string) {
    const parts = attributeParts()
    for (const token of value.match(CLASS_TOKEN_RE) ?? []) parts.add(token, ' ')
    return parts.value()
  }

  /** Drops declarations with an unresolved placeholder. A `;` in a string, brackets, or an entity does not end one. */
  function cleanStyleAttr(value: string) {
    // Decoded at the same length, so a position in `css` is a position in `value`.
    const css = value.replace(/&#?\w+;/g, (entity) => {
      const text = decodeEntities(entity)
      // `&bogus;` and `&ampx;` keep a `;` of their own.
      return text.length > 2 ? entity : text.padEnd(entity.length, '\0')
    })
    const parts = attributeParts()
    let start = 0
    let depth = 0
    for (const { 0: token, index } of css.matchAll(STYLE_TOKEN_RE)) {
      if (/^[([{]$/.test(token)) depth++
      else if (/^[)\]}]$/.test(token)) depth = Math.max(0, depth - 1)
      else if (token.startsWith(';') && depth === 0) {
        const end = index + token.length
        parts.add(value.slice(start, index).trim(), value.slice(index, end) + ' ')
        start = end
      }
    }
    parts.add(value.slice(start).trim(), '; ')
    return parts.value()
  }

  /**
   * Cleans one tag of a rendered template: attributes, classes, and styles with no value go. The plain spelling is
   * found anywhere in a comment and in a tag with a component in an attribute, whose quotes do not pair up. In any
   * other tag that would take text inside a value for an attribute.
   */
  function pruneOptionalPlaceholders(tag: string, nested: boolean) {
    // The text of a data script is not markup of this template.
    if (!nested && /^<script[\s/>]/i.test(tag)) {
      return tag.replace(TAG_START_RE, (attrs) => attrs.replace(TAG_ATTR_RE, pruneAttr))
    }
    const start = nested ? '' : (tag.match(TAG_START_RE)?.[0] ?? '')
    const rest = tag
      .slice(start.length)
      .replace(/\sclass="([^"]*)"/g, (_, value: string) => {
        const cleaned = cleanClassAttr(value)
        return cleaned ? ` class="${cleaned}"` : ''
      })
      .replace(/\sstyle="([^"]*)"/g, (_, value: string) => {
        const cleaned = cleanStyleAttr(value)
        return cleaned ? ` style="${cleaned}"` : ''
      })
      .replace(UNSET_ATTR_RE, '')
    return (start + rest).replace(TAG_START_RE, (attrs) => attrs.replace(TAG_ATTR_RE, pruneAttr))
  }

  /** The same for one attribute in any spelling, such as `style = '...'`. */
  function pruneAttr(attr: string, lead: string, name: string, equals: string, value = '') {
    // The plain spelling keeps the space before it, and its class or style is always tidied.
    const plain = equals === '=' && value.startsWith('"') && /\s$/.test(lead)
    const space = plain ? lead.slice(0, -1) : ''
    if (!UNSET_RE.test(value) && !(plain && /^(?:class|style)$/.test(name))) return attr
    if (UNSET_VALUE_RE.test(value)) return space
    const clean = { class: cleanClassAttr, style: cleanStyleAttr }[name.toLowerCase()]
    if (!clean) return attr
    const quote = value.match(/^["']/)?.[0]
    const cleaned = clean(quote ? value.slice(1, -1) : value)
    // Cleaning can put a space between declarations, which would end an unquoted value.
    const mark = quote ?? '"'
    return cleaned ? `${space} ${name}${equals}${mark}${cleaned}${mark}` : space
  }

  /**
   * A content template may leave an optional field unset. Inside a component's children that drops the
   * attribute, as it does in a component template.
   */
  function pruneUnsetFields(html: string, file: string) {
    if (!UNRESOLVED_PLACEHOLDER_RE.test(html)) return html
    let out = ''
    let cursor = 0
    for (const m of components(html, file, (index) => originAt(html, index, file))) {
      out += html.slice(cursor, m.childrenIndex)
      out += mapTokens(m.children, (tag, nested) =>
        UNRESOLVED_PLACEHOLDER_RE.test(tag) ? pruneOptionalPlaceholders(tag, nested) : tag,
      )
      cursor = m.childrenIndex + m.children.length
    }
    return out + html.slice(cursor)
  }

  /** Attribute values are HTML attribute text: entities decode here and every placeholder escapes on render. */
  function decodeAttrs(attrs: Record<string, string>) {
    return Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, decodeEntities(value)]))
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

  async function defaultSeoAttrs(slug: string): Promise<Record<string, string>> {
    const site = await loadSiteConfig()
    if (slug === 'index') {
      return { title: site.name, path: '/', description: site.description }
    }
    return {
      title: `${titleCase(slug)} — ${site.name}`,
      path: `/${slug}/`,
      description: site.description,
    }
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
      // Carry the post through the compiler's own escaping, keeping conditions and filters mark-free.
      const post = currentRoute.getStore()?.post
      const raw = call.attrs.alt
      let image = attrs
      if (post && raw?.includes(post.boundary)) {
        const { boundary } = post
        const alt = postAttribute(raw, boundary)
          .map((part, i) => (i % 2 ? boundary + lineMark(0) + part + boundary : part))
          .join('')
        image = { ...attrs, alt }
      }
      const resolved = resolveImageAttrs(getImageMeta(), image)
      return { ...resolved, alt: attrs.alt, imgMain: safeHtml(dropLines(resolved.imgMain), resolved.imgMain) }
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

  /** Trim across skipped branches without removing their positions from the slot. */
  function trimSlot(value: string) {
    if (!value.includes(POST_GAP)) return value.trim()
    const parts = value.split(POST_GAP)
    for (let i = 0; i < parts.length; i++) {
      parts[i] = parts[i].trimStart()
      if (parts[i]) break
    }
    for (let i = parts.length - 1; i >= 0; i--) {
      parts[i] = parts[i].trimEnd()
      if (parts[i]) break
    }
    return parts.join(POST_GAP)
  }

  /**
   * Splits children into the template's own named slots and the rest. A nested component keeps the
   * slots written inside it.
   */
  function readSlots(children: string, template: string) {
    const ownSlots = templateSlotNames(template)
    const named = new Map<string, string>()
    let replaced = false
    if (!ownSlots.size) return { rest: trimSlot(children), named, replaced }
    let rest = ''
    let pos = 0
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
      pos = close.end
    }
    return { rest: trimSlot(rest + children.slice(pos)), named, replaced }
  }

  /**
   * One pass: blocks and attrs render together, and interpolated values are never rescanned. A slot
   * stays a mark until the template's own tags are cleaned, so its text stays as written.
   */
  function renderTemplateOnce(call: ComponentMatch, template: string, attrs: TemplateContext, chain: string[]) {
    const { name, children } = call
    const file = componentFileHint(name)
    const { rest, named, replaced } = readSlots(children, template)
    const slots: string[] = []
    const slotValue = (text: string) => safeHtml(dropLines(text), slotMark(slots.push(text) - 1))
    const componentData = dataByComponent.get(name)
    const context: TemplateContext = { ...componentData, ...attrs, slot: slotValue(rest) }
    for (const slot of templateSlotNames(template)) context[`slot:${slot}`] = slotValue(named.get(slot) ?? '')
    const post = currentRoute.getStore()?.post
    const signed = signLines(template, sources.push({ file, chain }) - 1)
    let rendered = renderPostTemplate(
      signed,
      context,
      {
        site: schemas.get(name)?.attrs?.site ? undefined : siteConfig,
        allowEach: !!componentData,
        placeholders: true,
        preserveUnknownPlaceholders: true,
        file,
      },
      post,
      rest,
      call,
      named,
    )
    // An unused slot leaves no HTML for discovery to omit. Record the loss where it happened,
    // so an unrelated slot in the surrounding template cannot change the feed.
    if (children && post) {
      const text = mapTokens(rendered, () => '')
      if (
        replaced ||
        slots.some((slot, index) => slot.replaceAll(POST_GAP, '').trim() && !text.includes(slotMark(index)))
      )
        rendered += POST_OMISSION
    }
    const fill = (text: string) => text.replace(SLOT_MARK_RE, (_, index) => slots[Number(index)] ?? '')
    // A broken component name can split a slot mark during tokenization. Keep its original diagnostic.
    if (!CLEANUP_RE.test(rendered) && !/<[A-Z]/.test(rendered)) {
      // A slot can complete an attribute name or an unset placeholder.
      const filled = fill(rendered)
      if (!CLEANUP_RE.test(filled) && !filled.includes(POST_GAP)) return filled
    }
    const fillTag = (tag: string, nested: boolean) => {
      const filled = fill(tag)
      if (!filled.includes(POST_GAP)) return pruneOptionalPlaceholders(filled, nested)
      // A raw slot can complete an attribute name or an unset value. Clean exactly what the page sees.
      const clean = pruneOptionalPlaceholders(filled.replaceAll(POST_GAP, ''), nested)
      if (!/^<[A-Z]/.test(clean)) return clean
      // Only surviving component inputs can pass an omission on to another interpolation.
      const raw = parseAttrs(filled)
      return clean.replace(COMPONENT_VALUE_RE, (pair, name: string, value: string) =>
        Object.hasOwn(raw, name) && raw[name].includes(POST_GAP) ? name + '="' + value + POST_GAP + '"' : pair,
      )
    }
    return mapTokens(rendered, fillTag, fill)
  }

  function componentFileHint(name: string) {
    return `src/components/${name}.html`
  }

  async function expandOne(m: ComponentMatch, { chain: origin, ...at }: Origin): Promise<string> {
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
    const call = postCall(m, currentRoute.getStore()?.post)
    let attrs: TemplateContext
    try {
      validateAttrs(m.name, rawAttrs, at)
      attrs = await enrichComponentAttrs(call, rawAttrs)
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
      const fragment = renderTemplateOnce(call, template, attrs, chain)
      return augmentRoot(m.name, await compose(fragment, componentFileHint(m.name), chain), rawAttrs, at)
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
  function augmentRoot(name: string, html: string, rawAttrs: Record<string, string>, at: BuildErrorFrame) {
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

      let { attrs } = token
      if (extraClasses.length) {
        attrs = setAttr(attrs, 'class', [readAttr(attrs, 'class'), ...extraClasses].filter(Boolean).join(' '))
      }
      // A root that is another component keeps that component's name first.
      const mounted = (readAttr(attrs, 'data-snz-component') ?? '').split(/\s+/).filter(Boolean)
      if (hasComponentScript && !mounted.includes(name)) {
        attrs = setAttr(attrs, 'data-snz-component', [...mounted, name].join(' '))
      }
      if (track && readAttr(attrs, 'data-snz-track') === undefined) {
        attrs = setAttr(attrs, 'data-snz-track', escapeAttr(track))
      }
      const start = token.index + 1 + token.name.length
      return html.slice(0, start) + attrs + html.slice(start + token.attrs.length)
    }
    return html
  }

  async function composeAuthored(html: string, file: string) {
    const source = sources.push({ file, chain: [] }) - 1
    const route = currentRoute.getStore()
    const post = route?.post
    let signed = signLines(markLines(html), source)
    if (post) {
      post.boundary = signLines(lineMark(0), source)
      signed = signed.replaceAll(slotMark(0), lineMark(0))
    }
    let composed = await compose(pruneUnsetFields(signed, file), file, [])
    if (post) {
      const parts = composed.split(post.boundary)
      const body = postContent(parts, false, post.blocks, signLines(POST_BLOCK, source))
      post.html = body.html
      post.copies = body.copies
      composed = parts.join('').replaceAll(lineMark(0), '').replaceAll(POST_OMISSION, '').replaceAll(POST_GAP, '')
    }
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
    return post?.html ?? dropLines(composed)
  }

  /** Where the component at `index` was written: its mark says, or else it was made by this fragment. */
  function originAt(html: string, index: number, file: string, chain: string[] = []): Origin {
    const mark = readLine(html, index)
    const source = mark && sources[mark.source]
    return source ? { ...source, line: mark.line } : { file, chain, line: lineOf(html, index) }
  }

  async function compose(html: string, file: string, chain: string[]): Promise<string> {
    const at = (index: number) => originAt(html, index, file, chain)
    let out = ''
    let cursor = 0
    // expandOne resolves the components inside each fragment, so only the source is scanned here.
    for (const m of components(html, file, at)) {
      // Strip the call's mark so an expanded root link cannot inherit the call's line.
      out += html.slice(cursor, m.index).replace(LINE_MARK_END_RE, '') + (await expandOne(m, at(m.index)))
      cursor = m.index + m.full.length
    }
    return out + html.slice(cursor)
  }

  /**
   * Strips the leading head wrapper. The body keeps one newline per stripped line, so error lines in
   * the body still match the route source.
   */
  function stripHeadWrapper(raw: string, fileHint: string) {
    const html = raw.trimStart()
    const newlines = (text: string) => '\n'.repeat(text.split('\n').length - 1)
    const lead = raw.slice(0, raw.length - html.length)
    const match = html.match(HEAD_WRAPPER_RE)
    if (!match) return { seoAttrs: {} as Record<string, string>, extraHead: '', body: newlines(lead) + html.trimEnd() }
    // The head is metadata, never a body copy. Strip provenance before reading any of its attributes.
    const head = dropLines(match[1]).replace(SLOT_MARK_RE, '')
    const live = blankComments(head)
    const seoMatch = live.match(SEO_RE)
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
    const seoAttrs = seoMatch ? decodeAttrs(parseAttrs(seoMatch[1] ?? '')) : {}
    const seoAt = seoMatch?.index ?? 0
    const extraHead = (head.slice(0, seoAt) + head.slice(seoAt + (seoMatch?.[0].length ?? 0))).trim()
    const body = newlines(lead + match[0]) + html.slice(match[0].length).trimEnd()
    return { seoAttrs, extraHead: withoutGenerator(extraHead), body }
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
    const value = attrs[name]
    if (value === undefined || value === 'false') return false
    if (value === '1' || value === 'true') return true
    throw new BuildError(`<SEO /> attribute "${name}" must be bare, "true", or "false"`, {
      file: fileHint,
      hint: `Use ${name}, ${name}="true", or remove the attribute.`,
    })
  }

  async function mergeSeoAttrs(slug: string, overrides: Record<string, string>, fileHint: string) {
    const defaults = await defaultSeoAttrs(slug)
    if (overrides.path && overrides.path !== defaults.path) {
      throw new BuildError('<SEO /> path does not match its route', {
        file: fileHint,
        hint: `Remove path, or use path="${defaults.path}". Canonical URLs are derived from the route filename.`,
      })
    }
    return { ...defaults, ...overrides }
  }

  function twitterSiteMeta(handle: string) {
    const value = handle.trim()
    if (!value || /^https?:\/\//i.test(value)) return ''
    const site = value.startsWith('@') ? value : `@${value}`
    return `\n<meta name="twitter:site" content="${escapeAttr(site)}">`
  }

  async function expandSeoMarkup(attrs: Record<string, string>, unlisted = false) {
    const seo = await enrichSeoAttrs(attrs)
    const schemaJson = seo.schemaJson.replace(/</g, '\\u003c')
    const robots = unlisted ? '\n<meta name="robots" content="noindex,nofollow">' : ''
    const slug = slugFromPath(attrs.path ?? '/')
    const representations = unlisted
      ? ''
      : `
<link rel="alternate" type="text/markdown" href="${escapeAttr(publicMarkdownPathFromSlug(slug))}">
<link rel="describedby" type="application/json" href="${escapeAttr(routeJsonPathFromSlug(slug))}">
<link rel="describedby" href="/llms.txt">`
    return `<title>${escapeAttr(seo.title)}</title>
<meta name="description" content="${escapeAttr(seo.description)}">${robots}
<meta name="generator" content="STTC">
<link rel="canonical" href="${escapeAttr(seo.canonical)}">${representations}
<meta property="og:type" content="website">
<meta property="og:site_name" content="${escapeAttr(seo.siteName)}">
<meta property="og:title" content="${escapeAttr(seo.title)}">
<meta property="og:description" content="${escapeAttr(seo.description)}">
<meta property="og:url" content="${escapeAttr(seo.canonical)}">
<meta property="og:image" content="${escapeAttr(seo.image)}">
<meta property="og:locale" content="${escapeAttr(seo.locale)}">${twitterSiteMeta(seo.twitter)}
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
  ): Promise<{ html: string; unlisted: boolean; renderedBody?: string }> {
    const { slug, fileHint, headLinks = [], data = {} } = route
    const routedRaw = Object.keys(data).length
      ? renderTemplate(raw, data, {
          allowEach: true,
          placeholders: true,
          preserveUnknownPlaceholders: true,
          file: fileHint,
        })
      : raw
    rejectStyleInRoute(routedRaw, fileHint)

    const { seoAttrs, extraHead: seoHead, body } = stripHeadWrapper(routedRaw, fileHint)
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

    const seoMarkup = await expandSeoMarkup(
      await mergeSeoAttrs(slug, seoOverrides, fileHint),
      unlisted || slug === '404',
    )
    const composedBody = ensureHeadingIds(await composeAuthored(body, fileHint), fileHint).trimStart()
    const headExtras = [seoHead, ...headLinks].filter(Boolean)
    const extraHead = headExtras.length ? `\n${headExtras.join('\n')}` : ''
    return {
      html: `<head>\n${seoMarkup}${extraHead}\n</head>\n${composedBody}`,
      unlisted,
      renderedBody: extraHead ? undefined : composedBody,
    }
  }

  async function prepareRouteSource(raw: string, route: RouteComposeInput) {
    return (await prepareRoute(raw, route)).html
  }

  async function prepareShellSource(raw: string) {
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
      locale: site.locale ?? 'en',
      scroll,
    }
    let substituted = renderPlaceholders(raw, shellVars, {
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
    return withoutGenerator(await composeAuthored(substituted, fileHint))
  }

  return {
    resetSiteConfig,
    prepareRoute,
    prepareRouteSource,
    prepareShellSource,
  }
}
