import type { PostBody } from './compose'
import { decodeEntities } from './html'
import { htmlTokens, readAttr, readAttrs, type HtmlToken } from './tags'

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'details',
  'div',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'main',
  'nav',
  'p',
  'section',
  'ul',
])
/** Tags that end a word when their content is joined into one item, cell, or label. */
const BREAK_TAGS = new Set([
  ...BLOCK_TAGS,
  ...'blockquote br caption dd dl dt h1 h2 h3 h4 h5 h6 hr legend li ol summary table td th tr'.split(' '),
])
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
])
const ENDS_PARAGRAPH = new Set([
  ...BLOCK_TAGS,
  ...'blockquote dd dialog dl dt h1 h2 h3 h4 h5 h6 hgroup hr li menu ol pre search table'.split(' '),
])

function omitted(name: string, attrs: string) {
  if (name === 'head' || name === 'svg' || name === 'template') return true
  if (name === 'dialog' && readAttr(attrs, 'open') === undefined) return true
  if (!attrs) return false
  if (readAttr(attrs, 'data-snz-no-markdown') !== undefined) return true
  const hidden = readAttr(attrs, 'hidden')
  return hidden !== undefined && decodeEntities(hidden).toLowerCase() !== 'until-found'
}

/** An element keeps its Markdown only inside elements of a higher rank; elsewhere it is plain text. */
const RANK = new Map(
  [
    ['code'],
    ['img'],
    ['a'],
    ['strong', 'b'],
    ['em', 'i'],
    ['table'],
    ['ul', 'ol'],
    ['li', 'dt', 'dd'],
    ['summary'],
    ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  ].flatMap((names, rank) => names.map((name) => [name, rank] as const)),
)
const FLOW = RANK.size

/** `closed` is false for a tag without content of its own: self-closed, or never closed. It formats nothing. */
type Element = { name: string; attrs: string; children: (Element | string)[]; closed: boolean }

/** A new section can end both a row and its section. Never cross into an enclosing table. */
const TABLE_SECTIONS = ['thead', 'tbody', 'tfoot']
const TABLE_PARTS = ['caption', 'colgroup', ...TABLE_SECTIONS]
const IMPLIED_END = new Map(
  [
    { ends: ['li'], within: ['ul', 'ol', 'menu'] },
    { ends: ['dt', 'dd'], within: ['dl'] },
    { ends: ['td', 'th'], within: ['tr', 'table'] },
    { starts: ['tr'], ends: ['tr', 'caption', 'colgroup'], within: [...TABLE_SECTIONS, 'table'] },
    { starts: TABLE_PARTS, ends: ['tr', ...TABLE_PARTS], within: ['table'] },
    { ends: ['rt', 'rp'], within: ['ruby'] },
    { ends: ['option'], within: ['select', 'optgroup', 'datalist'] },
    { starts: ['optgroup', 'hr'], ends: ['option', 'optgroup'], within: ['select', 'datalist'] },
  ].flatMap(({ starts, ends, within }) =>
    (starts ?? ends).map((name) => [name, { ends, scope: new Set([...within, 'template']) }] as const),
  ),
)

// A value that ends inside a tag: a component printed quotes of its own there, as in `srcdoc="<b class="x">W</b>"`.
const CUT_VALUE_RE = /<[a-z][^<>]*=\s*$/i
const MARKUP = `<(?:[^a-z/]|/?[a-z](?:[^"'<>]|"[^"]*"|'[^']*')*>)`
const MARKUP_VALUE = `"(?:[^"<]|${MARKUP})*"|'(?:[^'<]|${MARKUP})*'`
const MARKUP_VALUE_RE = new RegExp(MARKUP_VALUE, 'gi')
const MARKUP_TAG_RE = new RegExp(`(?:[^"'>]|${MARKUP_VALUE})*>`, 'iy')

/** The attributes and end of a tag. Markup in an attribute stays part of it, also when its quotes cut the value short. */
function readTag(html: string, { kind, name, attrs, index, end }: HtmlToken) {
  if (kind !== 'open' || !attrs.includes('<')) return { attrs, end }
  if (![...readAttrs(attrs)].some(([, value]) => CUT_VALUE_RE.test(value))) return { attrs, end }
  MARKUP_TAG_RE.lastIndex = index + 1 + name.length
  const tag = MARKUP_TAG_RE.exec(html)?.[0]
  if (!tag) return { attrs, end }
  return {
    // Keep the offsets of later attributes when blanking a markup value.
    attrs: tag
      .slice(0, -1)
      .replace(MARKUP_VALUE_RE, (value) => (value.includes('<') ? '""'.padEnd(value.length) : value)),
    end: MARKUP_TAG_RE.lastIndex,
  }
}

type PostSelection = { copies: PostBody['copies']; visible?: PostBody['copies'][number]; convert: boolean }

// The attribute grammar from tags.ts with capture offsets. Equal values in title or data-alt
// cannot establish which part of the first alt belongs to the post.
const IMAGE_ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/dg

