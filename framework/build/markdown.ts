// Markdown renderer v2: small, safe, dependency-free.
// Covers CMS/site authoring needs: headings with ids, paragraphs, lists, tables,
// links/images, code fences, blockquotes, hr, emphasis, and controlled inline HTML.

import { BuildError, lineOf } from './errors'

const ESC = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
])
const FRONT_MATTER_RE = /^---\n([\s\S]*?)\n---\n?/
const SAFE_COMPONENT_RE =
  /^(?:<\/?[A-Z][A-Za-z0-9]*(?:\s[^>]*)?>|<[A-Z][A-Za-z0-9]*(?:\s[^>]*)?>[\s\S]*<\/[A-Z][A-Za-z0-9]*>)\s*$/
const SAFE_HTML_RE = /^<\/?(?:br|hr|sup|sub|small|mark|kbd|abbr|cite|span)\s*\/?>\s*$/i

export type MarkdownOptions = {
  file?: string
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

function assertSafeUrl(raw: string, file: string | undefined, source: string, offset: number) {
  if (isSafeUrl(raw)) return
  throw new BuildError(`Unsafe markdown URL "${raw}"`, {
    file,
    line: file ? lineOf(source, offset) : undefined,
    hint: 'Use http(s), mailto, tel, #anchors, or site-relative paths. javascript: and unsafe data: URLs are blocked.',
  })
}

function assertNoUnsafeHtml(src: string, opts: MarkdownOptions) {
  const unsafeNames = new Set([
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
  for (const match of src.matchAll(/<\s*\/?\s*([A-Za-z][A-Za-z0-9]*)\b/g)) {
    const tag = match[1]
    if (!tag) continue
    const lower = tag.toLowerCase()
    if (!unsafeNames.has(lower)) continue
    const looksLikeComponent = /^[A-Z][A-Za-z0-9]*$/.test(tag) && tag !== tag.toUpperCase()
    if (looksLikeComponent) continue
    throw new BuildError(`Unsafe <${lower}> tag in markdown`, {
      file: opts.file,
      line: opts.file && match.index != null ? lineOf(src, match.index) : undefined,
      hint: `Remove <${tag}> from markdown. Use PascalCase components for interactive or styled behavior.`,
    })
  }
}

const HELD_RE = /\0(\d+)\0/g
const INLINE_RE = /`([^`\n]+)`|!?\[|\]/g
// The target may stand in `<...>`. A double-quoted title may hold quotes, but no parenthesis after one, so it never
// runs into the next link.
const LINK_TAIL_RE =
  /\(\s*(?:&lt;((?:(?!&[lg]t;)[^\n])+)&gt;|(?!&lt;)([^)\s]+))(?:\s+(?:&quot;((?:(?!&quot;).)*(?:&quot;(?:(?!&quot;)[^()\n])*)*)&quot;|'([^'\n]*)'|\(([^()\n]*)\)))?\s*\)/y

/**
 * Escapes once and reads left to right, so nothing inside code, a URL, or a title is read as markup. Finished
 * code, links, and images are held aside, so emphasis never rewrites them.
 */
function inline(src: string, opts: MarkdownOptions, fullSource: string): string {
  const text = esc(src.replaceAll('\0', '\ufffd'))
  const held: string[] = []
  const hold = (html: string) => `\0${held.push(html) - 1}\0`
  const restore = (s: string): string => s.replace(HELD_RE, (_, index) => restore(held[Number(index)] ?? ''))
  const parts: string[] = []
  const openers: { part: number; index: number; image: boolean; active: boolean }[] = []
  let cursor = 0

  INLINE_RE.lastIndex = 0
  for (let m = INLINE_RE.exec(text); m; m = INLINE_RE.exec(text)) {
    const [mark, code] = m
    parts.push(text.slice(cursor, m.index))
    cursor = m.index + mark.length
    if (code) {
      parts.push(hold(`<code>${code}</code>`))
      continue
    }
    if (mark.endsWith('[')) {
      openers.push({ part: parts.push(mark), index: m.index, image: mark === '![', active: true })
      continue
    }
    const opener = openers.pop()
    const label = opener && text.slice(opener.index + (opener.image ? 2 : 1), m.index)
    LINK_TAIL_RE.lastIndex = cursor
    const tail = opener?.active && (label || opener.image) ? LINK_TAIL_RE.exec(text) : null
    const [whole = '', angled, plain = '', ...titles] = tail ?? []
    const url = angled?.replaceAll(' ', '%20') ?? plain
    // Text such as `list[0](call(a, "b"))` only looks like a link, so anything but `[label](url)` needs a safe URL.
    const simple = whole === `(${plain})` && !label?.includes(']')
    if (!opener || !tail || (!simple && !isSafeUrl(url))) {
      parts.push(mark)
      continue
    }
    const title = titles.find(Boolean)
    INLINE_RE.lastIndex = cursor += whole.length
    assertSafeUrl(url, opts.file, fullSource, opener.index)
    const inner = parts
      .splice(opener.part - 1)
      .slice(1)
      .join('')
    const titleAttr = title ? ` title="${title}"` : ''
    if (opener.image) {
      parts.push(hold(`<img src="${url}" alt="${label}"${titleAttr} loading="lazy">`))
      continue
    }
    parts.push(hold(`<a href="${url}"${titleAttr}>${emphasis(inner)}</a>`))
    // A link holds no other link, so brackets still open around it are text.
    for (let i = openers.length - 1; i >= 0 && openers[i]?.active; i--) {
      if (!openers[i].image) openers[i].active = false
    }
  }
  return restore(emphasis(parts.join('') + text.slice(cursor)))
}

function emphasis(text: string) {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>')
}

type Block = {
  kind: 'heading' | 'p' | 'ul' | 'ol' | 'pre' | 'quote' | 'hr' | 'html' | 'table'
  content: string
}

function isTableStart(lines: string[], i: number) {
  return !!lines[i]?.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1] ?? '')
}

function splitTableRow(line: string) {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim())
}

function renderTable(lines: string[], opts: MarkdownOptions, fullSource: string) {
  const headers = splitTableRow(lines[0])
  const rows = lines.slice(2).map(splitTableRow)
  const head = `<thead><tr>${headers.map((h) => `<th>${inline(h, opts, fullSource)}</th>`).join('')}</tr></thead>`
  const body = rows.length
    ? `<tbody>${rows.map((row) => `<tr>${headers.map((_, i) => `<td>${inline(row[i] ?? '', opts, fullSource)}</td>`).join('')}</tr>`).join('')}</tbody>`
    : ''
  return `<table>${head}${body}</table>`
}

function tokenize(src: string, opts: MarkdownOptions): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '') {
      i++
      continue
    }

    const fence = line.match(/^```([\w-]*)\s*$/)
    if (fence) {
      const lang = fence[1]
      const buf: string[] = []
      i++
      while (i < lines.length && !lines[i].match(/^```\s*$/)) {
        buf.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const langClass = lang ? ` class="lang-${esc(lang)}"` : ''
      blocks.push({ kind: 'pre', content: `<pre><code${langClass}>${esc(buf.join('\n'))}</code></pre>` })
      continue
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      const depth = heading[1].length
      const content = inline(heading[2].trim(), opts, src)
      blocks.push({ kind: 'heading', content: `<h${depth} id="${slugify(stripTags(content))}">${content}</h${depth}>` })
      i++
      continue
    }

    if (/^[-*_]{3,}\s*$/.test(line)) {
      blocks.push({ kind: 'hr', content: '<hr>' })
      i++
      continue
    }

    if (/^>\s?/.test(line)) {
      const buf: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ kind: 'quote', content: `<blockquote>${render(buf.join('\n'), opts)}</blockquote>` })
      continue
    }

    if (isTableStart(lines, i)) {
      const buf = [lines[i], lines[i + 1]]
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        buf.push(lines[i])
        i++
      }
      blocks.push({ kind: 'table', content: renderTable(buf, opts, src) })
      continue
    }

    const ulMatch = line.match(/^[-*+]\s+(.*)$/)
    const olMatch = line.match(/^(\d+)\.\s+(.*)$/)
    if (ulMatch || olMatch) {
      const isOl = !!olMatch
      const buf: string[] = []
      while (i < lines.length) {
        const m = isOl ? lines[i].match(/^(\d+)\.\s+(.*)$/) : lines[i].match(/^[-*+]\s+(.*)$/)
        if (!m) break
        buf.push(`<li>${inline((isOl ? m[2] : m[1]).trim(), opts, src)}</li>`)
        i++
      }
      const tag = isOl ? 'ol' : 'ul'
      blocks.push({ kind: isOl ? 'ol' : 'ul', content: `<${tag}>${buf.join('')}</${tag}>` })
      continue
    }

    if (line.startsWith('<')) {
      const buf: string[] = [line]
      i++
      while (i < lines.length && lines[i].trim() !== '') {
        buf.push(lines[i])
        i++
      }
      const html = buf.join('\n')
      if (!SAFE_COMPONENT_RE.test(html.trim()) && !SAFE_HTML_RE.test(html.trim())) {
        blocks.push({ kind: 'p', content: `<p>${inline(html, opts, src)}</p>` })
      } else {
        blocks.push({ kind: 'html', content: html })
      }
      continue
    }

    const buf: string[] = [line]
    i++
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,6}\s|>|[-*+]\s|\d+\.\s|```)/.test(lines[i]) &&
      !isTableStart(lines, i)
    ) {
      buf.push(lines[i])
      i++
    }
    blocks.push({ kind: 'p', content: `<p>${inline(buf.join(' ').trim(), opts, src)}</p>` })
  }
  return blocks
}

export function render(src: string, opts: MarkdownOptions = {}): string {
  assertNoUnsafeHtml(src, opts)
  return tokenize(src, opts)
    .map((b) => b.content)
    .join('\n')
}

/** Front matter is YAML. Malformed YAML throws with the file line that breaks the block (line 1 is the opening fence). */
export type FrontMatter = { data: Record<string, unknown>; body: string }

export function parseFrontMatter(src: string, file?: string): FrontMatter {
  const m = src.match(FRONT_MATTER_RE)
  if (!m) return { data: {}, body: src }
  const block = m[1] ?? ''
  const body = src.slice(m[0].length)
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
function yamlErrorLine(block: string) {
  const lines = block.split('\n')
  for (let n = lines.length - 1; n > 0; n--) {
    try {
      Bun.YAML.parse(lines.slice(0, n).join('\n'))
      return n + 2
    } catch {}
  }
  return 2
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
