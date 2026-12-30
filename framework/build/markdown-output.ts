import type { PostBlock, PostBody } from './compose'
import { decodeEntities, sliceHtmlText } from './html'
import { escapeNativeExamples, normalizeSource, scanBlocks } from './markdown'
import { slotMark } from './marks'
import { documentTokens, htmlTokens, readAttr, readAttrs, type HtmlToken } from './tags'

// Keep code characters intact until we know their final Markdown context.
const CODE_SPAN = slotMark(0)
const CODE_ANGLE = slotMark(1)
const CODE_PIPE = slotMark(2)
const BLOCK_FENCE = '```\x02'

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'dialog',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'hgroup',
  'li',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'search',
  'section',
  'ul',
])
/** Tags that end a word when their content is joined into one item, cell, or label. */
const BREAK_TAGS = new Set([
  ...BLOCK_TAGS,
  ...'br caption dd dt h1 h2 h3 h4 h5 h6 hr legend summary table td th tr'.split(' '),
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
const ENDS_PARAGRAPH = new Set([...BLOCK_TAGS, ...'dd dt h1 h2 h3 h4 h5 h6 hr pre table'.split(' ')])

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
    ['ul', 'ol', 'menu'],
    ['dt', 'dd'],
    ['summary'],
    ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  ].flatMap((names, rank) => names.map((name) => [name, rank] as const)),
)
const FLOW = RANK.size

/** `closed` is false for a tag without content of its own: self-closed, or never closed. It formats nothing. */
type Element = {
  name: string
  attrs: string
  children: (Element | string)[]
  closed: boolean
  copy?: PostCopy
  original?: PostBlock
  postAlt?: string
  omittedContent?: boolean
}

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

type PostCopy = PostBody['copies'][number] & {
  started?: boolean
  preformatted?: 'code' | 'separator'
  output: string
  visible?: boolean
  chunks: (PostBlock | string)[]
}

// The attribute grammar from tags.ts with capture offsets. Equal values in title or data-alt
// cannot establish which part of the first alt belongs to the post.
const IMAGE_ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/dg

function imageAltRange(attrs: string) {
  for (const match of attrs.matchAll(IMAGE_ATTR_RE)) {
    if (match[1].toLowerCase() === 'alt') return match.indices?.[2] ?? match.indices?.[3] ?? match.indices?.[4]
  }
}

