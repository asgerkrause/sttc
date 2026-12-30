// Single source of truth for component-tag parsing at build time.
// Replaces build/attrs.ts and the various COMPONENT_TAG_RE / IMAGE_TAG_RE / SEO regexes
// that used to live scattered across compose.ts and scan-images.ts.

import { BuildError, lineOf, type BuildErrorFrame } from './errors'
import { decodeEntities } from './html'
import { dropLines, lineMark, readLine } from './marks'

const COMMENT = '<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))'
// A quote opens a value only after `=`; a quote that never closes leaves the tag unmatched.
const ATTRS = `[^>=]*(?:=(?:(?!\\s*["'])|\\s*"[^"]*"|\\s*'[^']*')[^>=]*)*`
// The last two parts match the start of a tag that ends nowhere, or only after a component inside it.
const HTML_TOKEN_RE = new RegExp(
  `${COMMENT}|<!\\[CDATA\\[|<(/?)([A-Za-z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>|<([A-Z][A-Za-z0-9]*)|<(/?)([a-z][^\\s/<>]*)(?=[\\s/])`,
  'g',
)
const COMPONENT_TAG = `<(/?)([A-Z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>|<([A-Z][A-Za-z0-9]*)`
const COMPONENT_TAG_RE = new RegExp(COMPONENT_TAG, 'g')
const COMPONENT_HERE_RE = new RegExp(COMPONENT_TAG, 'y')
// <Script> and <TextArea> are component names, not the HTML elements.
const INERT_OR_COMPONENT_RE = new RegExp(
  `${COMMENT}|<(?!Script[\\s/>]|Style[\\s/>])((?i:script|style))(?=[\\s/>])${ATTRS}>|(<)/?[A-Z]`,
  'g',
)
const RAW_NAME_RE = /^(?!Script$|Style$)(?i:script|style)$/
const TEXT_NAME_RE = /^(?![A-Z]\w*[a-z])(?i:textarea|iframe|xmp|noembed|noframes)$/
// Names that change how the text after them is read.
const STATEFUL_RE = /^(?:head|body|svg|title|script|style|textarea|iframe|xmp|noembed|noframes)$/
const COMPONENT_NAME_RE = /^[A-Z]/
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/g
// Its own copy, because a loop that stops early leaves a position behind.
const READ_ATTR_RE = new RegExp(ATTR_RE)

