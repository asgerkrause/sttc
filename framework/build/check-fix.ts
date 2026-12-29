import { BuildError, lineOf } from './errors'
import { htmlTokens, matchesMalformedCall, readAttrs, validComponentAttrs, type HtmlToken } from './tags'

// Prove the context from literal markup alone. Even a preceding sibling component
// can leave an attribute, comment or text element open without a diagnostic frame.
const LITERAL_ELEMENT = /^(?:p|h[1-6]|div|span|a|strong|em|ul|ol|li|section|article|aside|header|footer|nav)$/
const LITERAL_ATTRS = /^(?:[ \t\r\n]+[\w-]+(?:="[^"<>]*"|='[^'<>]*')?)*[ \t\r\n]*$/
const STARTER_HEAD = /^\s*<head>\s*<SEO(?:[ \t\r\n]+[\w-]+="[^"<>]*")*[ \t\r\n]*\/>\s*<\/head>/

function authoredCall(error: BuildError, source: string) {
  if (error.frames.length || /\{[#{:/]/.test(source)) return
  let end = source.match(STARTER_HEAD)?.[0].length ?? 0
  let call: HtmlToken | undefined
  const stack: string[] = []
  // One continuous stream. With no other components or inert markup, the
  // renderer and the authored document see exactly the same closing tags.
  for (const token of htmlTokens(source, end)) {
    if (token.index < end || source.slice(end, token.index).includes('<')) return
    end = token.end
    if (token.kind === 'close') {
      if (stack.pop() !== token.name || !/^[ \t\r\n]*$/.test(token.attrs)) return
      continue
    }
    if (token.kind !== 'open') return
    if (LITERAL_ELEMENT.test(token.name)) {
      if (!LITERAL_ATTRS.test(token.attrs)) return
    } else {
      if (call || stack.length || !/^[A-Z][A-Za-z0-9]*$/.test(token.name) || token.name === 'SEO') return
      const opening = source.slice(token.index, end)
      if (!matchesMalformedCall(error, opening) || lineOf(source, token.index) !== error.line) return
      if (source.indexOf(opening) !== source.lastIndexOf(opening)) return
      call = token
    }
    if (!token.selfClosing) stack.push(token.name)
  }
  if (!stack.length && !source.slice(end).includes('<')) return call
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
