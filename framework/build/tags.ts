// Single source of truth for component-tag parsing at build time.
// Replaces build/attrs.ts and the various COMPONENT_TAG_RE / IMAGE_TAG_RE / SEO regexes
// that used to live scattered across compose.ts and scan-images.ts.

import { randomUUID } from 'crypto'
import { BuildError, lineOf, type BuildErrorFrame } from './errors'

const COMMENT = '<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))'
// A quote opens a value only after `=`; a quote that never closes leaves the tag unmatched.
const ATTRS = `(?:[^>=]|=(?!\\s*["'])|=\\s*"[^"]*"|=\\s*'[^']*')*`
// The last two parts match the start of a tag that ends nowhere, or only after a component inside it.
const HTML_TOKEN_RE = new RegExp(
  `${COMMENT}|<!\\[CDATA\\[|<(/?)([A-Za-z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>|<([A-Z][A-Za-z0-9]*)|<(/?)([a-z][^\\s/<>]*)(?=[\\s/])`,
  'g',
)
const COMPONENT_TAG = `<(/?)([A-Z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>|<([A-Z][A-Za-z0-9]*)`
const COMPONENT_TAG_RE = new RegExp(COMPONENT_TAG, 'g')
const COMPONENT_HERE_RE = new RegExp(COMPONENT_TAG, 'y')
const INERT_OR_COMPONENT_RE = new RegExp(`${COMMENT}|<(script|style)(?=[\\s/>])${ATTRS}>|(<)/?[A-Z]`, 'g')
// <Script> and <TextArea> are component names, not the HTML elements.
const RAW_NAME_RE = /^(?!Script$|Style$)(?i:script|style)$/
const TEXT_NAME_RE = /^(?![A-Z]\w*[a-z])(?i:textarea|iframe|xmp|noembed|noframes)$/
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/g

