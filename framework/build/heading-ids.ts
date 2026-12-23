// Assign stable heading ids on composed route HTML.

import { BuildError } from './errors'
import { slugify, stripTags } from './markdown'
import { htmlTokens, readAttr, type HtmlToken } from './tags'

// Headings, and what their text or place depends on. Comments have no name.
const RELEVANT_NAME_RE = /^(?:|svg|script|style|h[1-6])$/i

export function ensureHeadingIds(html: string, fileHint: string): string {
  const used = new Set<string>()
  const tokens: HtmlToken[] = []
  let end = 0
  for (const token of htmlTokens(html, 0, RELEVANT_NAME_RE)) {
    // What looks like a component in an attribute, such as <H2>, comes after its tag.
    if (token.index < end) continue
    end = token.end
    // stripTags ends a tag at its first `>`, so the loop below takes out a tag with one in an attribute.
    if (RELEVANT_NAME_RE.test(token.name) || token.attrs.includes('>')) tokens.push(token)
  }
  let out = ''
  let cursor = 0
  let svgDepth = 0

  for (const [i, token] of tokens.entries()) {
    const name = token.name.toLowerCase()
    if (name === 'svg' && token.kind === 'open' && !token.selfClosing) svgDepth++
    else if (name === 'svg' && token.kind === 'close') svgDepth = Math.max(0, svgDepth - 1)
    if (svgDepth || token.kind !== 'open' || !/^h[1-6]$/.test(name)) continue

    let id = readAttr(token.attrs, 'id')
    if (id === undefined) {
      let text = ''
      let at = token.end
      let next = tokens[i + 1]
      for (let j = i + 1; next && !(next.kind === 'close' && next.name.toLowerCase() === name); next = tokens[++j]) {
        if (next.kind !== 'comment' && next.kind !== 'raw' && !next.attrs.includes('>')) continue
        text += html.slice(at, next.index)
        at = next.end
      }
      if (!next) continue
      text += html.slice(at, next.index)
      id = slugify(stripTags(text))
      if (id) {
        out += `${html.slice(cursor, token.end - 1)} id="${id}">`
        cursor = token.end
      }
    }
    if (id) claimId(id, used, fileHint)
  }
  return out + html.slice(cursor)
}

function claimId(id: string, used: Set<string>, fileHint: string) {
  if (used.has(id)) {
    throw new BuildError(`Duplicate heading id "${id}"`, {
      file: fileHint,
      hint: fileHint.endsWith('.md')
        ? 'Reword one of the colliding headings. Markdown takes the id from the heading text.'
        : 'Set an explicit unique id on one of the colliding headings.',
    })
  }
  used.add(id)
}
