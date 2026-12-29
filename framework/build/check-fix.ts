import { BuildError, lineOf } from './errors'
import {
  INERT_TAG_RE,
  readAttrs,
  documentTokens,
  htmlTokens,
  matchesMalformedCall,
  validComponentAttrs,
  type HtmlToken,
} from './tags'

// Require a unique opening on the reported line, including copies in inert text.
// A token stream can also contain components inside an enclosing HTML attribute.
function authoredCall(error: BuildError, source: string) {
  if (/\{[#{:/]|<!\[CDATA\[|<plaintext\b/i.test(source)) return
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
  let call: HtmlToken | undefined
  const stack: string[] = []
  for (const token of documentTokens(tokens)) {
    if (!/^[A-Z]/.test(token.name)) continue
    if (token.kind === 'close') {
      if (stack.pop() !== token.name || token.attrs.trim()) return
      continue
    }
    if (token.kind !== 'open') continue
    if (!token.selfClosing) stack.push(token.name)
    const opening = source.slice(token.index, token.end)
    if (!matchesMalformedCall(error, opening) || lineOf(source, token.index) !== error.line) continue
    if (call || !/^[A-Z][A-Za-z0-9]*$/.test(token.name) || token.name === 'SEO') return
    const start = source.lastIndexOf('\n', token.index - 1) + 1
    const next = source.indexOf('\n', token.index)
    const duplicate = source.indexOf(opening, token.index + 1)
    if (source.indexOf(opening, start) !== token.index || (duplicate >= 0 && (next < 0 || duplicate < next))) return
    call = token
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
