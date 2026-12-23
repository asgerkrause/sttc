// Single source of truth for component-tag parsing at build time.
// Replaces build/attrs.ts and the various COMPONENT_TAG_RE / IMAGE_TAG_RE / SEO regexes
// that used to live scattered across compose.ts and scan-images.ts.

import { buildErrorAt, BuildError, lineOf } from './errors'

const COMMENT = '<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))'
// A quote opens a value only after `=`; a quote that never closes leaves the tag unmatched.
const ATTRS = `(?:[^>=]|=(?!\\s*["'])|=\\s*"[^"]*"|=\\s*'[^']*')*`
// <Script> and <Style> are component names; every other letter case is the HTML element.
const RAW = `<(?!Script[\\s/>]|Style[\\s/>])((?i:script|style))(?=[\\s/>])(${ATTRS})>([\\s\\S]*?)(?:</(?i:\\1)(?=[\\s/>])[^>]*>|$)`
const TAG = `<(/?)([A-Za-z][^\\s/<>]*)(?=[\\s/>])(${ATTRS})>`
const HTML_TOKEN_RE = new RegExp(`${COMMENT}|${RAW}|${TAG}|<([A-Z][A-Za-z0-9]*)`, 'g')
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
  body: string
  index: number
  end: number
}

/** The tags of an HTML source in order. Markup inside comments, scripts, styles, and attribute values is never reported as a tag. */
export function* htmlTokens(html: string, from = 0): Generator<HtmlToken> {
  let pos = from
  while (true) {
    HTML_TOKEN_RE.lastIndex = pos
    const m = HTML_TOKEN_RE.exec(html)
    if (!m) return
    pos = m.index + m[0].length
    const at = { index: m.index, end: pos, attrs: '', body: '' }
    if (m[1] !== undefined) yield { ...at, kind: 'raw', name: m[1], attrs: m[2] ?? '', body: m[3] ?? '' }
    else if (m[5] !== undefined) yield { ...at, kind: m[4] ? 'close' : 'open', name: m[5], attrs: m[6] ?? '' }
    else if (m[7] !== undefined) yield { ...at, kind: 'broken', name: m[7] }
    else yield { ...at, kind: 'comment', name: '' }
  }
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
    const { name, index, end } = token
    const selfClosing = token.attrs.endsWith('/')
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
    if (token.kind === 'open' && !token.attrs.endsWith('/')) depth++
    else if (token.kind === 'close' && --depth === 0) return { index: token.index, length: token.end - token.index }
  }
  return null
}
