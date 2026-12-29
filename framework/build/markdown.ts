// Markdown renderer v2: small, safe, dependency-free.
// Covers CMS/site authoring needs: headings with ids, paragraphs, lists, tables,
// links/images, code fences, blockquotes, hr, emphasis, and controlled inline HTML.

import { BuildError, lineOf } from './errors'
import { decodeEntities } from './html'
import { dropLines, lineMark } from './marks'
import { closingToken, htmlTokens, type HtmlToken } from './tags'

const ESC = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
])
export const FRONT_MATTER_RE = /^---\n([\s\S]*?)\n---\n?/
const SAFE_HTML_RE = /^<\/?(?:br|hr|sup|sub|small|mark|kbd|abbr|cite|span)\s*\/?>\s*$/i
const INLINE_HTML_RE = /<(\/?)(sup|sub|small|mark|kbd|abbr|cite|span)\s*>|<br\s*\/?>/gi
const COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9]*$/

export type MarkdownOptions = {
  file?: string
  /** Line of the file that holds the first source line. Defaults to 1. */
  line?: number
  /** Gets the source of each code span and fence, and returns what to print. */
  code?: (text: string) => string
  markLinks?: boolean
  /** Source lines [start, end) for complete top-level Markdown, undefined for mixed blocks. */
  onBlock?: (html: string, lines?: { start: number; end: number }) => void
}

/** One newline style and no byte order mark, so every later pattern can expect `\n`. */
export function normalizeSource(src: string) {
  return src.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ESC.get(c) ?? c)
}

// Letters with no Unicode decomposition; NFKD leaves them out, so map them first. \u00e5 and \u00e9 fold through NFKD (\u00e5 \u2192 a).
const SLUG_TRANSLITERATIONS = new Map([
  ['æ', 'ae'],
  ['ø', 'o'],
  ['œ', 'oe'],
  ['ß', 'ss'],
  ['ð', 'd'],
  ['đ', 'd'],
  ['ł', 'l'],
  ['þ', 'th'],
  ['ı', 'i'],
])

export function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[\u00e6\u00f8\u0153\u00df\u00f0\u0111\u0142\u00fe\u0131]/g, (c) => SLUG_TRANSLITERATIONS.get(c) ?? c)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function stripTags(s: string) {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z0-9#]+;/gi, '')
    .trim()
}

function isSafeUrl(raw: string) {
  const url = raw.trim()
  if (!url) return false
  if (/^(#|\/|\.\/|\.\.\/)/.test(url)) return true
  if (/^(https?:|mailto:|tel:)/i.test(url)) return true
  return false
}

function lineAt(opts: MarkdownOptions, src: string, index: number) {
  return opts.file ? (opts.line ?? 1) - 1 + lineOf(src, index) : undefined
}

function unsafeUrl(url: string, opts: MarkdownOptions, line: number | undefined) {
  return new BuildError(`Unsafe markdown URL "${url}"`, {
    file: opts.file,
    line,
    hint: 'Use http(s), mailto, tel, #anchors, or site-relative paths. javascript: and unsafe data: URLs are blocked.',
  })
}

const UNSAFE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'button',
  'textarea',
  'select',
])

/** `text` up to its last tag. Looking for the end of a tag that has none takes `htmlTokens` quadratic time. */
function throughLastTag(text: string) {
  return text.slice(0, text.lastIndexOf('>') + 1)
}

