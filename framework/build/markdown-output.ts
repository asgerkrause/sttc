import { decodeEntities } from './html'
import { htmlTokens, readAttr } from './tags'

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
const SKIPPED_TAGS = new Set(['head', 'svg', 'template'])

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

type Element = { name: string; attrs: string; children: (Element | string)[]; closed: boolean }

function parse(html: string) {
  const root: Element = { name: '', attrs: '', children: [], closed: true }
  const open = [root]
  let at = 0
  for (const token of htmlTokens(html)) {
    if (token.kind === 'broken') continue
    const parent = open[open.length - 1] ?? root
    const name = token.name.toLowerCase()
    if (token.index > at) parent.children.push(html.slice(at, token.index))
    at = token.end
    if (token.kind === 'open') {
      const element: Element = { name, attrs: token.attrs, children: [], closed: false }
      parent.children.push(element)
      if (!VOID_TAGS.has(name) && !(name === 'svg' && token.attrs.endsWith('/'))) open.push(element)
    } else if (token.kind === 'close') {
      const depth = open.findLastIndex((element) => element.name === name)
      const element = open[depth]
      if (element) {
        element.closed = true
        open.length = depth
      } else if (BLOCK_TAGS.has(name)) parent.children.push('\n')
    }
  }
  root.children.push(html.slice(at))
  return root
}

/** The outermost descendants with one of these names, in order. */
function find(element: Element, ...names: string[]): Element[] {
  return element.children.flatMap((child) => {
    if (typeof child === 'string') return []
    return names.includes(child.name) ? [child] : find(child, ...names)
  })
}

// Whitespace that the final cleanup must not touch travels as control characters, which HTML text cannot hold.
function keep(value: string) {
  return value.replaceAll(' ', '\0').replaceAll('\t', '\x01').replaceAll('\n', '\x02')
}

function restore(value: string) {
  return value.replaceAll('\0', ' ').replaceAll('\x01', '\t').replaceAll('\x02', '\n')
}

function text(value: string) {
  return value.replace(/[ \t]+/g, ' ').trim()
}

/** Headings and table cells hold one line. */
function line(value: string) {
  return text(restore(value).replace(/[ \t\r\n]+/g, ' '))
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
  const rows = find(element, 'tr')
    .map((row) => find(row, 'th', 'td').map((cell) => tableCell(renderAll(cell, rank))))
    .filter((row) => row.length)
  if (!rows.length) return ''
  const width = Math.max(...rows.map((row) => row.length))
  const normalized = rows.map((row) => [...row, ...Array(width - row.length).fill('')])
  const header = normalized[0]
  return `\n| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n${normalized
    .slice(1)
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n')}\n`
}

/** Entities decode once, on the whole document, so an encoded pipe is escaped here too. */
function tableCell(value: string) {
  return line(value).replace(/\||&(?:#0*124|#x0*7c|vert|verbar|VerticalLine);/gi, '\\|')
}

function list(element: Element, rank: number, nested: boolean) {
  const items = find(element, 'li').map((item, index) => {
    const marker = element.name === 'ol' ? `${index + 1}. ` : '- '
    // Every line of a nested list starts with a kept space; it lines up with this item's text.
    const body = renderAll(item, rank + 1, true)
      .replace(/\s*\n(?=\0)/g, '\n')
      .replaceAll('\n\0', `\n${keep(' '.repeat(marker.length))}`)
    return `${marker}${text(body)}`
  })
  const lines = `\n${items.join('\n')}\n`
  return nested ? lines.replace(/\n(?=.)(?!```)/g, '\n\0') : lines
}

function render(element: Element, limit: number, inList: boolean): string {
  const { name, attrs } = element
  if (SKIPPED_TAGS.has(name)) return ''
  if (name === 'pre') return pre(element)
  const rank = RANK.get(name) ?? FLOW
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
  return element.children.map((child) => (typeof child === 'string' ? child : render(child, limit, inList))).join('')
}

/** Conservative, deterministic rendered-HTML to Markdown for agent-readable route alternates. */
export function htmlToMarkdown(html: string) {
  return restore(
    decodeEntities(renderAll(parse(html), FLOW))
      .replace(/\u00a0/g, ' ')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
}
