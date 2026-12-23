// Single source of truth for component-tag parsing at build time.
// Replaces build/attrs.ts and the various COMPONENT_TAG_RE / IMAGE_TAG_RE / SEO regexes
// that used to live scattered across compose.ts and scan-images.ts.

import { buildErrorAt, BuildError, lineOf } from './errors'

const COMMENT = '<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))'
// A quote opens a value only after `=`; a quote that never closes leaves the tag unmatched.
const ATTRS = `(?:[^>=]|=(?!\\s*["'])|=\\s*"[^"]*"|=\\s*'[^']*')*`
const HTML_TOKEN_RE = new RegExp(
  `${COMMENT}|<!\\[CDATA\\[|<(/?)([A-Za-z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>|<([A-Z][A-Za-z0-9]*)`,
  'g',
)
const TAG_REST_RE = new RegExp(`(${ATTRS})>`, 'y')
const COMPONENT_TAG_RE = new RegExp(`<(/?)([A-Z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>|<([A-Z][A-Za-z0-9]*)`, 'g')
// <Script> and <TextArea> are component names, not the HTML elements.
const RAW_NAME_RE = /^(?!Script$|Style$)(?i:script|style)$/
const TEXT_NAME_RE = /^(?![A-Z]\w*[a-z])(?i:textarea|iframe|xmp|noembed|noframes)$/
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/g

const ATTR_LIST_RE = /^(?:\s+[\w-]+(?:="[^"]*"|='[^']*')?)*\s+[\w-]+=/
const STRICT_ATTRS_RE = /^(?:\s+[\w-]+(?:="[^"]*")?)*\s*$/
const ATTR_PAIR_RE = /([\w-]+)(?:="([^"]*)")?/g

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
    const token = tagToken(m)
    if (token.kind === 'comment' || token.kind === 'broken') {
      yield token
      continue
    }
    const name = token.name.toLowerCase()
    if (token.name === 'head' || token.name === 'body') inHead = token.name === 'head' && token.kind === 'open'
    let { selfClosing } = token
    const inner: HtmlToken[] = []
    if (!/^[A-Z]/.test(token.name)) {
      // The `>` of a component inside the tag ends the match early, so read on to the tag's own `>`.
      for (let part = token; /<\/?[A-Z]/.test(part.attrs);) {
        const found = [...attrComponents(html, part)]
        inner.push(...found)
        pos = Math.max(pos, found.at(-1)?.end ?? 0)
        TAG_REST_RE.lastIndex = pos
        const rest = pos === found.at(-1)?.end ? TAG_REST_RE.exec(html) : null
        if (!rest) break
        pos += rest[0].length
        part = { ...part, attrs: rest[1] ?? '', end: pos }
      }
      if (inner.length > 0) {
        // Each component counts as one word, so in `href=/<Locale />/` the last slash is part of the value.
        let attrs = ''
        let from = token.end - 1 - token.attrs.length
        for (const { index, end } of inner) {
          attrs += `${html.slice(from, index)}x`
          from = end
        }
        selfClosing = endsInSlash(attrs + html.slice(from, pos - 1))
      }
    }
    if (token.name === 'svg' && !selfClosing) svgDepth = Math.max(0, svgDepth + (token.kind === 'open' ? 1 : -1))
    const raw = RAW_NAME_RE.test(token.name)
    // Only the page's own <title> is text. An SVG's holds markup, and outside <head> there is no other.
    const textOnly = TEXT_NAME_RE.test(token.name) || (inHead && !svgDepth && token.name === 'title')
    const close =
      token.kind === 'open' && !selfClosing && (raw || textOnly) ? closeTag(html, name, pos, unclosed) : null
    const end = close && close.index + close[0].length
    if (raw && close && end) yield { ...token, kind: 'raw', body: html.slice(pos, close.index), end }
    else yield token
    yield* inner
    if (raw && end) pos = end
    else if (close) {
      yield* componentTags(html.slice(0, close.index), pos, close.index)
      pos = close.index
    }
  }
}

/** Component tags in the attributes of an HTML tag. One in a single-quoted value ends inside that value. */
function* attrComponents(html: string, { attrs, end }: HtmlToken) {
  const start = end - 1 - attrs.length
  let pos = start
  for (const m of attrs.matchAll(ATTR_RE)) {
    if (m[3] === undefined) continue
    const to = start + m.index + m[0].length - 1
    const from = to - m[3].length
    for (const [source, stop] of [
      [html, from],
      [html.slice(0, to), to],
    ] as const)
      for (const inner of componentTags(source, pos, stop)) {
        yield inner
        pos = inner.end
      }
    pos = Math.max(pos, to)
  }
  yield* componentTags(html, pos, end)
}