function imageAltRange(attrs: string) {
  if (!readAttr(attrs, 'src')) return
  for (const match of attrs.matchAll(IMAGE_ATTR_RE)) {
    if (match[1].toLowerCase() === 'alt') return match.indices?.[2] ?? match.indices?.[3] ?? match.indices?.[4]
  }
}

function parse(html: string, post?: PostSelection) {
  const root: Element = { name: '', attrs: '', children: [], closed: true }
  const open = [root]
  const kept = post && new Set<Element>()
  let copy = 0
  // Keep parsing omitted subtrees for matching and implied end tags, without collecting their content.
  let omittedDepth = 0
  let at = 0
  const add = (child: Element | string, index: number) => {
    if (omittedDepth) return
    let parent = open[open.length - 1] ?? root
    if (post && kept) {
      // Parse the whole template for visibility, but collect only the first visible copy.
      while (post.copies[copy]?.end <= index) copy++
      const span = post.copies[copy]
      if (!span || (post.visible && post.visible !== span)) return
      if (typeof child === 'string') {
        child = child.slice(Math.max(0, span.start - index), span.end - index)
        if (!child || (!post.visible && !child.trim())) return
        // In a text element like textarea, the rendered tags themselves are visible examples.
        if (child.includes('<') && !kept.has(parent)) post.convert = true
      } else if (index < span.start) {
        // A template image can put the post in its alt. Select just the overlapping text,
        // without the template's prefix or URL. Code and preformatted text omit images.
        if (child.name !== 'img' || span.start >= at) return
        if (open.some(({ name }) => name === 'code' || name === 'pre')) return
        const alt = imageAltRange(child.attrs)
        if (alt) {
          add(child.attrs.slice(...alt), index + 1 + child.name.length + alt[0])
          if (post.visible) post.convert = true
        }
        return
      } else kept.add(child)
      // The first visible node may follow a hidden prefix, even when the template opened the hidden element.
      if (!post.visible && (span.convert || html.slice(span.start, index).trim())) post.convert = true
      post.visible = span
      if (!kept.has(parent)) parent = root
    }
    parent.children.push(child)
  }
  /** Ends the element at `depth`. What an unclosed element inside it held becomes content of the ended one. */
  const end = (depth: number) => {
    let target = open[depth] ?? root
    target.closed = true
    if (kept && !kept.has(target)) target = root
    for (let i = depth + 1; i < open.length; i++) {
      const element = open[i] ?? root
      element.closed = IMPLIED_END.has(element.name)
      if (element.closed) target = element
      else for (const child of element.children.splice(0)) target.children.push(child)
    }
    open.length = depth
    if (depth <= omittedDepth) omittedDepth = 0
  }
  for (const token of htmlTokens(html)) {
    if (token.kind === 'broken' || token.index < at) continue
    const name = token.name.toLowerCase()
    if (token.index > at) add(html.slice(at, token.index), at)
    const { attrs, end: tagEnd } = readTag(html, token)
    at = tagEnd
    if (token.kind === 'open') {
      // A paragraph may omit its end tag before another block.
      if (
        omittedDepth &&
        omittedDepth === open.length - 1 &&
        open[omittedDepth]?.name === 'p' &&
        ENDS_PARAGRAPH.has(name)
      )
        end(omittedDepth)
      const implied = IMPLIED_END.get(name)
      if (implied) {
        for (let depth = open.length - 1; depth > 0; depth--) {
          const ancestor = open[depth]?.name ?? ''
          if (implied.scope.has(ancestor)) break
          if (implied.ends.includes(ancestor)) end(depth)
        }
      }
      const empty = VOID_TAGS.has(name)
      const element: Element = { name, attrs, children: [], closed: empty }
      if (!omittedDepth && omitted(name, attrs)) {
        if (post?.visible && token.index < post.visible.end) post.convert = true
        if (!empty && !token.selfClosing) omittedDepth = open.length
      } else add(element, token.index)
      if (!empty && !token.selfClosing) open.push(element)
    } else if (token.kind === 'close') {
      let depth = open.length - 1
      while (depth && open[depth]?.name !== name) depth--
      if (depth) end(depth)
      else if (BLOCK_TAGS.has(name)) add('\n', token.index)
    } else if (post?.visible && token.index < post.visible.end) post.convert = true
  }
  add(html.slice(at), at)
  end(0)
  return root
}

/** The outermost descendants with one of these names, in order. */
function find(element: Element, names: string[], found: Element[] = []) {
  for (const child of element.children) {
    if (typeof child === 'string') continue
    if (names.includes(child.name)) found.push(child)
    else find(child, names, found)
  }
  return found
}

// Whitespace that the final cleanup must not touch travels as control characters, which HTML text cannot hold.
function keep(value: string) {
  return value.replaceAll(' ', '\0').replaceAll('\t', '\x01').replaceAll('\n', '\x02')
}

function restore(value: string) {
  return value.replaceAll('\0', ' ').replaceAll('\x01', '\t').replaceAll('\x02', '\n')
}