// A single quote, the rest of a tag, and more markup.
const VALUE_END_RE = /'(?:\s+[\w-]+(?:=[^\s>"']*)?)*\s*\/?>[^<]*</
const ATTR_LIST_RE = /^(?:\s+[\w-]+(?:="[^"]*"|='[^']*')?)*\s+[\w-]+=/
const STRICT_ATTRS_RE = /^(?:\s+[\w-]+(?:="[^"]*")?)*\s*$/
const ATTR_PAIR_RE = /([\w-]+)(?:="([^"]*)")?/g

// Marks stand in for a slot, or say where a component tag was written, while a page composes. compose()
// removes every one, and the random key keeps author text from matching.
const MARK = `sttc-${randomUUID()}-`
export const SLOT_MARK_RE = new RegExp(`${MARK}slot(\\d+)_`, 'g')
const LINE_MARK_RE = new RegExp(`${MARK}line(\\d+)(?:by(\\d+))?_`, 'g')
const LINE_MARK_END_RE = new RegExp(`${LINE_MARK_RE.source}$`)
const LINE_MARK_MAX = MARK.length + 40

export function slotMark(index: number) {
  return `${MARK}slot${index}_`
}

/** Puts its line before each component tag, so the line survives stripped blocks, branches, loops, and slots. */
export function markLines(source: string) {
  let line = 1
  let cursor = 0
  let out = ''
  for (const token of htmlTokens(source)) {
    if (!isComponentOpen(token)) continue
    const before = source.slice(cursor, token.index)
    line += before.split('\n').length - 1
    out += `${before}${MARK}line${line}_`
    cursor = token.index
  }
  return out + source.slice(cursor)
}

/** Adds to each line mark which source it counts in. */
export function signLines(marked: string, source: number) {
  return marked.replace(LINE_MARK_RE, `${MARK}line$1by${source}_`)
}

export function dropLines(marked: string) {
  return marked.replace(LINE_MARK_RE, '')
}

/** The signed mark right before `index`. */
export function readLine(marked: string, index: number) {
  const m = marked.slice(Math.max(0, index - LINE_MARK_MAX), index).match(LINE_MARK_END_RE)
  return m?.[2] === undefined ? undefined : { line: Number(m[1]), source: Number(m[2]) }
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
 * tags are, so `srcdoc="<Card />"` expands.
 */
export function* htmlTokens(html: string, from = 0): Generator<HtmlToken> {
  const unclosed = new Set<string>()
  let inHead = false
  let svgDepth = 0
  let endless = 0
  let pos = from
  while (true) {
    HTML_TOKEN_RE.lastIndex = pos
    const m = HTML_TOKEN_RE.exec(html)
    if (!m) return
    pos = m.index + m[0].length
    if (m[0] === '<![CDATA[') {
      const end = html.indexOf(']]>', pos)
      if (end < 0) continue
      yield* componentTags(html.slice(0, end), pos, end)
      pos = end
      continue
    }
    let token = tagToken(m)
    if (token.kind === 'comment' || token.kind === 'broken') {
      yield token
      continue
    }
    const inner: HtmlToken[] = []
    if (m[6] || (!/^[A-Z]/.test(token.name) && /<\/?[A-Z]/.test(token.attrs))) {
      const nameEnd = html.indexOf(token.name, m.index) + token.name.length
      // Each tag that never ends is read to the end of the source, so stop trying after a few.
      const tag = endless < 20 ? readTag(html, nameEnd, unclosed, inner) : null
      if (!tag) {
        endless++
        if (!m[6]) yield token
        pos = nameEnd
        continue
      }
      token = { ...token, ...tag }
      pos = token.end
    }
    const name = token.name.toLowerCase()
    if (token.name === 'head' || token.name === 'body') inHead = token.name === 'head' && token.kind === 'open'
    if (token.name === 'svg' && !token.selfClosing) {
      svgDepth = Math.max(0, svgDepth + (token.kind === 'open' ? 1 : -1))
    }
    const raw = RAW_NAME_RE.test(token.name)
    // Only the page's own <title> is text. An SVG's holds markup, and outside <head> there is no other.
    const textOnly = TEXT_NAME_RE.test(token.name) || (inHead && !svgDepth && token.name === 'title')
    const close =
      token.kind === 'open' && !token.selfClosing && (raw || textOnly)
        ? closeTag(html, name, pos, unclosed, svgDepth > 0)
        : null
    if (raw && close) {
      pos = close.index + close[0].length
      yield { ...token, kind: 'raw', body: html.slice(token.end, close.index), end: pos }
    } else yield token
    yield* inner
    if (textOnly && close) {
      yield* componentTags(html.slice(0, close.index), pos, close.index)
      pos = close.index
    }
  }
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

/** Source text of one attribute, entities not decoded. A bare attribute is `''`; a missing one is undefined. */
export function readAttr(attrs: string, name: string) {
  for (const m of attrs.matchAll(ATTR_RE)) {
    if (m[1]?.toLowerCase() === name) return m[2] ?? m[3] ?? m[4] ?? ''
  }
  return undefined
}

/** Writes one attribute into an attribute source, in place of an existing one or after the last. */
export function setAttr(attrs: string, name: string, value: string) {
  const found = [...attrs.matchAll(ATTR_RE)]
  const last = found.at(-1)
  const end = last ? last.index + last[0].length : 0
  const tail = attrs.slice(end).trim()
  const attr = `${name}="${value.replaceAll('"', '&quot;')}"`
  const old = found.find((m) => m[1]?.toLowerCase() === name)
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

/**
 * The component invocations of `html` in order, both self-closing (`<Card />`) and paired
 * (`<Card>children</Card>`). A component inside another's children is part of those children.
 */
export function* components(
  html: string,
  fileHint?: string,
  at: (index: number) => BuildErrorFrame = (index) => ({ file: fileHint, line: lineOf(html, index) }),
): Generator<ComponentMatch, undefined> {
  // One stream for the whole source, so text after a component inside a <textarea> is still text.
  const tokens = htmlTokens(html)
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    const token = next.value
    if (!isComponentOpen(token)) continue
    const { name, index, end, selfClosing } = token
    const attrPart = dropLines(selfClosing ? token.attrs.slice(0, -1) : token.attrs)
    // Matched loosely above, so a malformed attribute list is an error, not silently passed through.
    if (token.kind === 'broken' || !/^[A-Za-z0-9]+$/.test(name) || !STRICT_ATTRS_RE.test(attrPart)) {
      const shown = token.kind === 'broken' ? html.slice(index) : html.slice(index, end)
      throw new BuildError(`<${name} /> has malformed attributes: ${dropLines(shown).split('\n')[0]}`, {
        ...at(index),
        hint: 'Write attributes as name="value" with double quotes, or as a bare flag.',
      })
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
