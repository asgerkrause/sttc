// Single source of truth for component-tag parsing at build time.
// Replaces build/attrs.ts and the various COMPONENT_TAG_RE / IMAGE_TAG_RE / SEO regexes
// that used to live scattered across compose.ts and scan-images.ts.

import { buildErrorAt, BuildError, lineOf } from './errors'

const COMMENT = '<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))'
// A quote opens a value only after `=`; a quote that never closes leaves the tag unmatched.
const ATTRS = `(?:[^>=]|=(?!\\s*["'])|=\\s*"[^"]*"|=\\s*'[^']*')*`
const HTML_TOKEN_RE = new RegExp(`${COMMENT}|<(/?)([A-Za-z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>|<([A-Z][A-Za-z0-9]*)`, 'g')
const COMPONENT_TAG_RE = new RegExp(`<(/?)([A-Z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>`, 'g')
// <Script>, <Title>, and <TextArea> are component names, not the HTML elements.
const RAW_NAME_RE = /^(?!Script$|Style$)(?i:script|style)$/
const TEXT_NAME_RE = /^(?![A-Z]\w*[a-z])(?i:textarea|title|iframe|xmp|noembed|noframes)$/
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/g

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
 * The tags of an HTML source in order. Markup inside comments, scripts, styles, and attribute values is
 * never reported as a tag. Inside <textarea>, <title>, and other text-only elements only component tags are.
 */
export function* htmlTokens(html: string, from = 0): Generator<HtmlToken> {
  const unclosed = new Set<string>()
  let pos = from
  while (true) {
    HTML_TOKEN_RE.lastIndex = pos
    const m = HTML_TOKEN_RE.exec(html)
    if (!m) return
    pos = m.index + m[0].length
    if (m[2] === undefined) {
      const at = { attrs: '', selfClosing: false, body: '', index: m.index, end: pos }
      yield m[4] === undefined ? { ...at, kind: 'comment', name: '' } : { ...at, kind: 'broken', name: m[4] }
      continue
    }
    const token = tagToken(m, 0)
    const raw = RAW_NAME_RE.test(token.name)
    const close =
      token.kind === 'open' && !token.selfClosing && (raw || TEXT_NAME_RE.test(token.name))
        ? closeTag(html, token.name.toLowerCase(), pos, unclosed)
        : null
    if (raw && close) {
      pos = close.index + close[0].length
      yield { ...token, kind: 'raw', body: html.slice(token.end, close.index), end: pos }
      continue
    }
    yield token
    if (!close) continue
    for (const inner of html.slice(pos, close.index).matchAll(COMPONENT_TAG_RE)) yield tagToken(inner, pos)
    pos = close.index
  }
}

function tagToken(m: RegExpExecArray, offset: number): HtmlToken {
  const attrs = m[3] ?? ''
  const index = offset + m.index
  const last = attrs.endsWith('/') ? [...attrs.matchAll(ATTR_RE)].at(-1) : undefined
  const inValue = last?.[4] !== undefined && last.index + last[0].length === attrs.length
  return {
    kind: m[1] ? 'close' : 'open',
    name: m[2] ?? '',
    attrs,
    selfClosing: attrs.endsWith('/') && !inValue,
    body: '',
    index,
    end: index + m[0].length,
  }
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
 * Find the next component invocation in `html`, supporting both self-closing
 * (`<Card />`) and paired (`<Card>children</Card>`) forms. Returns null if none.
 */
export function nextComponent(html: string, from = 0, fileHint?: string): ComponentMatch | null {
  for (const token of htmlTokens(html, from)) {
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
    if (selfClosing) return { full: html.slice(index, end), name, attrs, selfClosing, index, children: '' }

    const close = pairedClose(html, name, end)
    if (!close) {
      throw new BuildError(`Unclosed <${name}> tag`, {
        file: fileHint,
        line: lineOf(html, index),
        hint: `Either close with </${name}> or use the self-closing form <${name} ... />`,
      })
    }
    const children = html.slice(end, close.index)
    return { full: html.slice(index, close.index + close.length), name, attrs, selfClosing, index, children }
  }
  return null
}

/**
 * Find the `</name>` that closes an open tag ending at `openEnd`, skipping nested same-name pairs.
 * Returns null when the tag is never closed.
 */
export function pairedClose(html: string, name: string, openEnd: number): { index: number; length: number } | null {
  let depth = 1
  for (const token of htmlTokens(html, openEnd)) {
    if (token.name !== name) continue
    if (token.kind === 'open' && !token.selfClosing) depth++
    else if (token.kind === 'close' && --depth === 0) return { index: token.index, length: token.end - token.index }
  }
  return null
}
