import { BuildError, lineOf } from './errors'
import {
  INERT_TAG_RE,
  readAttrs,
  closingToken,
  documentTokens,
  htmlTokens,
  matchesMalformedCall,
  validComponentAttrs,
  type HtmlToken,
} from './tags'

// Preprocessing can shift lines and slot expansion can move a call into an attribute.
// A token stream can also contain components inside an enclosing HTML attribute.
function authoredCall(error: BuildError, source: string) {
  if (error.frames.length || /\{[#{:/]|<!\[CDATA\[|<plaintext\b/i.test(source)) return
  const tokens = [...htmlTokens(source)]
  let end = 0
  for (const token of tokens) {
    if (token.kind === 'broken' || token.index < end || source.slice(end, token.index).includes('<')) return
    if (
      token.kind === 'open' &&
      (/^(script|style)$/i.test(token.name) || (token.selfClosing && INERT_TAG_RE.test(token.name.toLowerCase())))
    )
      return
    end = token.end
  }
  if (source.slice(end).includes('<')) return
  let call: HtmlToken | undefined
  const stack: HtmlToken[] = []
  for (const token of documentTokens(tokens)) {
    if (!/^[A-Z]/.test(token.name)) continue
    if (token.kind === 'close') {
      const open = stack.pop()
      if (open?.name !== token.name || token.attrs.trim()) return
      // The renderer counts same-name tags even inside text that documentTokens skips.
      if (open === call) {
        if (closingToken(htmlTokens(source, open.end), open.name)?.index !== token.index) return
      }
      continue
    }
    if (token.kind !== 'open') continue
    const opening = source.slice(token.index, token.end)
    if (matchesMalformedCall(error, opening)) {
      if (stack.length || !/^[A-Z][A-Za-z0-9]*$/.test(token.name) || token.name === 'SEO') return
      if (source.indexOf(opening) !== source.lastIndexOf(opening) || lineOf(source, token.index) !== error.line) return
      call = token
    }
    if (!token.selfClosing) stack.push(token)
  }
  if (!stack.length) return call
}

/** Zero-based UTF-16 offsets into the unchanged page, one-based lines and columns. */
export function planComponentQuotes(error: unknown, source: string) {
  if (!(error instanceof BuildError) || !error.file?.startsWith('src/pages/') || !error.file.endsWith('.html')) return
  if (/[\\\0?#%]/.test(error.file) || error.file.split('/').some((part) => !part || part === '.' || part === '..'))
    return
  const call = authoredCall(error, source)
  if (!call) return
  const attrs = call.selfClosing ? call.attrs.slice(0, -1) : call.attrs
  if (/[{}<>]/.test(attrs)) return
  const offsets: number[] = []
  const corrected = attrs.replace(/"[^"]*"|'[^']*'/g, (value: string, index: number) => {
    if (value.includes('"')) return value
    const start = call.index + 1 + call.name.length + index
    offsets.push(start, start + value.length - 1)
    return `"${value.slice(1, -1)}"`
  })
  if (!offsets.length || !validComponentAttrs(corrected)) return
  const names = new Set<string>()
  for (const [name] of readAttrs(corrected)) {
    if (names.has(name)) return
    names.add(name)
  }
  let line = 1
  let start = 0
  let newline = source.indexOf('\n')
  const edits = offsets.map((offset) => {
    while (newline >= 0 && newline < offset) {
      line++
      start = newline + 1
      newline = source.indexOf('\n', start)
    }
    return { offset, line, column: offset - start + 1, replacement: '"' }
  })
  return { file: error.file, edits }
}