/** Commented-out tags count too. */
function assertSafeTags(src: string, opts: MarkdownOptions, line: (index: number) => number | undefined) {
  if (!src.includes('>')) return
  const text = throughLastTag(src).replace(/<!--|<!\[CDATA\[/g, (open) => ' '.repeat(open.length))
  for (const token of htmlTokens(text)) assertSafeTag(token, opts, line)
}

/** Component names such as `Button` are fine. */
function unsafeTag(name: string) {
  return UNSAFE_TAGS.has(name.toLowerCase()) && (!COMPONENT_NAME_RE.test(name) || name === name.toUpperCase())
}

/** Generated prose must stay text when the reader would accept or reject a native tag. */
export function escapeNativeExamples(text: string) {
  return text.replace(
    /(?<!\\)(\\*)<\/?([a-z][a-z0-9]*)(?=[\s/>])(?:\s*\/?>)?/gi,
    (tag, slashes: string, name: string) =>
      unsafeTag(name) || SAFE_HTML_RE.test(tag.slice(slashes.length)) ? slashes + '\\' + tag : tag,
  )
}

function assertSafeTag(token: HtmlToken, opts: MarkdownOptions, line: (index: number) => number | undefined) {
  if (token.kind === 'broken' || !unsafeTag(token.name)) return
  const lower = token.name.toLowerCase()
  const code = lower === 'script' || lower === 'style'
  throw new BuildError(`Unsafe <${lower}> tag in ${code ? 'CMS markdown' : 'markdown'}`, {
    file: opts.file,
    line: line(token.index),
    hint: code
      ? `Remove <${lower}> from markdown. Put scripts in src/app.ts and styles in component <style> blocks.`
      : `Remove <${token.name}> from markdown. Use PascalCase components for interactive or styled behavior.`,
  })
}

// These load or redirect without a click. Outside a component they are escaped text, so only passthrough checks them.
const PASSTHROUGH_UNSAFE_TAGS = new Set(['base', 'link', 'meta'])
const URL_ATTRS = new Set(['href', 'src', 'srcset', 'action', 'formaction', 'poster', 'data', 'xlink:href'])
// These hold a URL too, but only a script scheme is unsafe there. SVG animation writes the last four into an href.
const SCRIPT_URL_ATTRS = new Set(['background', 'cite', 'ping', 'longdesc', 'from', 'to', 'by', 'values'])
// Component attributes that are plain text by name. Any other one may end up in an href.
const TEXT_ATTRS = new Set([
  'title',
  'alt',
  'label',
  'aria-label',
  'caption',
  'heading',
  'description',
  'summary',
  'text',
])
// Only syntax that htmlTokens and a browser split the same way. Any other tag is malformed. A `/` alone starts only the
// first attribute: when the composer drops an attribute with no value, the `/` after it would join its neighbors.
const STRICT_ATTR_RE =
  /(?:^\/|[\t\n\f\r ])[\t\n\f\r /]*([^\s"'<>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/y
// A `<` that starts no complete tag could swallow later markup, or join it once a slot or an empty attribute is removed.
const OPEN_TEXT_RE = /<(?:[A-Za-z/!?]|\s+[\w:-]+="|$)/
// Text the browser or the component engine would read as markup even inside a comment or an attribute value.
const HIDDEN_MARKUP_RE =
  /<\/?slot\b|<\/(?:title|noscript|noembed|noframes|xmp)\b|\s(?:class|style)="(?:[\s;]|&#?\w+)*"|="[^"]*\{\{|<!--|-->/i

/** A component block ships as written, so it must meet the rules that escaping gives all other markdown. */
function assertSafePassthrough(html: string, opts: MarkdownOptions) {
  const line = (index: number) => lineAt(opts, html, index)
  const malformed = (index: number) =>
    new BuildError('Malformed HTML in markdown', {
      file: opts.file,
      line: line(index),
      hint: 'Close every tag, comment, and quote inside a component, and write attributes as name="value".',
    })

  assertSafeTags(html, opts, line)
  let end = 0
  for (const token of htmlTokens(html)) {
    // A component inside an HTML attribute: what it prints could end the value and free the markup after it.
    if (token.index < end) throw malformed(token.index)
    const text = html.slice(end, token.index).search(OPEN_TEXT_RE)
    if (text >= 0) throw malformed(end + text)
    end = token.end
    if (token.kind === 'comment') {
      const comment = html.slice(token.index, end).match(/^<!--([\s\S]*)-->$/)
      if (!comment || HIDDEN_MARKUP_RE.test(comment[1] ?? '')) throw malformed(token.index)
      continue
    }
    if (token.kind === 'broken') throw malformed(token.index)
    assertSafeTag(token, opts, line)
    assertSafeAttrs(token, opts, line, malformed)
  }
  const rest = html.slice(end).search(OPEN_TEXT_RE)
  if (rest >= 0) throw malformed(end + rest)
}

function assertSafeAttrs(
  token: HtmlToken,
  opts: MarkdownOptions,
  line: (index: number) => number | undefined,
  malformed: (index: number) => BuildError,
) {
  const tag = token.name.toLowerCase()
  const isComponent = COMPONENT_NAME_RE.test(token.name)
  if (PASSTHROUGH_UNSAFE_TAGS.has(tag) && !isComponent) {
    throw new BuildError(`Unsafe <${tag}> tag in markdown`, {
      file: opts.file,
      line: line(token.index),
      hint: `Remove <${tag}> from markdown. Page metadata belongs in the content template.`,
    })
  }
  const start = token.end - 1 - token.attrs.length
  STRICT_ATTR_RE.lastIndex = 0
  let at = 0
  for (let m = STRICT_ATTR_RE.exec(token.attrs); m; m = STRICT_ATTR_RE.exec(token.attrs)) {
    const index = start + at + m[0].search(/[^\s/]/)
    at = STRICT_ATTR_RE.lastIndex
    const written = m[1] ?? ''
    const name = written.toLowerCase()
    const value = m[2] ?? m[3] ?? m[4] ?? ''
    // A component escapes its attributes when it prints them.
    if (!isComponent && (HIDDEN_MARKUP_RE.test(value) || name.includes('{'))) throw malformed(index)
    // A component attribute is a handler only if the project's template makes it one.
    if (name === 'srcdoc' || (!isComponent && /^on[a-z]{3,}$/.test(name) && value)) {
      throw new BuildError(`Unsafe ${name} attribute in markdown`, {
        file: opts.file,
        line: line(index),
        hint: `Remove ${name}. Put behavior in the component's lifecycle script.`,
      })
    }
    // `data` is a URL only on HTML elements; a component may use the name for anything.
    const isUrl = URL_ATTRS.has(name) && !(name === 'data' && isComponent)
    const mayRun = isComponent ? !TEXT_ATTRS.has(written) : isUrl || SCRIPT_URL_ATTRS.has(name)
    if (mayRun && isUnsafeAttr(name, value, isUrl, isComponent)) throw unsafeUrl(value, opts, line(index))
  }
  if (/[^\t\n\f\r /]/.test(token.attrs.slice(at))) throw malformed(start + at)
}

function isUnsafeAttr(name: string, value: string, isUrl: boolean, isComponent: boolean) {
  const separator = name === 'srcset' ? ',' : name === 'values' && !isComponent ? ';' : /$/
  // As a browser reads a URL: tabs and line breaks go, and so do leading control characters and spaces.
  const urls = decodeEntities(value)
    .replace(/[\t\n\r]/g, '')
    .split(separator)
  return urls.some((url) => {
    // oxlint-disable-next-line no-control-regex
    const scheme = url.match(/^[\u0000-\u0020]*([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase()
    if (!scheme) return false
    if (scheme === 'javascript' || scheme === 'vbscript') return true
    if (!isUrl || (name === 'src' && /^\s*data:image\//i.test(url))) return false
    return !/^(?:https?|mailto|tel)$/.test(scheme)
  })
}

const HELD_RE = /\0(\d+)\0/g
const ESCAPE_RE = /\\([!-/:-@[-`{-~])/g
// A backslash escape, a code span, a backtick run that opens no code span, or a bracket.
const SPAN_RE = /\\([!-/:-@[-`{-~])|(`+)(?!`)([\s\S]*?[^`])\2(?!`)|`+|!?\[|\]/g
// `(url "title")`. The URL stands in `<...>`, has balanced parentheses, or ends at the first `)`. A title stands in `"`, `'`, or `()`.
// A double-quoted title may hold quotes, but no parenthesis after one, so it never runs into the next link.
const TARGET_RE =
  /\(\s*(?:<((?:\\[!-/:-@[-`{-~]|[^<>\n])+)>|(?!<)((?:\\[!-/:-@[-`{-~]|[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))+|[^)\s]+))(?:\s+(?:"((?:\\[\s\S]|[^"\\])*(?:"(?:\\[\s\S]|[^"\\()\n])*)*)"|'((?:\\.|[^'\\\n])*)'|\(((?:\\.|[^()\\\n])*)\)))?\s*\)/y

/**
 * Escapes once. Reads left to right as CommonMark does: a `]` closes the nearest open `[`, and its target is
 * read before anything inside the target can count as code or an image. Finished spans are held aside, so later
 * steps never rewrite them.
 */
function inline(raw: string, opts: MarkdownOptions): string {
  const src = raw.replaceAll('\0', '\ufffd')
  const held: { html: string; source: string }[] = []
  const hold = (html: string, source: string) => `\0${held.push({ html, source }) - 1}\0`
  const restore = (s: string, as: 'html' | 'source'): string =>
    s.replace(HELD_RE, (_, index) => restore(held[Number(index)]?.[as] ?? '', as))
  /** `part` is the text from `start` on, with its spans held. */
  const finish = (part: string, start: number) => {
    assertSafeTags(part, opts, (index) => {
      const before = src.slice(0, start) + restore(part.slice(0, index), 'source')
      return lineAt(opts, before, before.length)
    })
    return emphasis(esc(holdInlineHtml(part, hold)))
  }

  const openers: { image: boolean; index: number; at: number; active: boolean }[] = []
  let out = ''
  let cursor = 0
  SPAN_RE.lastIndex = 0
  for (let m = SPAN_RE.exec(src); m; m = SPAN_RE.exec(src)) {
    const [match, escaped, ticks, code] = m
    out += src.slice(cursor, m.index)
    cursor = m.index + match.length
    if (escaped) out += hold(esc(escaped), escaped)
    else if (ticks && code) {
      const text = ticks.length > 1 ? code.replace(/^ ([\s\S]*\S[\s\S]*) $/, '$1') : code
      out += hold(`<code>${esc(opts.code?.(text) ?? text)}</code>`, match)
    } else if (match.endsWith('[')) {
      openers.push({ image: match === '![', index: m.index, at: out.length, active: true })
      out += match
    } else if (match === ']') {
      const opener = openers.pop()
      TARGET_RE.lastIndex = cursor
      const target = opener?.active ? TARGET_RE.exec(src) : null
      const mark = opener?.image ? 2 : 1
      const label = opener ? out.slice(opener.at + mark) : ''
      const [whole = '', angled, plain = '', ...titles] = target ?? []
      const url = (angled?.replaceAll(' ', '%20') ?? plain).replace(ESCAPE_RE, '$1')
      const safe = isSafeUrl(url)
      // Text such as `list[0](call(a, "b"))` only looks like a link, so anything but `[label](url)` needs a safe URL.
      const simple = whole === `(${plain})` && !src.slice(opener?.index, m.index).includes(']')
      if (!opener || !target || (!opener.image && !label) || (!safe && !simple)) {
        out += match
        continue
      }
      cursor = SPAN_RE.lastIndex = TARGET_RE.lastIndex
      if (!safe) throw unsafeUrl(url, opts, lineAt(opts, src, opener.index))
      const text = titles.find(Boolean)
      const title = text ? ` title="${esc(text.replace(ESCAPE_RE, '$1'))}"` : ''
      const line = !opener.image && opts.markLinks && url.startsWith('/') && lineAt(opts, src, opener.index)
      const html = opener.image
        ? `<img src="${esc(url)}" alt="${esc(
            restore(
              holdInlineHtml(label, () => ''),
              'source',
            ),
          )}"${title} loading="lazy">`
        : `${line ? lineMark(line) : ''}<a href="${esc(url)}"${title}>${finish(label, opener.index + mark)}</a>`
      out = out.slice(0, opener.at) + hold(html, src.slice(opener.index, cursor))
      // A link holds no other link, so brackets still open around it are text.
      if (!opener.image) for (const other of openers) other.active &&= other.image
    } else out += match
  }
  return restore(finish(out + src.slice(cursor), 0), 'html')
}

/** Holds bare allowlisted tags that pair up. An unpaired one stays text, so it cannot style the rest of the page. */
function holdInlineHtml(text: string, hold: (html: string, source: string) => string) {
  if (!text.includes('<')) return text
  const open: { name: string; index: number }[] = []
  const paired = new Set<number>()
  for (const m of text.matchAll(INLINE_HTML_RE)) {
    const name = m[2]?.toLowerCase()
    if (!name) paired.add(m.index)
    else if (!m[1]) open.push({ name, index: m.index })
    else {
      const at = open.findLastIndex((tag) => tag.name === name)
      const start = open[at]
      if (!start) continue
      paired.add(start.index).add(m.index)
      open.length = at
    }
  }
  return text.replace(INLINE_HTML_RE, (tag, _close, _name, index) =>
    paired.has(index) ? hold(tag.toLowerCase(), tag) : tag,
  )
}

const PUNCTUATION_RE = /[\p{P}\p{S}\0]/u

/**
 * CommonMark delimiter runs: `*` beside whitespace and `_` inside a word stay text. Held spans count as punctuation.
 * Unlike CommonMark, punctuation does not limit `*`, so `**Note:**text` is bold.
 */
function emphasis(text: string): string {
  if (!/[*_]/.test(text)) return text
  const runs = [...text.matchAll(/(?<=(.|^))(\*+|_+)(?=(.|$))/gsu)].map((m) => {
    const [, before = '', marks = '', after = ''] = m
    const spaceBefore = !before || /\s/.test(before)
    const spaceAfter = !after || /\s/.test(after)
    const punctBefore = PUNCTUATION_RE.test(before)
    const punctAfter = PUNCTUATION_RE.test(after)
    const word = marks.startsWith('_')
    const left = !spaceAfter && (!word || !punctAfter || spaceBefore || punctBefore)
    const right = !spaceBefore && (!word || !punctBefore || spaceAfter || punctAfter)
    return {
      char: marks.slice(0, 1),
      size: marks.length,
      left: marks.length,
      opens: left && (!word || !right || punctBefore),
      closes: right && (!word || !left || punctAfter),
      openTags: '',
      closeTags: '',
      index: m.index,
    }
  })

  const openers: typeof runs = []
  for (const run of runs) {
    for (let i = openers.length - 1; run.closes && run.left && i >= 0; i--) {
      const opener = openers[i]
      if (!opener || opener.char !== run.char) continue
      const uneven = (opener.size + run.size) % 3 === 0 && (opener.size % 3 !== 0 || run.size % 3 !== 0)
      if ((opener.closes || run.opens) && uneven) continue
      while (opener.left && run.left) {
        const size = opener.left > 1 && run.left > 1 ? 2 : 1
        const tag = size === 2 ? 'strong' : 'em'
        opener.openTags = `<${tag}>${opener.openTags}`
        run.closeTags += `</${tag}>`
        opener.left -= size
        run.left -= size
      }
      openers.length = opener.left ? i + 1 : i
    }
    if (run.opens && run.left) openers.push(run)
  }

  let out = ''
  let cursor = 0
  for (const run of runs) {
    out += text.slice(cursor, run.index) + run.closeTags + run.char.repeat(run.left) + run.openTags
    cursor = run.index + run.size
  }
  return out + text.slice(cursor)
}

/** `spaced` means a blank line comes before the block. */
type Block = { content: string; paragraph: boolean; spaced: boolean }

const HTML_HR_RE = /^<hr\s*\/?>\s*$/i
const HR_RE = /^(?:[-*_]{3,}|<hr\s*\/?>)\s*$/i
// Deeper indentation is text, for the closing line too.
const FENCE_RE = /^ {0,3}(`{3,})([^`]*)$/
// Closed fences, and code spans within a paragraph.
const CODE_RE =
  /^[^`\n]*(`{3,})[^`\n]*\n[\s\S]*?\n[ \t>]*\1`*[ \t]*$|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\2(?!`)/gm
const COMPONENT_TAG_RE = /<(\/?)([A-Z][A-Za-z0-9]*)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^"'>])*>/g
const CLOSING_END_RE = /<\/[A-Z][A-Za-z0-9]*\s*>\s*$/
const LIST_ITEM_RE = /^( {0,3})([-*+]|\d{1,9}\.)(\s+)(.*)$/
const QUOTE_PREFIX_RE = /^ {0,3}>\s?/

function isTableStart(lines: string[], i: number) {
  return !!lines[i]?.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1] ?? '')
}

function splitTableRow(line: string) {
  return line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll('\\|', '|'))
}

function renderTable(lines: string[], opts: MarkdownOptions, line: number) {
  const headers = splitTableRow(lines[0])
  const rows = lines.slice(2).map(splitTableRow)
  const head = `<thead><tr>${headers.map((h) => `<th>${inline(h, { ...opts, line })}</th>`).join('')}</tr></thead>`
  const body = rows.length
    ? `<tbody>${rows.map((row, r) => `<tr>${headers.map((_, i) => `<td>${inline(row[i] ?? '', { ...opts, line: line + 2 + r })}</td>`).join('')}</tr>`).join('')}</tbody>`
    : ''
  // Extra cells are not rendered. Their source cannot be included in a visible block.
  return { html: `<table>${head}${body}</table>`, complete: rows.every((row) => row.length <= headers.length) }
}

/**
 * Length of the component tags that open `text`: self-closing and paired tags, and an open or closing tag that
 * `lone` accepts. Other text starting with `<Name` is prose. An open tag must be alone on its line, or `text` must end
 * in a closing tag, as in `<Grid><Card>x</Card>`.
 */
function componentLength(text: string, open: string[] = [], lone: (token: HtmlToken) => boolean = () => true) {
  const tags = throughLastTag(text)
  const endsClosed = CLOSING_END_RE.test(text)
  let end = 0
  for (const token of htmlTokens(tags)) {
    if (token.index < end) continue
    if (!COMPONENT_NAME_RE.test(token.name) || text.slice(end, token.index).trim()) break
    if (token.kind === 'open' && !token.selfClosing) {
      const closes = tags.includes(`</${token.name}`, token.end)
      const close = closes && closingToken(htmlTokens(tags, token.end), token.name)
      if (close) end = close.end
      else if ((endsClosed || /^[ \t]*(?:\n|$)/.test(text.slice(token.end))) && lone(token)) end = token.end
      else break
    } else if (token.kind === 'broken') {
      // An unclosed quote: hand the tag over, so it fails as malformed instead of printing its source.
      if (/^<[A-Z][A-Za-z0-9]*\s[^>]*>$|<\/[A-Z][A-Za-z0-9]*>$/.test(text.trimEnd()) && lone(token)) return text.length
      break
    } else if (token.kind === 'close' && !lone(token)) break
    else end = token.end
  }
  // `<A>one</A> and <B>two</B>` is one block.
  return end && closesTags(text.slice(end), open) ? text.length : end
}

/** Identifies a tag by its line and the characters left on it. Those stay the same when the line's start is cut off. */
function tagPlace(text: string, index: number, line: number) {
  const end = text.indexOf('\n', index)
  return `${line}:${(end < 0 ? text.length : end) - index}`
}

/** The places of the component tags outside code that are self-closing or that a later tag closes. */
function completeTags(lines: string[]) {
  const text = lines.join('\n').replace(CODE_RE, (code) => code.replace(/[^\n]/g, ' '))
  const complete = new Set<string>()
  const open = new Map<string, string[]>()
  let line = 0
  let cursor = 0
  for (const m of throughLastTag(text).matchAll(COMPONENT_TAG_RE)) {
    const [tag, slash, name = ''] = m
    line += text.slice(cursor, m.index).split('\n').length - 1
    cursor = m.index
    if (tag.endsWith('/>')) {
      complete.add(tagPlace(text, m.index, line))
      continue
    }
    const places = open.get(name) ?? []
    open.set(name, places)
    if (!slash) places.push(tagPlace(text, m.index, line))
    else {
      const place = places.pop()
      if (place) complete.add(place)
    }
  }
  return complete
}

/** Whether `text` ends in a component's closing tag and leaves none open. It may close the ones in `open`. */
function closesTags(text: string, open: string[]) {
  if (!CLOSING_END_RE.test(text)) return false
  const names = [...open]
  for (const { kind, name, selfClosing } of htmlTokens(text)) {
    if (!COMPONENT_NAME_RE.test(name) || selfClosing) continue
    if (kind !== 'close') names.push(name)
    else if (names.pop() !== name) return false
  }
  if (names.length > open.length) return false
  open.length = names.length
  return true
}

/** Whether line `i` ends the paragraph above it. `open` names the component tags still open there. */
function interruptsParagraph(lines: string[], i: number, open: string[]) {
  const line = (lines[i] ?? '').replace(/^ {1,3}(?=\S)/, '')
  if (
    /^(?:#{1,6}\s|>)/.test(line) ||
    HTML_HR_RE.test(line) ||
    FENCE_RE.test(line) ||
    LIST_ITEM_RE.test(line) ||
    isTableStart(lines, i)
  )
    return true
  const [tag, close] = line.match(/^<(?:\/([A-Z][A-Za-z0-9]*)\s*>|[A-Z])/) ?? []
  if (close) return open.includes(close)
  // A lone open tag is more likely prose about a component.
  if (!tag || !/\/>\s*$|<\/[^>]*>\s*$/.test(line)) return false
  return componentLength(line, [], (token) => token.kind !== 'open') >= line.trimEnd().length
}

type BlockOptions = MarkdownOptions & { scan?: { components: Map<number, string>; continued: Set<number> } }

/** Inspect block boundaries without rendering inline content or passing markup through.
 * The line numbers include enclosing quotes and lists and start at zero. */
export function scanBlocks(source: string) {
  const scan = { components: new Map<number, string>(), continued: new Set<number>() }
  tokenize(normalizeSource(source).split('\n'), { line: 0, scan })
  return scan
}

/** `interrupts` tells whether an unindented line right after an item's text ends the list. */
function renderList(lines: string[], start: number, opts: BlockOptions, interrupts: (i: number) => boolean) {
  // Another bullet starts another list. Numbers only have to be numbers.
  const kind = (marker = '') => marker.replace(/\d+/, '')
  const first = lines[start]?.match(LIST_ITEM_RE)?.[2]
  const items: Block[][] = []
  let loose = false
  let blank = false
  let i = start
  while (i < lines.length) {
    const item = lines[i]?.match(LIST_ITEM_RE)
    if (!item || kind(item[2]) !== kind(first)) break
    loose ||= blank
    blank = false
    const [, indent = '', marker = '', space = '', text = ''] = item
    // The item's text column. Later lines indented this far belong to the item.
    const column = indent.length + marker.length + (text && /^ {1,4}$/.test(space) ? space.length : 1)
    const body = [text]
    const line = (opts.line ?? 1) + i
    let fence = text.match(FENCE_RE)?.[1]
    let lazy = !fence
    for (i++; i < lines.length; i++) {
      const next = (lines[i] ?? '').replace(/^[ \t]+/, (ws) => ws.replace(/ {0,3}\t/g, '    '))
      const empty = !next.trim()
      if (!empty && next.search(/\S/) < column) {
        if (blank || !lazy || LIST_ITEM_RE.test(next) || HR_RE.test(next.trimStart()) || interrupts(i)) break
        body.push(next)
        continue
      }
      blank = empty
      body.push(next.slice(column))
      // The fence may belong to a list inside this item.
      const marks = next.trimStart().match(FENCE_RE)
      if (!fence) fence = marks?.[1]
      else if (marks && !marks[2]?.trim() && (marks[1] ?? '').length >= fence.length) fence = undefined
      lazy = !fence && !marks
    }
    items.push(tokenize(body, { ...opts, line }, true))
  }
  loose ||= items.some((blocks) => blocks.some((block) => block.spaced))
  const html = items.map(
    (blocks) =>
      `<li>${blocks.map((block) => (block.paragraph && !loose ? block.content.slice(3, -4) : block.content)).join('\n')}</li>`,
  )
  const number = parseInt(first ?? '')
  const tag = Number.isNaN(number) ? 'ul' : 'ol'
  const from = tag === 'ul' || number === 1 ? '' : ` start="${number}"`
  // A blank line after the last item also separates the list from what follows.
  return { content: `<${tag}${from}>${html.join('')}</${tag}>`, end: blank ? i - 1 : i }
}

/**
 * In a list item, the first line is text, code, or a component, so `- 2019. A year` and `- > 90%` keep their
 * characters. `inList` also counts for quotes inside the item.
 */
function tokenize(source: string[], opts: BlockOptions, inItem = false, inList = inItem): Block[] {
  const lines = [...source]
  /** Component tags whose closing tag is in a later block. */
  const open: string[] = []
  let complete: Set<string> | undefined
  const isComplete = (text: string, index: number, line: number) => {
    complete ??= completeTags(source)
    return complete.has(tagPlace(text, index, line))
  }
  /** A tag right after a list item starts a block of its own, unless it is an open tag that nothing closes. */
  const endsList = (i: number) => {
    if (interruptsParagraph(lines, i, open)) return true
    const line = lines[i] ?? ''
    if (!inList && SAFE_HTML_RE.test(line) && !lines[i + 1]?.trim()) return true
    return /^ {0,3}<[A-Z]/.test(line) && isComplete(line, line.indexOf('<'), i)
  }
  const blocks: Block[] = []
  let spaced = false
  let i = 0
  let end = 0
  let start = 0
  let reusable = false
  // A nested item or quote can disqualify its whole block, but has no independent source span.
  const nested: BlockOptions = opts.onBlock
    ? {
        ...opts,
        onBlock(_, lines) {
          if (!lines) reusable = false
        },
      }
    : opts
  const add = (content: string, paragraph = false, ordinary = true) => {
    if (opts.onBlock)
      opts.onBlock(
        content,
        ordinary && reusable && !/<[A-Z]/.test(content) ? { start, end: Math.max(i, start + 1) } : undefined,
      )
    blocks.push({ content, paragraph, spaced: spaced && blocks.length > 0 })
    spaced = false
  }

  while (i < lines.length) {
    const indent = lines[i].match(/^ {0,3}(?=\S)/)?.[0].length ?? 0
    const line = lines[i].slice(indent)
    if (line.trim() === '') {
      spaced = true
      i++
      continue
    }
    const at = { ...nested, line: (opts.line ?? 1) + i }
    // Components can enclose several blocks, or leave just part of a line as prose.
    start = i
    reusable = !open.length && lines[i] === source[i]
    const itemText = inItem && i === 0

    const fence = line.match(FENCE_RE)
    if (fence) {
      const info = fence[2] ?? ''
      const lang = (opts.code?.(info) ?? info).trim().split(/\s/)[0]
      const close = new RegExp(`^ {0,3}\`{${fence[1].length},}\\s*$`)
      const margin = new RegExp(`^ {0,${indent}}`)
      const buf: string[] = []
      i++
      while (i < lines.length && !close.test(lines[i])) {
        buf.push(lines[i].replace(margin, ''))
        i++
      }
      if (i < lines.length) i++
      const langClass = lang ? ` class="lang-${esc(lang)}"` : ''
      const code = buf.join('\n')
      add(`<pre><code${langClass}>${esc(opts.code?.(code) ?? code)}</code></pre>`)
      continue
    }

    const heading = !itemText && line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      if (opts.scan) {
        i++
        continue
      }
      const depth = heading[1].length
      const content = inline(heading[2].trim(), at)
      const id = slugify(stripTags(dropLines(content)))
      add(`<h${depth}${id ? ` id="${id}"` : ''}>${content}</h${depth}>`)
      i++
      continue
    }

    if (!itemText && HR_RE.test(line)) {
      add(line.startsWith('<') ? line : '<hr>')
      i++
      continue
    }

    if (!itemText && line.startsWith('>')) {
      const buf: string[] = []
      while (i < lines.length && QUOTE_PREFIX_RE.test(lines[i])) {
        buf.push(lines[i].replace(QUOTE_PREFIX_RE, ''))
        i++
      }
      add(`<blockquote>${renderLines(buf, at, inList)}</blockquote>`)
      continue
    }

    if (!itemText && isTableStart(lines, i)) {
      const buf = [line, lines[i + 1]]
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        buf.push(lines[i])
        i++
      }
      if (opts.scan) continue
      const table = renderTable(buf, at, at.line)
      add(table.html, false, table.complete)
      continue
    }

    if (!itemText && LIST_ITEM_RE.test(line)) {
      const list = renderList(lines, i, nested, endsList)
      i = list.end
      add(list.content)
      continue
    }

    if (line.startsWith('<')) {
      // Kept for the next component of the same block, so many of them do not each scan to its end.
      const first = end <= i
      if (first) {
        end = i + 1
        while (end < lines.length && lines[end].trim() !== '') end++
      }
      const html = [line, ...lines.slice(i + 1, end)].join('\n')
      // A tag that is a whole unindented block is meant as a tag. Another one with no closing tag, such as
      // `- <Your name>`, is text.
      const strict = inList || indent > 0
      if (!strict && SAFE_HTML_RE.test(html.trim())) {
        add(html, false, false)
        i = end
        continue
      }
      const length = componentLength(html, open, (token) => {
        if (token.kind === 'broken') return !strict
        if (token.kind === 'close') {
          const at = open.lastIndexOf(token.name)
          if (at >= 0) open.length = at
          return at >= 0
        }
        const alone = !strict && first && token.index === 0 && !html.slice(token.end).trim()
        if (!alone && !isComplete(html, token.index, i + lineOf(html, token.index) - 1)) return false
        open.push(token.name)
        return true
      })
      if (length) {
        const rest = html.slice(length)
        const block = rest.trim() ? html.slice(0, length) : html
        if (opts.scan) opts.scan.components.set(at.line, block)
        else {
          assertSafePassthrough(block, at)
          add(block, false, false)
        }
        if (!rest.trim()) i = end
        else {
          // Text after a component is ordinary markdown.
          i += block.split('\n').length - 1
          lines[i] = rest.slice(0, rest.search(/\n|$/))
          if (!lines[i].trim()) i++
        }
        continue
      }
    }

    const buf: string[] = [line]
    i++
    while (i < lines.length && lines[i].trim() !== '' && !interruptsParagraph(lines, i, open)) {
      buf.push(lines[i])
      i++
    }
    if (opts.scan) {
      for (let n = 1; n < buf.length; n++) opts.scan.continued.add(at.line + n)
      continue
    }
    const content = inline(buf.join('\n').trim(), at)
    add(`<p>${line.startsWith('<') ? content : content.replaceAll('\n', ' ')}</p>`, true)
  }
  return blocks
}

function renderLines(lines: string[], opts: BlockOptions, inList = false) {
  return tokenize(lines, opts, false, inList)
    .map((block) => block.content)
    .join('\n')
}

export function render(src: string, opts: MarkdownOptions = {}): string {
  return renderLines(normalizeSource(src).split('\n'), opts)
}

/** Front matter is YAML. Malformed YAML throws with the file line that breaks the block (line 1 is the opening fence). */
export type FrontMatter = { data: Record<string, unknown>; body: string }

export function parseFrontMatter(src: string, file?: string): FrontMatter {
  const text = normalizeSource(src)
  const m = text.match(FRONT_MATTER_RE)
  if (!m) return { data: {}, body: text }
  const block = m[1] ?? ''
  const body = text.slice(m[0].length)
  let parsed: unknown
  try {
    parsed = Bun.YAML.parse(block)
  } catch (err) {
    throw new BuildError(`Invalid front-matter YAML: ${err instanceof Error ? err.message : String(err)}`, {
      file,
      line: yamlErrorLine(block),
      hint: 'Close quoted strings and brackets, quote values containing ": " or "#", and indent nested keys consistently.',
    })
  }
  if (parsed == null) return { data: {}, body }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BuildError('Front matter must be key: value pairs', {
      file,
      line: 2,
      hint: 'Write one key: value per line between the --- fences.',
    })
  }
  return { data: Object.fromEntries(Object.entries(parsed)), body }
}

// Bun's YAML error line is not reliable. The line after the longest prefix that still parses is the error;
// a valid multi-line value before the typo then does not pull the line back. Error path only, so O(lines²) is fine.
export function yamlErrorLine(block: string, firstLine = 2) {
  const lines = block.split('\n')
  for (let n = lines.length - 1; n > 0; n--) {
    try {
      Bun.YAML.parse(lines.slice(0, n).join('\n'))
      return n + firstLine
    } catch {}
  }
  return firstLine
}

export function fmString(data: Record<string, unknown>, key: string): string {
  const v = data[key]
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return ''
}

export function fmStringArray(data: Record<string, unknown>, key: string): string[] {
  const v = data[key]
  if (!v) return []
  if (Array.isArray(v)) return v.map((x) => String(x))
  if (typeof v === 'string') {
    const inner = v.replace(/^\[|\]$/g, '')
    return inner
      .split(',')
      .map((t) => t.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
  }
  return []
}