// A single quote, the rest of a tag, and more markup.
const VALUE_END_RE = /'(?:\s+[\w-]+(?:=[^\s>"']*)?)*\s*\/?>[^<]*</
const ATTR_LIST_RE = /^(?:\s+[\w-]+(?:="[^"]*"|='[^']*')?)*\s+[\w-]+=/
const STRICT_ATTRS_RE = /^(?:\s+[\w-]+(?:="[^"]*")?)*\s*$/
const ATTR_PAIR_RE = /([\w-]+)(?:="([^"]*)")?/g

/** The path of a root-relative link. Relative and absolute URLs are not checked, and neither is an unquoted href. */
export function rootLinks(link: HtmlToken) {
  if (/\shref\s*=\s*[^\s"]/i.test(link.attrs.replace(/"[^"]*"|'[^']*'/g, '""'))) return []
  const href = decodeEntities(readAttr(link.attrs, 'href') ?? '').trim()
  return /^\/(?!\/)/.test(href) ? [href.replace(/[?#][\s\S]*$/, '')] : []
}

/** Mark literal links before stripping blocks, and component calls before expanding templates. */
export function markLines(source: string, kind: 'components' | 'links' | 'both' = 'components') {
  const links = kind !== 'components' && /<(?:a|area)\s/i.test(source)
  const components = kind !== 'links' && /<[A-Z]/.test(source)
  if (!links && !components) return source
  let line = 1
  let cursor = 0
  let out = ''
  for (const token of htmlTokens(source, 0, COMPONENT_NAME_RE)) {
    if (!components || !isComponentOpen(token)) {
      if (!links || token.kind !== 'open' || !/^(?:a|area)$/i.test(token.name)) continue
      const href = readAttr(token.attrs, 'href')
      if (!href?.startsWith('/') || href.startsWith('//') || href.includes('{')) continue
    }
    const before = source.slice(cursor, token.index)
    line += before.split('\n').length - 1
    out += `${before}${lineMark(line)}`
    cursor = token.index
  }
  return out + source.slice(cursor)
}

/**
 * `raw` is a whole <script> or <style> element and `body` its text. `broken` is a component tag
 * whose attribute quotes never close.
 */
export type HtmlToken = {
  kind: 'comment' | 'raw' | 'open' | 'close' | 'broken'
  name: string
  /** Attribute source, with any trailing `/`. */
  attrs: string
  /** Ends in a `/` that is not part of an unquoted attribute value. */
  selfClosing: boolean
  body: string
  index: number
  end: number
}

/**
 * The tags of an HTML source in order. Markup inside comments, scripts, and styles is never reported as a
 * tag. Inside attribute values, CDATA, <textarea>, the page <title>, and other text-only elements only component
 * tags are, so `srcdoc="<Card />"` expands. With `inText`, plain tags in text-only elements and CDATA are too.
 * With `wanted`, a tag without attributes may be left out when its name does not match.
 */
export function* htmlTokens(html: string, from = 0, wanted?: RegExp, inText = false): Generator<HtmlToken> {
  const scan: Scan = { html, pos: from, wanted, inText, unclosed: new Set(), inHead: false, svgDepth: 0, endless: 0 }
  while (true) {
    const index = html.indexOf('<', scan.pos)
    if (index < 0) return
    const kind = html.charCodeAt(index + 1) === 47 ? 'close' : 'open'
    const nameAt = index + (kind === 'close' ? 2 : 1)
    const plain = plainTagName(html, nameAt)
    if (plain && !STATEFUL_RE.test(plain)) {
      scan.pos = nameAt + plain.length + 1
      if (!wanted || wanted.test(plain))
        yield { kind, name: plain, attrs: '', selfClosing: false, body: '', index, end: scan.pos }
      continue
    }
    HTML_TOKEN_RE.lastIndex = index
    const m = HTML_TOKEN_RE.exec(html)
    if (!m) return
    scan.pos = m.index + m[0].length
    const token = tagToken(m)
    const { name, attrs } = token
    // An HTML tag may have components in its attributes.
    const nested = !!m[6] || (attrs.includes('<') && !COMPONENT_NAME_RE.test(name))
    if (name && !nested && !STATEFUL_RE.test(name.toLowerCase())) yield token
    else yield* otherTokens(scan, m, token)
  }
}

/** Where `htmlTokens` stands in its source, and what it has seen that changes how it reads on. */
type Scan = {
  html: string
  pos: number
  wanted?: RegExp
  inText: boolean
  unclosed: Set<string>
  inHead: boolean
  svgDepth: number
  endless: number
}

/**
 * The tokens of a match that is no ordinary tag. On its own because these are rare: inside the loop above, the
 * JavaScript engine spends more time optimizing this code than a build spends running it.
 */
function* otherTokens(scan: Scan, m: RegExpExecArray, first: HtmlToken): Generator<HtmlToken> {
  const { html, unclosed } = scan
  const textTokens = (to: number) =>
    scan.inText
      ? htmlTokens(html.slice(0, to), scan.pos, scan.wanted, scan.inText)
      : componentTags(html.slice(0, to), scan.pos, to)
  if (m[0] === '<![CDATA[') {
    const end = html.indexOf(']]>', scan.pos)
    if (end < 0) return
    yield* textTokens(end)
    scan.pos = end
    return
  }
  let token = first
  if (token.kind === 'comment' || token.kind === 'broken') {
    yield token
    return
  }
  const name = token.name.toLowerCase()
  const inner: HtmlToken[] = []
  if (m[6] || (!/^[A-Z]/.test(token.name) && /<\/?[A-Z]/.test(token.attrs))) {
    const nameEnd = html.indexOf(token.name, m.index) + token.name.length
    // Each tag that never ends is read to the end of the source, so stop trying after a few.
    const tag = scan.endless < 20 ? readTag(html, nameEnd, unclosed, inner) : null
    if (!tag) {
      scan.endless++
      if (!m[6]) yield token
      scan.pos = nameEnd
      return
    }
    token = { ...token, ...tag }
    scan.pos = token.end
  }
  if (token.name === 'head' || token.name === 'body') scan.inHead = token.name === 'head' && token.kind === 'open'
  if (token.name === 'svg' && !token.selfClosing) {
    scan.svgDepth = Math.max(0, scan.svgDepth + (token.kind === 'open' ? 1 : -1))
  }
  const raw = RAW_NAME_RE.test(token.name)
  // Only the page's own <title> is text. An SVG's holds markup, and outside <head> there is no other.
  const textOnly = TEXT_NAME_RE.test(token.name) || (scan.inHead && !scan.svgDepth && token.name === 'title')
  const close =
    token.kind === 'open' && !token.selfClosing && (raw || textOnly)
      ? closeTag(html, name, scan.pos, unclosed, scan.svgDepth > 0)
      : null
  if (raw && close) {
    scan.pos = close.index + close[0].length
    yield { ...token, kind: 'raw', body: html.slice(token.end, close.index), end: scan.pos }
  } else yield token
  yield* inner
  if (textOnly && close) {
    yield* textTokens(close.index)
    scan.pos = close.index
  }
}

const INERT_TAG_RE = /^(?:template|textarea|title|noscript|iframe|xmp|noembed|noframes)$/

/** The document's own elements, excluding comments, templates and text-only examples. */
export function* documentTokens(tokens: Iterable<HtmlToken>) {
  let inert = ''
  let depth = 0
  for (const token of tokens) {
    if (token.kind === 'comment') continue
    const name = token.name.toLowerCase()
    const opens = token.kind === 'open' && !token.selfClosing
    if (inert) {
      // Only templates nest; the others hold plain text.
      if (name === inert && token.kind === 'close') depth--
      else if (name === 'template' && inert === name && opens) depth++
      if (depth === 0) inert = ''
      continue
    }
    if (opens && INERT_TAG_RE.test(name)) {
      inert = name
      depth = 1
      continue
    }
    yield token
  }
}

/** The <script> and <style> elements of an HTML source, `raw` tokens all. Most sources have none. */
export function* rawElements(html: string, inText = false) {
  if (!/<(?:script|style)/i.test(html)) return
  for (const token of htmlTokens(html, 0, RAW_NAME_RE, inText)) if (token.kind === 'raw') yield token
}

/**
 * Reads an HTML tag from the end of its name to its own `>`, past any quotes, `>`, and close tags of the components
 * in its attributes, which go to `inner`. Returns null when the tag never ends.
 */
function readTag(html: string, from: number, unclosed: Set<string>, inner: HtmlToken[]) {
  const step = /=\s*(["'])|["'>]|<\/?[A-Z]/g
  let quote = ''
  // Where the open value ends unless a component holds that character.
  let limit = -1
  // The attributes with each component as one word: in `href=/<Locale />/` the last slash is in the value.
  let words = ''
  let pos = from
  step.lastIndex = from
  for (let m = step.exec(html); m; m = step.exec(html)) {
    const char = m[1] ?? m[0]
    if (char === '>' && !quote) {
      const selfClosing = endsInSlash(words + html.slice(pos, m.index))
      return { attrs: html.slice(from, m.index), selfClosing, end: m.index + 1 }
    }
    if (quote ? char === quote : m[1]) {
      quote = quote ? '' : char
      limit = -1
    }
    if (!char.startsWith('<')) continue
    if (limit < m.index) limit = html.indexOf(quote || '>', m.index)
    if (limit < 0) limit = html.length
    let token = componentHere(html, m.index)
    // A single-quoted value may hold `title="It's"`, but a missing quote must not swallow the end of the tag.
    if (token && quote === "'" && token.end > limit) {
      const missing = html.indexOf(quote, token.end) < 0 || VALUE_END_RE.test(html.slice(limit, token.end))
      if (missing) token = componentHere(html.slice(0, limit), m.index)
    }
    if (!token || !isComponent(html, token, limit)) continue
    const pair = token.kind === 'open' && !token.selfClosing ? throughClose(html, token, unclosed) : []
    inner.push(token, ...pair)
    words += `${html.slice(pos, m.index)}x`
    pos = pair.at(-1)?.end ?? token.end
    step.lastIndex = pos
  }
  return null
}

function componentHere(html: string, index: number) {
  COMPONENT_HERE_RE.lastIndex = index
  const m = COMPONENT_HERE_RE.exec(html)
  return m && tagToken(m)
}

/** The name at `from` when it is lowercase and `>` follows it, else `''`. Most tags are this plain, and need no expression. */
function plainTagName(html: string, from: number) {
  let to = from
  for (let c = html.charCodeAt(to); (c >= 97 && c <= 122) || (to > from && c >= 48 && c <= 57); c = html.charCodeAt(to))
    to++
  return html.charCodeAt(to) === 62 ? html.slice(from, to) : ''
}

/** The component tags after `open` up to its own close tag; none when it is never closed. */
function throughClose(html: string, open: HtmlToken, unclosed: Set<string>) {
  const tags: HtmlToken[] = []
  if (unclosed.has(open.name)) return tags
  let depth = 1
  INERT_OR_COMPONENT_RE.lastIndex = open.end
  for (let m = INERT_OR_COMPONENT_RE.exec(html); m; m = INERT_OR_COMPONENT_RE.exec(html)) {
    let pos = m.index + m[0].length
    if (m[1]) pos = closeTag(html, m[1].toLowerCase(), pos, unclosed)?.index ?? pos
    const tag = m[2] ? componentHere(html, m.index) : null
    if (tag && isComponent(html, tag, html.length)) {
      tags.push(tag)
      if (tag.name === open.name && !tag.selfClosing) depth += tag.kind === 'close' ? -1 : 1
      if (depth === 0) return tags
      pos = tag.end
    }
    INERT_OR_COMPONENT_RE.lastIndex = pos
  }
  unclosed.add(open.name)
  return []
}

/** The source with its comments blanked out. Every other character keeps its index and line. */
export function blankComments(html: string, tokens?: Iterable<HtmlToken>) {
  if (!html.includes('<!--')) return html
  let out = ''
  let cursor = 0
  for (const { kind, index, end } of tokens ?? htmlTokens(html)) {
    if (kind !== 'comment') continue
    out += html.slice(cursor, index) + html.slice(index, end).replace(/[^\n]/g, ' ')
    cursor = end
  }
  return out + html.slice(cursor)
}

/** Component tags that start between `from` and `to`; they may end after `to`. */
function* componentTags(html: string, from: number, to: number) {
  let pos = from
  while (true) {
    COMPONENT_TAG_RE.lastIndex = pos
    const m = COMPONENT_TAG_RE.exec(html)
    if (!m || m.index >= to) return
    const token = tagToken(m)
    if (isComponent(html, token, to)) {
      yield token
      pos = token.end
    } else pos = m.index + 1
  }
}

/** Text like `Map<K, V` is not a component; a tag with an attribute list before `to` is, also when malformed. */
function isComponent(html: string, { kind, name, attrs, selfClosing, index }: HtmlToken, to: number) {
  if (!/^\w+$/.test(name)) return false
  if (kind !== 'broken' && STRICT_ATTRS_RE.test(selfClosing ? attrs.slice(0, -1) : attrs)) return true
  return ATTR_LIST_RE.test(html.slice(index + 1 + name.length, to))
}

function tagToken(m: RegExpExecArray): HtmlToken {
  const attrs = m[3] ?? ''
  const name = m[2] ?? m[6]
  const kind = name === undefined ? (m[4] === undefined ? 'comment' : 'broken') : m[1] || m[5] ? 'close' : 'open'
  return {
    kind,
    name: name ?? m[4] ?? '',
    attrs,
    selfClosing: endsInSlash(attrs),
    body: '',
    index: m.index,
    end: m.index + m[0].length,
  }
}

/** Whether the attributes end in a `/` that is not part of an unquoted value. */
function endsInSlash(attrs: string) {
  if (!attrs.endsWith('/')) return false
  const last = [...attrs.matchAll(ATTR_RE)].at(-1)
  return last?.[4] === undefined || last.index + last[0].length < attrs.length
}

/**
 * The close tag of a text element, as a browser finds it. `unclosed` remembers names with no close tag left, so many
 * unclosed tags do not each scan to the end.
 */
function closeTag(html: string, name: string, from: number, unclosed: Set<string>, inSvg = false) {
  if (unclosed.has(name)) return null
  if (inSvg || name === 'script') {
    const close = inSvg ? svgClose(html, name, from) : scriptClose(html, from, unclosed)
    if (close) return close
  }
  const re = new RegExp(`</${name}(?=[\\s/>])[^>]*>`, 'gi')
  re.lastIndex = from
  const close = re.exec(html)
  if (!close) unclosed.add(name)
  return close
}

/** In an SVG, a close tag inside CDATA or a comment does not count. */
function svgClose(html: string, name: string, from: number) {
  const re = new RegExp(`${COMMENT}|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|</${name}(?=[\\s/>])[^>]*>`, 'gi')
  re.lastIndex = from
  for (let m = re.exec(html); m; m = re.exec(html)) if (m[0].startsWith('</')) return m
  return null
}

/** In a script, a `<script>` after `<!--` takes the next close tag with it, until `-->`. */
function scriptClose(html: string, from: number, unclosed: Set<string>) {
  if (unclosed.has('<!--')) return null
  const re = /<!--|-->|<script(?=[\s/>])|<\/script(?=[\s/>])[^>]*>/gi
  let comment = false
  let nested = false
  re.lastIndex = from
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m[0] === '-->') comment = nested = false
    else if (m[0] === '<!--') {
      comment = true
      // `<!-->` is already closed.
      re.lastIndex = m.index + 2
    } else if (!m[0].startsWith('</')) nested = comment
    else if (nested) nested = false
    else return m
  }
  unclosed.add('<!--')
  return null
}

/** The lowercase name and source text of every attribute, entities not decoded. A bare attribute is `''`. */
export function* readAttrs(attrs: string): Generator<[name: string, value: string]> {
  for (const m of attrs.matchAll(ATTR_RE)) yield [(m[1] ?? '').toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '']
}

/** Source text of one attribute, entities not decoded. A bare attribute is `''`; a missing one is undefined. */
export function readAttr(attrs: string, name: string) {
  READ_ATTR_RE.lastIndex = 0
  for (let m = READ_ATTR_RE.exec(attrs); m; m = READ_ATTR_RE.exec(attrs)) {
    if (m[1]?.toLowerCase() === name) return m[2] ?? m[3] ?? m[4] ?? ''
  }
  return undefined
}

/** URL parsing drops ASCII tabs and newlines anywhere, and only C0 controls and spaces at the ends. */
export function scriptSource(attrs: string) {
  const src = decodeEntities(readAttr(attrs, 'src') ?? '').replace(/[\t\n\r]/g, '')
  let start = 0
  let end = src.length
  while (src.charCodeAt(start) <= 32) start++
  while (src.charCodeAt(end - 1) <= 32) end--
  return src.slice(start, end)
}

/** Writes one attribute into an attribute source, in place of an existing one or after the last. */
export function setAttr(
  attrs: string,
  name: string,
  value: string,
  edit?: (start: number, end: number, size: number) => void,
) {
  const found = [...attrs.matchAll(ATTR_RE)]
  const last = found.at(-1)
  const end = last ? last.index + last[0].length : 0
  const tail = attrs.slice(end).trim()
  const attr = `${name}="${value.replaceAll('"', '&quot;')}"`
  const old = found.find((m) => m[1]?.toLowerCase() === name)
  if (end + tail.length !== attrs.length) edit?.(end, attrs.length, tail.length)
  if (old) edit?.(old.index, old.index + old[0].length, attr.length)
  else edit?.(end, end, attr.length + 1)
  if (!old) return `${attrs.slice(0, end)} ${attr}${tail}`
  return `${attrs.slice(0, old.index)}${attr}${attrs.slice(old.index + old[0].length, end)}${tail}`
}

export function isComponentOpen(token: HtmlToken) {
  return (token.kind === 'open' || token.kind === 'broken') && /^[A-Z]/.test(token.name)
}

export type ComponentMatch = {
  full: string
  name: string
  attrs: Record<string, string>
  selfClosing: boolean
  /** Index into the source string. */
  index: number
  /** Children string if this is a paired open/close tag (e.g. `<Card>...</Card>`). Empty if self-closing. */
  children: string
  /** Index of `children` in the source string. */
  childrenIndex: number
}

export function parseAttrs(attrPart: string) {
  const out: Record<string, string> = {}
  for (const m of attrPart.matchAll(ATTR_PAIR_RE)) {
    out[m[1]] = m[2] ?? '1' // boolean attrs collapse to '1'
  }
  return out
}

// Keep repair evidence private to the original failure, outside BuildError and its JSON.
const malformedCalls = new WeakMap<BuildError, string>()

export function matchesMalformedCall(error: BuildError, opening: string) {
  return malformedCalls.get(error) === opening
}

export function validComponentAttrs(attrs: string) {
  return STRICT_ATTRS_RE.test(attrs)
}

/**
 * The component invocations of `html` in order, both self-closing (`<Card />`) and paired
 * (`<Card>children</Card>`). A component inside another's children is part of those children.
 */
export function* components(
  html: string,
  fileHint?: string,
  at: (index: number) => BuildErrorFrame = (index) => ({ file: fileHint, line: lineOf(html, index) }),
): Generator<ComponentMatch, undefined> {
  if (!/<[A-Z]/.test(html)) return
  // One stream for the whole source, so text after a component inside a <textarea> is still text.
  const tokens = htmlTokens(html, 0, COMPONENT_NAME_RE)
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    const token = next.value
    if (!isComponentOpen(token)) continue
    const { name, index, end, selfClosing } = token
    const attrPart = dropLines(selfClosing ? token.attrs.slice(0, -1) : token.attrs)
    // Matched loosely above, so a malformed attribute list is an error, not silently passed through.
    if (token.kind === 'broken' || !/^[A-Za-z0-9]+$/.test(name) || !validComponentAttrs(attrPart)) {
      const shown = token.kind === 'broken' ? html.slice(index) : html.slice(index, end)
      const error = new BuildError(`<${name} /> has malformed attributes: ${shown.split('\n')[0]}`, {
        ...at(index),
        hint: 'Write attributes as name="value" with double quotes, or as a bare flag.',
      })
      if (token.kind === 'open' && readLine(html, index)) malformedCalls.set(error, shown)
      throw error
    }
    const attrs = parseAttrs(attrPart)
    if (selfClosing) {
      yield { full: html.slice(index, end), name, attrs, selfClosing, index, children: '', childrenIndex: end }
      continue
    }
    const close = closingToken(tokens, name)
    if (!close) {
      throw new BuildError(`Unclosed <${name}> tag`, {
        ...at(index),
        hint: `Either close with </${name}> or use the self-closing form <${name} ... />`,
      })
    }
    const children = html.slice(end, close.index)
    yield { full: html.slice(index, close.end), name, attrs, selfClosing, index, children, childrenIndex: end }
  }
}

/**
 * Reads on from an open tag to the `</name>` that closes it, skipping nested same-name pairs. Returns
 * null when the tag is never closed.
 */
export function closingToken(tokens: Generator<HtmlToken>, name: string) {
  let depth = 1
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    const token = next.value
    if (token.name !== name) continue
    if (token.kind === 'open' && !token.selfClosing) depth++
    else if (token.kind === 'close' && --depth === 0) return token
  }
  return null
}