/** Component tags that start between `from` and `to`; they may end after `to`. Text like `Map<K, V` is not one; a tag with an attribute list is. */
function* componentTags(html: string, from: number, to: number) {
  let pos = from
  while (true) {
    COMPONENT_TAG_RE.lastIndex = pos
    const m = COMPONENT_TAG_RE.exec(html)
    if (!m || m.index >= to) return
    const token = tagToken(m)
    const attrs = token.selfClosing ? token.attrs.slice(0, -1) : token.attrs
    const valid = token.kind !== 'broken' && STRICT_ATTRS_RE.test(attrs)
    if (/^\w+$/.test(token.name) && (valid || ATTR_LIST_RE.test(html.slice(m.index + 1 + token.name.length, to)))) {
      yield token
      pos = token.end
    } else pos = m.index + 1
  }
}

function tagToken(m: RegExpExecArray): HtmlToken {
  const attrs = m[3] ?? ''
  const kind = m[2] === undefined ? (m[4] === undefined ? 'comment' : 'broken') : m[1] ? 'close' : 'open'
  return {
    kind,
    name: m[2] ?? m[4] ?? '',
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

/** Remembers names with no close tag left, so many unclosed tags do not each scan to the end. */
function closeTag(html: string, name: string, from: number, unclosed: Set<string>) {
  if (unclosed.has(name)) return null
  const re = new RegExp(`</${name}(?=[\\s/>])[^>]*>`, 'gi')
  re.lastIndex = from
  const close = re.exec(html)
  if (!close) unclosed.add(name)
  return close
}

/** Source text of one attribute, entities not decoded. A bare attribute is `''`; a missing one is undefined. */
export function readAttr(attrs: string, name: string) {
  for (const m of attrs.matchAll(ATTR_RE)) {
    if (m[1]?.toLowerCase() === name) return m[2] ?? m[3] ?? m[4] ?? ''
  }
  return undefined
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
export function* components(html: string, fileHint?: string): Generator<ComponentMatch, undefined> {
  // One stream for the whole source, so text after a component inside a <textarea> is still text.
  const tokens = htmlTokens(html)
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    const token = next.value
    if ((token.kind !== 'open' && token.kind !== 'broken') || !/^[A-Z]/.test(token.name)) continue
    const { name, index, end, selfClosing } = token
    const attrPart = selfClosing ? token.attrs.slice(0, -1) : token.attrs
    // Matched loosely above, so a malformed attribute list is an error, not silently passed through.
    if (token.kind === 'broken' || !/^[A-Za-z0-9]+$/.test(name) || !STRICT_ATTRS_RE.test(attrPart)) {
      const shown = token.kind === 'broken' ? html.slice(index) : html.slice(index, end)
      throw buildErrorAt(`<${name} /> has malformed attributes: ${shown.split('\n')[0]}`, html, index, {
        file: fileHint,
        hint: 'Write attributes as name="value" with double quotes, or as a bare flag.',
      })
    }
    const attrs = parseAttrs(attrPart)
    if (selfClosing) {
      yield { full: html.slice(index, end), name, attrs, selfClosing, index, children: '' }
      continue
    }
    const close = closingToken(tokens, name)
    if (!close) {
      throw new BuildError(`Unclosed <${name}> tag`, {
        file: fileHint,
        line: lineOf(html, index),
        hint: `Either close with </${name}> or use the self-closing form <${name} ... />`,
      })
    }
    const children = html.slice(end, close.index)
    yield { full: html.slice(index, close.end), name, attrs, selfClosing, index, children }
  }
}

/**
 * Find the `</name>` that closes an open tag ending at `openEnd`, skipping nested same-name pairs.
 * Returns null when the tag is never closed.
 */
export function pairedClose(html: string, name: string, openEnd: number): { index: number; length: number } | null {
  const close = closingToken(htmlTokens(html, openEnd), name)
  return close && { index: close.index, length: close.end - close.index }
}

function closingToken(tokens: Generator<HtmlToken>, name: string) {
  let depth = 1
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    const token = next.value
    if (token.name !== name) continue
    if (token.kind === 'open' && !token.selfClosing) depth++
    else if (token.kind === 'close' && --depth === 0) return token
  }
  return null
}