function text(value: string) {
  return value.replace(/[ \t]{2,}|\t/g, ' ').trim()
}

/** Headings and table cells hold one line. */
function line(value: string) {
  return text(restore(value).replace(/[\t\r\n]+/g, ' '))
}

function preText(element: Element): string {
  return element.children
    .map((child) => {
      if (typeof child === 'string') return child
      if (child.name === 'br') return '\n'
      return BLOCK_TAGS.has(child.name) ? `\n${preText(child)}\n` : preText(child)
    })
    .join('')
}

function pre(element: Element) {
  const body = preText(element)
    .replace(/^(?:[ \t\r]*\n)+/, '')
    .trimEnd()
  return `\n\`\`\`${keep(`\n${body}\n`)}\`\`\`\n`
}

function table(element: Element, rank: number) {
  const parts = find(element, ['caption', 'tr'])
  const captions = parts
    .filter((part) => part.name === 'caption')
    .map((caption) => `\n${renderAll(caption, FLOW)}\n`)
    .join('')
  const rows = parts
    .filter((part) => part.name === 'tr')
    .map((row) => find(row, ['th', 'td']).map((cell) => tableCell(renderAll(cell, rank))))
    .filter((row) => row.length)
  if (!rows.length) return captions
  const width = Math.max(...rows.map((row) => row.length))
  const normalized = rows.map((row) => [...row, ...Array(width - row.length).fill('')])
  const header = normalized[0]
  return `${captions}\n| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n${normalized
    .slice(1)
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n')}\n`
}

/** Escapes each pipe that has no backslash of its own, encoded ones included. The whole document decodes entities later. */
function tableCell(value: string) {
  return decodeEntities(line(value))
    .replace(/(?<!\\)((?:\\\\)*)\|/g, '$1\\|')
    .replaceAll('&', '&amp;')
}

function list(element: Element, rank: number, nested: boolean) {
  const start = readAttr(element.attrs, 'start') ?? ''
  const first = /^\d+$/.test(start) ? Number(start) : 1
  const items = find(element, ['li']).map((item, index) => {
    const marker = element.name === 'ol' ? `${first + index}. ` : '- '
    // Every line of a nested list starts with a kept space; it lines up with this item's text.
    const body = text(renderAll(item, rank + 1, true))
    return marker + (body.includes('\n\0') ? body.replace(/\s*\n\0/g, `\n${'\0'.repeat(marker.length)}`) : body)
  })
  const lines = `\n${items.join('\n')}\n`
  return nested ? lines.replace(/\n(?=.)(?!```)/g, '\n\0') : lines
}

function render(element: Element, limit: number, inList: boolean): string {
  const { name, attrs } = element
  if (name === 'pre' && element.closed) return pre(element)
  const rank = element.closed ? (RANK.get(name) ?? FLOW) : FLOW
  if (rank < limit) {
    if (name === 'table') return table(element, rank)
    if (name === 'ul' || name === 'ol') return list(element, rank, inList)
    if (name === 'img') {
      const src = readAttr(attrs, 'src')
      return src ? `![${readAttr(attrs, 'alt') ?? ''}](${src})` : ''
    }
    const inner = renderAll(element, rank)
    if (name === 'code') return `\`${text(inner)}\``
    if (name === 'a') {
      const label = text(inner)
      const url = readAttr(attrs, 'href')
      return label && url ? `[${label}](${url})` : label
    }
    if (name === 'strong' || name === 'b') return `**${text(inner)}**`
    if (name === 'em' || name === 'i') return `*${text(inner)}*`
    if (name === 'dt') return `\n**${text(inner)}**\n`
    if (name === 'dd') return `${text(inner)}\n`
    if (name === 'summary') return `\n### ${line(inner)}\n`
    if (name !== 'li') return `\n${'#'.repeat(Number(name.slice(1)))} ${line(inner)}\n`
  }
  const inner = renderAll(element, limit, inList)
  if (limit < FLOW) return BREAK_TAGS.has(name) ? ` ${inner} ` : inner
  if (name === 'br') return '\n'
  if (name === 'hr') return '\n---\n'
  if (!BLOCK_TAGS.has(name)) return inner
  return `\n${inner}${element.closed ? '\n' : ''}`
}

function renderAll(element: Element, limit: number, inList = false) {
  let out = ''
  for (const child of element.children) out += typeof child === 'string' ? child : render(child, limit, inList)
  return out
}

/** Locate the first discoverable copy, even when the template repeats the body in different slots. */
export function feedMarkdown({ html, copies }: PostBody, source: string) {
  if (!copies.length) return ''
  const post: PostSelection = { copies, convert: false }
  const body = parse(html, post)
  if (!post.visible) return ''
  return post.convert ? markdown(body) : source
}

/** Conservative, deterministic rendered-HTML to Markdown for agent-readable route alternates. */
export function htmlToMarkdown(html: string) {
  return markdown(parse(html))
}

function markdown(root: Element) {
  return restore(
    decodeEntities(renderAll(root, FLOW))
      .replace(/\u00a0/g, ' ')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
}