function parse(html: string, copies?: PostCopy[], tokens: Iterable<HtmlToken> = htmlTokens(html)) {
  const root: Element = { name: '', attrs: '', children: [], closed: true }
  const open = [root]
  let current = 0
  // Keep parsing omitted subtrees for matching and implied end tags, without collecting their content.
  let omittedDepth = 0
  let at = 0
  // Body ranges are disjoint and ordered, even when several share a text token.
  const nextCopy = (index: number) => {
    if (!copies) return
    while (copies[current]?.end <= index) current++
    return copies[current]
  }
  const omissions = copies?.flatMap((copy) => copy.omissions ?? [])
  let omission = 0
  const omit = () => {
    // Only rendered text can establish visibility inside a wrapper with omissions.
    // Other code wrappers can deliberately demonstrate whitespace alone.
    for (const parent of open) {
      if (parent.name === 'code' || parent.name === 'pre') parent.omittedContent = true
    }
  }
  const omitAt = (index: number) => {
    const copy = nextCopy(index)
    if (!copy || index < copy.start) return
    copy.convert = true
    omit()
  }
  // An unclosed post tag must never take in the next copy or template markup.
  const attach = (parent: Element, node: Element, index: number, copy?: PostCopy) => {
    if (copy) {
      // The first node can follow a hidden prefix, even when the template opened the hidden element.
      if (!copy.started && html.slice(copy.start, index).trim()) copy.convert = true
      copy.started = true
      node.copy = copy
      if (!parent.copy && node.name) node.original = copy.originals?.get(index)
    }
    const target = parent.copy && parent.copy !== copy ? root : parent
    target.children.push(node)
  }
  const add = (child: Element | string, index: number, image?: Element) => {
    if (omittedDepth) return
    const parent = open[open.length - 1] ?? root
    if (!copies) {
      parent.children.push(child)
      return
    }
    let copy = nextCopy(index)
    if (typeof child !== 'string') {
      // Retain template structure for Markdown visibility, never its surrounding text.
      if (copy && index < copy.start && copy.start < at && child.name === 'img') {
        const alt = imageAltRange(child.attrs)
        if (alt) add(child.attrs.slice(...alt), index + 1 + child.name.length + alt[0], child)
      }
      attach(parent, child, index, copy && copy.start <= index ? copy : undefined)
      return
    }
    const end = index + child.length
    while (copy && copy.start < end) {
      const part = sliceHtmlText(child, Math.max(0, copy.start - index), copy.end - index)
      // Leading indentation can be its own text node. Only nonblank output establishes visibility.
      if (
        part &&
        (copy.started ||
          decodeEntities(part).trim() ||
          (!image && open.some((node) => node.name === 'pre' || node.name === 'code')))
      ) {
        if (image) {
          // Keep the post's text in the alt only if the image itself survives conversion.
          image.copy = copy
          image.postAlt = part
          copy.convert = true
          return
        }
        if (parent.copy === copy) parent.children.push(part)
        else {
          // Text in a template belongs to its own copy. In textarea even the tags are literal.
          if (part.includes('<')) copy.convert = true
          attach(parent, { name: '', attrs: '', children: [part], closed: true }, index, copy)
        }
      }
      if (copy.end >= end) break
      copy = nextCopy(copy.end)
    }
  }
  /** Ends the element at `depth`. What an unclosed element inside it held becomes content of the ended one. */
  const end = (depth: number) => {
    let target = open[depth] ?? root
    target.closed = true
    for (let i = depth + 1; i < open.length; i++) {
      const element = open[i] ?? root
      element.closed = IMPLIED_END.has(element.name)
      if (element.closed || element.copy !== target.copy) target = element
      else for (const child of element.children.splice(0)) target.children.push(child)
    }
    open.length = depth
    if (depth <= omittedDepth) omittedDepth = 0
  }
  for (const token of tokens) {
    if (token.kind === 'broken' || token.index < at) continue
    const name = token.name.toLowerCase()
    if (token.index > at) add(html.slice(at, token.index), at)
    // A skipped input leaves no tag. Visit it before closing its surrounding wrapper.
    while (omissions && omissions[omission] <= token.index) {
      // A raw slot can carry a gap into an attribute, outside the wrapper’s text.
      if (omissions[omission] >= at) omit()
      omission++
    }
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
        omitAt(token.index)
        if (!empty && !token.selfClosing) omittedDepth = open.length
      } else add(element, token.index)
      if (!empty && !token.selfClosing) open.push(element)
    } else if (token.kind === 'close') {
      let depth = open.length - 1
      while (depth && open[depth]?.name !== name) depth--
      if (depth) end(depth)
      else if (BLOCK_TAGS.has(name)) add('\n', token.index)
    } else omitAt(token.index)
  }
  add(html.slice(at), at)
  const excluded = omittedDepth > 0
  end(0)
  return { root, excluded }
}

/** The shell prefix ends immediately inside the main that receives the route. */
export function shellExcludesMarkdown(before: string) {
  return parse(before, undefined, documentTokens(htmlTokens(before))).excluded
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
  return value.replaceAll(' ', '\0').replaceAll('\t', '\x01').replaceAll('\n', '\x02').replaceAll('\u00a0', '\x03')
}

function restore(value: string) {
  return value
    .replaceAll(CODE_PIPE, '|')
    .replaceAll('\0', ' ')
    .replaceAll('\x01', '\t')
    .replaceAll('\x02', '\n')
    .replaceAll('\x03', '\u00a0')
}

function text(value: string) {
  return value.replace(/[ \t]{2,}|\t/g, ' ').trim()
}

/** Headings and table cells hold one line. */
function line(value: string) {
  return text(value.replaceAll('\x02', '\n').replace(/[\t\r\n]+/g, ' '))
}

/** Keep encoded spaces through formatting. Quote literal ampersands and terminate references
 * within each leaf so joining text across omitted tags cannot create or extend a reference. */
function renderedText(element: Element, value: string, prose = true) {
  // Quote literal inline punctuation before adding Markdown delimiters around it.
  const literal = prose && element.copy && !element.copy.plain
  const raw = (part: string) => (literal ? escapeProse(part) : part).replaceAll('&', '&amp;')
  let out = ''
  let from = 0
  const decoded = decodeEntities(value, (start, end, character) => {
    out += raw(value.slice(from, start))
    const quoted = literal ? escapeProse(character) : character
    if (quoted !== character) out += quoted
    else out += value.slice(start, end) + (value[end - 1] === ';' ? '' : ';')
    from = end
  })
  if (element.copy && !element.copy.visible && decoded.trim()) element.copy.visible = true
  return out + raw(value.slice(from))
}

