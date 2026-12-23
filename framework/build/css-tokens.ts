// A small CSS tokenizer, so comments, strings, and url() contents are never read as CSS.
// Every token is one slice of the source: joined together they give the source back.
// It walks the text once and never uses a repeated group in a regex, which fails on a large data: URI.

export type CssToken = {
  /** `at` is an at-keyword such as `@media`, `word` an identifier or number. Any other character is a `char`. */
  kind: 'space' | 'comment' | 'string' | 'url' | 'at' | 'word' | 'char'
  text: string
}

const SPACE_RE = /\s+/y
// Name characters: letters, digits, `-`, `_`, and everything outside ASCII.
const NAME_RE = /[^\0-,./:-@[-^`{-\x7f\s]+/y
const DOUBLE_QUOTED_STOP_RE = /["\\\n\r\f]/g
const SINGLE_QUOTED_STOP_RE = /['\\\n\r\f]/g
const URL_STOP_RE = /["'()\\]/g

export function cssTokens(css: string): CssToken[] {
  const tokens: CssToken[] = []
  let pos = 0
  while (pos < css.length) {
    const [kind, end] = readToken(css, pos)
    tokens.push({ kind, text: css.slice(pos, end) })
    pos = end
  }
  return tokens
}

function readToken(css: string, pos: number): [CssToken['kind'], number] {
  const char = css[pos]
  if (char === '"' || char === "'") return ['string', stringEnd(css, pos)]
  if (css.startsWith('/*', pos)) {
    const close = css.indexOf('*/', pos + 2)
    return ['comment', close < 0 ? css.length : close + 2]
  }
  const spaceEnd = runEnd(SPACE_RE, css, pos)
  if (spaceEnd > pos) return ['space', spaceEnd]
  const nameStart = char === '@' ? pos + 1 : pos
  const end = nameEnd(css, nameStart)
  if (end === nameStart) return ['char', pos + 1]
  if (char === '@') return ['at', end]
  const urlEnd = css[end] === '(' && css.slice(pos, end).toLowerCase() === 'url' ? closingParen(css, end + 1) : 0
  return urlEnd ? ['url', urlEnd] : ['word', end]
}

function runEnd(run: RegExp, css: string, from: number) {
  run.lastIndex = from
  return run.test(css) ? run.lastIndex : from
}

/** Position of the first `stop` character that is not escaped, or the end. */
function stopIndex(stop: RegExp, css: string, from: number) {
  while (true) {
    stop.lastIndex = from
    const match = stop.exec(css)
    if (!match) return css.length
    if (match[0] !== '\\') return match.index
    from = escapeEnd(css, match.index)
  }
}

function escapeEnd(css: string, backslash: number) {
  return Math.min(css.length, backslash + (css.startsWith('\r\n', backslash + 1) ? 3 : 2))
}

function nameEnd(css: string, from: number) {
  while (true) {
    const end = css[from] === '\\' ? escapeEnd(css, from) : runEnd(NAME_RE, css, from)
    if (end === from) return end
    from = end
  }
}

/** A string ends at its quote. One that never closes ends before the line break. */
function stringEnd(css: string, open: number) {
  const quote = css[open]
  const stop = stopIndex(quote === '"' ? DOUBLE_QUOTED_STOP_RE : SINGLE_QUOTED_STOP_RE, css, open + 1)
  return css[stop] === quote ? stop + 1 : stop
}

/** End of a url( that holds one string or plain text, or 0 when it is malformed. */
function closingParen(css: string, from: number) {
  const start = runEnd(SPACE_RE, css, from)
  const quoted = css[start] === '"' || css[start] === "'"
  const stop = quoted ? runEnd(SPACE_RE, css, stringEnd(css, start)) : stopIndex(URL_STOP_RE, css, start)
  return css[stop] === ')' ? stop + 1 : 0
}