function escapeProse(value: string) {
  return value.replace(/[\\`[\]*_]/g, '\\$&')
}

function decodeCode(value: string) {
  return decodeEntities(value).replace(/\r\n?/g, '\n')
}

/** Read encoded indentation and ticks without letting the final decode interpret literal references. */
function codeText(value: string, copy?: PostCopy) {
  const code = decodeCode(value).replaceAll('&', '&amp;')
  return copy ? code.replaceAll('<', CODE_ANGLE) : code
}

/** Collect a formatted subtree once, where ownership changes from template to post. */
function formatted(parent: Element, child: Element, value: string) {
  if (child.copy && child.copy !== parent.copy) child.copy.output += value
  return value
}

function preText(element: Element, parent?: Element): string {
  if (element.name === 'br') return '\n'
  let body = renderAll(element, null)
  if (parent && element.copy && !parent.copy) {
    // Preserve authored newlines separately from the outer block breaks added below.
    element.copy.preformatted = !element.name && body.endsWith('\n') ? 'separator' : 'code'
    body = body.replaceAll('\n', '&#10;')
  }
  return BREAK_TAGS.has(element.name) ? `\n${body}\n` : body
}

function backticks(code: string, minimum: number) {
  let length = minimum
  for (const run of code.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1)
  return '`'.repeat(length)
}

function pre(element: Element) {
  const body = codeText(preText(element).replace(/^\n+|\n+$/g, ''), element.copy)
  if (element.copy && body && !element.omittedContent) element.copy.visible = true
  return '\n' + keep(fenced(body)) + '\n'
}

function fenced(body: string) {
  const fence = backticks(body, 3)
  return `${fence}\n${body}\n${fence}`
}

function table(element: Element, rank: number) {
  const parts = find(element, ['caption', 'tr'])
  const captions = parts
    .filter((part) => part.name === 'caption')
    .map((caption) => formatted(element, caption, `\n${renderAll(caption, FLOW)}\n`))
    .join('')
  // The template can supply the table, or even the row. Group only the post's cells
  // before calculating column widths, so template headings and columns stay out.
  const copies = new Map<PostCopy, string[][]>()
  const rows = parts
    .filter((part) => part.name === 'tr')
    .map((row) => {
      let previous: PostCopy | undefined
      return find(row, ['th', 'td']).map((cell) => {
        const value = renderAll(cell, rank)
        const { copy } = cell
        if (copy && copy !== element.copy) {
          const group = copies.get(copy) ?? []
          if (previous !== copy) group.push([])
          group[group.length - 1].push(value)
          copies.set(copy, group)
        }
        previous = copy
        return value
      })
    })
    .filter((row) => row.length)
  for (const [copy, group] of copies) {
    // A lone cell needs no table supplied by the template.
    copy.output += tableRows(group, true)
  }
  return captions + tableRows(rows)
}

function tableRows(rows: string[][], partial = false) {
  if (!rows.length) return ''
  const single = rows.length === 1 && rows[0].length === 1
  if (single && rows[0][0].includes(BLOCK_FENCE)) return rows[0][0]
  if (single && partial) return '\n' + line(rows[0][0]) + '\n'
  // Extract blocks before escaping the cell's pipes. Number the examples in reading order.
  const examples: string[] = []
  const extract = (block: string) => {
    if (!block.includes(BLOCK_FENCE)) return block
    const label = 'Code ' + (examples.length + 1)
    examples.push('\n' + label + '\n' + block + '\n')
    return label
  }
  const width = Math.max(...rows.map((row) => row.length))
  const cell = (value: string) => {
    const inline = value.split('\n').map(extract).join('\n')
    // Only multi-column tables consume pipe escapes when Markdown is read back.
    const escaped = tableCell(inline)
    return width > 1 ? escaped.replaceAll(CODE_PIPE, '\\|') : escaped
  }
  const normalized = rows.map((row) => [...row.map(cell), ...Array(width - row.length).fill('')])
  const header = normalized[0]
  return `\n| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n${normalized
    .slice(1)
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n')}\n${examples.join('')}`
}

/** Escape encoded pipes too, then protect literal ampersands from the document's final decode. */
function tableCell(value: string) {
  return decodeEntities(line(value))
    .replace(/(?<!\\)((?:\\\\)*)\|/g, '$1\\|')
    .replaceAll('&', '&amp;')
}

function list(element: Element, rank: number, nested: boolean) {
  // Keep loose content beside items without counting it toward ordered list numbers.
  // A template's post text arrives in an anonymous node. Whitespace alone never separates items.
  const children = element.children.filter((child) =>
    typeof child === 'string'
      ? decodeEntities(child).trim()
      : child.name || decodeEntities(child.children.join('')).trim(),
  )
  const direct = children.some((child) => typeof child !== 'string' && child.name === 'li')
  if (!direct && (element.name === 'menu' || children.some((child) => typeof child === 'string' || !child.name)))
    return `\n${renderAll(element, FLOW, nested)}\n`
  const entries = direct ? children : find(element, ['li'])
  const start = readAttr(element.attrs, 'start') ?? ''
  let number = /^\d+$/.test(start) ? Number(start) : 1
  const items = entries.map((item, index) => {
    if (typeof item === 'string') return renderedText(element, item)
    if (item.name !== 'li') return formatted(element, item, render(item, FLOW, nested) + '\n').trimEnd()
    const marker = element.name === 'ol' ? `${number++}. ` : '- '
    // Every line of a nested list starts with a kept space; it lines up with this item's text.
    const body = text(renderAll(item, rank + 1, true))
    const indent = '\0'.repeat(marker.length)
    const sublist = body.includes('\n\0')
    let continuation = sublist ? body.replace(/\s*\n\0(?!\0)|\n\0/g, '\n' + indent) : body
    // A block fence starts the item, follows a paragraph or belongs to a nested item.
    // Add each enclosing marker's width to the content and the closing fence.
    if (
      body.includes('\x02') &&
      (sublist || body.startsWith('```') || body.includes('\n\n```') || (item.copy && body.includes(BLOCK_FENCE)))
    ) {
      // Only loose items wrap their prose in paragraphs. Don't introduce a blank line in tight ones.
      if (!sublist && !item.children.some((child) => typeof child !== 'string' && child.name === 'p'))
        continuation = continuation.replace(/\n{2,}/g, '\n')
      continuation = continuation.replace(/\n[ \t]*(?=[^\s\0])/g, '\n' + indent).replaceAll('\x02', '\x02' + indent)
    }
    const line = marker + continuation
    if (item.copy && item.copy !== element.copy) {
      // A single item needs no template marker. Keep the actual numbering between sibling items.
      const neighbor = (other: Element | string | undefined) =>
        typeof other !== 'string' && other?.name === 'li' && other.copy === item.copy
      const multiple = neighbor(entries[index - 1]) || neighbor(entries[index + 1])
      item.copy.output += (multiple ? line : body) + '\n'
    }
    return line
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
    if (name === 'menu' && inList) return ` ${renderAll(element, limit, inList)} `
    if (name === 'ul' || name === 'ol' || name === 'menu') return list(element, rank, inList)
    if (name === 'img') {
      const src = readAttr(attrs, 'src')
      if (!src) return ''
      const alt = renderedText(element, element.postAlt ?? readAttr(attrs, 'alt') ?? '')
      if (element.postAlt !== undefined) return alt
      if (element.copy) element.copy.visible = true
      return `![${alt}](${renderedText(element, src, false)})`
    }
    const inner = renderAll(element, rank)
    if (name === 'code') {
      const code = codeText(inner, element.copy)
      if (element.copy && code && !element.omittedContent) element.copy.visible = true
      if (code.includes('\n')) {
        // Inline containers cannot reliably hold a multiline span. Emit the
        // block before a heading, link, list or table can flatten its lines.
        if (limit < FLOW) return '\n\n' + keep(fenced(code)) + '\n'
        if (element.copy) return CODE_SPAN + keep(code) + CODE_SPAN
      }
      return keep(codeSpan(code)).replaceAll('|', CODE_PIPE)
    }
    // A block fence cannot open or close inside inline delimiters. Keep its link separately.
    if (inner.includes(BLOCK_FENCE)) {
      if ((name === 'summary' || name.startsWith('h')) && !inner.trimStart().startsWith('```')) {
        const depth = name === 'summary' ? 3 : Number(name[1])
        return `\n${'#'.repeat(depth)} ${inner}\n`
      }
      const url = name === 'a' && readAttr(attrs, 'href')
      return url ? `${inner.trimEnd()}\n[${url}](${url})\n` : inner
    }
    if (name === 'a') {
      const label = text(inner)
      const url = readAttr(attrs, 'href')
      if (!label || !url) return label
      // An encoded blank label still emits a link destination.
      if (element.copy) element.copy.visible = true
      return `[${label}](${url})`
    }
    if (name === 'strong' || name === 'b') return `**${text(inner)}**`
    if (name === 'em' || name === 'i') return `*${text(inner)}*`
    if (name === 'dt') return `\n**${text(inner)}**\n`
    if (name === 'dd') return `${text(inner)}\n`
    if (name === 'summary') return `\n### ${line(inner)}\n`
    return `\n${'#'.repeat(Number(name.slice(1)))} ${line(inner)}\n`
  }
  const inner = renderAll(element, limit, inList)
  if (name === 'br' && (limit === FLOW || limit === RANK.get('code'))) return '\n'
  if (limit < FLOW) return BREAK_TAGS.has(name) ? ` ${inner} ` : inner
  if (name === 'hr') return renderedText(element, '\n---\n')
  if (!(element.closed ? BREAK_TAGS : BLOCK_TAGS).has(name)) return inner
  return `\n${inner}${element.closed ? '\n' : ''}`
}

/** A null rank reads preformatted text, without inline Markdown. */
function renderAll(element: Element, limit: number | null, inList = false) {
  let out = ''
  for (const child of element.children) {
    if (typeof child === 'string') out += renderedText(element, child, limit !== null && limit !== RANK.get('code'))
    else {
      // Collect template-wrapped code before inline formatting pads block boundaries with spaces.
      const templateCode = limit === RANK.get('code') && child.copy && !element.copy
      const value = limit === null || templateCode ? preText(child, element) : render(child, limit, inList)
      const { copy, original } = child
      if (limit === FLOW && !inList && copy?.convert && original && child.closed && value.trim()) {
        const before = generated(copy)
        if (before) copy.chunks.push(before)
        copy.chunks.push(original)
        copy.output = ''
        out += value
      } else out += formatted(element, child, value)
    }
  }
  return out
}

function codeSpan(code: string) {
  const ticks = backticks(code, 1)
  // Separate touching runs. Multi-tick spans also strip one space from paired edges.
  const pad = ticks.length > 1 && (/^`|`$/.test(code) || (code.startsWith(' ') && code.endsWith(' '))) ? ' ' : ''
  return ticks + pad + code + pad + ticks
}

// A template supplies the code delimiters. Decode the whole post together so a
// CRLF split across elements stays one break and prose trimming never touches indentation.
function copyText(copy: PostCopy, output = copy.output) {
  return copy.preformatted ? decodeCode(output.replace(/^\n+|\n+$/g, '')) : markdown(output)
}

/** Escape native tags only in converted prose, leaving code and source blocks intact. */
function generated(copy: PostCopy) {
  const value = copyText(copy)
  const escaped = escapeNativeExamples(value)
  if (copy.preformatted && value.includes('<') && (escaped !== value || scanBlocks(value).markup.size)) {
    // Protect the whole example from prose escaping and component expansion.
    // The fence supplies its own closing newline after the last visible block.
    return fenced(copy.preformatted === 'separator' ? copyText(copy, copy.output.replace(/&#10;$/, '')) : value)
  }
  return escaped.replaceAll(CODE_ANGLE, '<')
}

function markup(html: string) {
  return Array.from(htmlTokens(html), ({ index, end }) => html.slice(index, end)).join('\n')
}

/** Recheck the complete feed as Markdown. An omission can leave a tag alone on a
 * line, pair it with a later closer, or move part of an inline span outside a quote. */
function literalExamples(content: string) {
  if (!content.includes('<') && !content.includes(CODE_SPAN)) return content
  const parts = content.split(CODE_SPAN)
  let text = parts.map((part, i) => (i % 2 ? codeSpan(part) : part)).join('')
  let scan = scanBlocks(text)
  if (parts.length > 1) {
    // A blank line or block can interrupt the span. Separate its fence from adjacent prose.
    let line = 0
    let blocks = ''
    for (const [i, part] of parts.entries()) {
      const start = line
      line += part.split('\n').length - 1
      if (!(i % 2)) {
        blocks += part
        continue
      }
      let end = start
      while (end < line && scan.continued.has(end + 1)) end++
      if (end === line) blocks += codeSpan(part)
      else {
        blocks = blocks.replace(/[ \t]+$/, '')
        if (blocks && !blocks.endsWith('\n')) blocks += '\n'
        blocks += fenced(part)
        if (i < parts.length - 2 || parts[i + 1]) blocks += '\n'
      }
    }
    if (text !== blocks) {
      text = blocks
      scan = scanBlocks(text)
    }
  }
  // Escaping an outer call can reveal another block in its body.
  while (scan.markup.size) {
    const lines = text.split('\n')
    for (const index of scan.markup) lines[index] = lines[index].replace('<', '\\<')
    const next = lines.join('\n')
    if (next === text) break
    text = next
    scan = scanBlocks(text)
  }
  return text
}

/** Keep the author's separators only across uninterrupted runs of visible Markdown. */
function joinBlocks(chunks: PostCopy['chunks'], lines: string[], tail = '') {
  let out = ''
  let end: number | undefined
  for (const chunk of chunks) {
    const gap =
      end !== undefined && typeof chunk !== 'string' && chunk.start >= end ? lines.slice(end, chunk.start) : undefined
    if (out) out += gap && gap.every((line) => !line.trim()) ? '\n' + gap.map((line) => line + '\n').join('') : '\n\n'
    out += typeof chunk === 'string' ? chunk : lines.slice(chunk.start, chunk.end).join('\n')
    end = typeof chunk === 'string' ? undefined : chunk.end
  }
  return tail ? out + '\n\n' + tail : out
}

/** A template attribute prints the post HTML as text. Keep that spelling for plain
 * paragraphs. Restore formatting only from complete blocks or exact passthroughs.
 * A partial block can have unprinted source, such as a surplus table cell. */
function escapedMarkdown(printed: string, original: PostBody['original'], source: string, rendered: boolean) {
  if (!printed || printed !== markdown(original.map((block) => block.html).join('\n'))) return
  const lines = normalizeSource(source).split('\n')
  const chunks: PostCopy['chunks'] = []
  let restoreSource = false
  for (const block of original) {
    const raw = lines.slice(block.start, block.end).join('\n')
    const displayed = decodeEntities(block.html)
    if (block.ordinary) {
      // A preview alone displays the HTML itself. Keep that text unless its
      // punctuation would be read as inline Markdown in the feed.
      restoreSource ||= displayed !== `<p>${raw}</p>` && (rendered || escapeProse(displayed) !== displayed)
      chunks.push(block)
    } else if (raw === block.html) {
      restoreSource ||= markup(displayed) !== markup(raw)
      chunks.push(block)
    } else {
      restoreSource = true
      chunks.push(escapeNativeExamples(escapeProse(markdown(block.html))))
    }
  }
  return restoreSource ? joinBlocks(chunks, lines) : printed
}

/** Parse and render together with the template once. Only a copy that emits content can win. */
export function feedMarkdown({ original, html, copies }: PostBody, source: string) {
  if (!copies.length) return ''
  const bodies: PostCopy[] = copies.map((copy) => ({ ...copy, output: '', chunks: [] }))
  renderAll(parse(html, bodies).root, FLOW)
  for (const copy of bodies) {
    if (!copy.visible) continue
    if (copy.plain && !copy.chunks.length) {
      const printed = escapedMarkdown(
        copyText(copy),
        original,
        source,
        bodies.some((body) => !body.plain && body.visible),
      )
      if (printed) return printed
    }
    const tail = generated(copy)
    const content = copy.chunks.length ? joinBlocks(copy.chunks, normalizeSource(source).split('\n'), tail) : tail
    if (content) return copy.convert ? literalExamples(content) : source
  }
  return ''
}

/** Conservative, deterministic rendered-HTML to Markdown for agent-readable route alternates. */
export function htmlToMarkdown(html: string) {
  return markdown(renderAll(parse(html).root, FLOW))
}

function markdown(output: string) {
  return restore(
    decodeEntities(output)
      .replace(/\u00a0/g, ' ')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
}
