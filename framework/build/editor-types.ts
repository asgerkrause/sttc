import { basename } from 'path'
import { parseInlineSchema } from './component-meta'
import { buildErrorAt, BuildError } from './errors'
import { extractInlineScripts } from './extract-js'
import { loadSiteConfig } from './site-config'
import { htmlTokens } from './tags'
import { extractTemplateData } from './template-data'

// Keep all observations at a path. A missing property in one row makes it optional.
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fields(rows: Record<string, unknown>[]) {
  const keys = new Set(rows.flatMap((row) => Object.keys(row)))
  return [...keys].sort().map((key) => {
    const present = rows.filter((row) => Object.hasOwn(row, key))
    return { key, optional: present.length < rows.length, values: present.map((row) => row[key]) }
  })
}

function typeOf(values: unknown[]): string {
  const types = new Set<string>()
  const rows = values.filter(record)
  if (rows.length) {
    const members = fields(rows).map(
      ({ key, optional, values }) => `${JSON.stringify(key)}${optional ? '?' : ''}: ${typeOf(values)}`,
    )
    types.add(`{ ${members.join('; ')} }`)
  }
  const arrays = values.filter(Array.isArray)
  if (arrays.length) types.add(`Array<${typeOf(arrays.flat())}>`)
  for (const value of values) {
    if (value === null) types.add('null')
    else if (typeof value !== 'object') types.add(typeof value)
  }
  return [...types].join(' | ') || 'unknown'
}

// Accept one edit or an adjacent transposition. Singular and plural fields can coexist.
function nearMiss(a: string, b: string): boolean {
  if (a.length > b.length) return nearMiss(b, a)
  if (b.length - a.length > 1 || b === a + 's') return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1)
  return (
    a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
  )
}

function checkPaths(source: string, file: string, context: Map<string, unknown[]>) {
  const scopes = [context]
  function resolve(path: string, index: number) {
    const [root, ...parts] = path.split('.')
    const scope = scopes[scopes.length - 1]
    if (scope.has(path)) return scope.get(path) ?? []
    let values = scope.get(root) ?? []
    for (const [i, part] of parts.entries()) {
      const members = fields(values.filter(record))
      const found = members.find((member) => member.key === part)
      if (!found) {
        // An optional field can be absent from every example. Report only close spellings.
        const nearest = members.find(({ key }) => nearMiss(part, key))?.key
        if (nearest) {
          parts[i] = nearest
          throw buildErrorAt(`Unknown template path "${path}"`, source, index, {
            file,
            hint: `Did you mean "${[root, ...parts].join('.')}"?`,
          })
        }
        return []
      }
      values = found.values
    }
    return values
  }

  // Keep the original offsets even across multiline JSON blocks and source comments.
  let cursor = 0
  let markup = ''
  for (const token of htmlTokens(source)) {
    if (token.kind !== 'raw' && token.kind !== 'comment') continue
    markup += source.slice(cursor, token.index) + ' '.repeat(token.end - token.index)
    cursor = token.end
  }
  markup += source.slice(cursor)
  const paths =
    /\{#each\s+([\w$.]+)(?:\s+sort\s+([^}]+?))?\s+as\s+([\w$]+)(?:\s*,\s*([\w$]+))?\s*\}|\{\/each\}|\{(?:\{|#if|:else\s+if)\s*([\w$.-]+)/g
  for (const match of markup.matchAll(paths)) {
    const [token, list, sort, alias, index, path] = match
    if (list) {
      const rows = resolve(list, match.index).filter(Array.isArray).flat()
      const scope = new Map(scopes[scopes.length - 1])
      scope.set(alias, rows)
      if (index) scope.set(index, [0])
      scopes.push(scope)
      if (sort) {
        for (const key of sort.matchAll(/[\w$.]+(?=\s+(?:asc|desc))/g)) {
          resolve(`${alias}.${key[0]}`, match.index + token.indexOf(sort) + key.index)
        }
      }
    } else if (token === '{/each}') {
      if (scopes.length > 1) scopes.pop()
    } else if (path.includes('.')) resolve(path, match.index + token.lastIndexOf(path))
  }
}

// Removing scripts can shift the contract. Keep its original line for schema errors.
function contractSource(source: string, html: string) {
  const { html: markup } = extractInlineScripts(html)
  if (markup.startsWith('<!--')) {
    for (const token of htmlTokens(source)) {
      if (token.kind === 'comment') return source.slice(0, token.index).replace(/[^\n]/g, ' ') + markup
    }
  }
  return markup
}

async function generate() {
  const projectRoot = process.cwd()
  const site = await loadSiteConfig('src/site.json')
  // Both are valid site fields even when the project only supplies one.
  const siteFields = { author: site.author, authors: site.authors, ...site }
  const attrs = []
  const templates = []
  const files = ['src/components/*.html', 'src/pages/**/*.html', 'src/shell.html'].flatMap((pattern) => [
    ...new Bun.Glob(pattern).scanSync(projectRoot),
  ])
  for (const file of files.sort()) {
    const source = await Bun.file(file).text()
    const { data, html } = await extractTemplateData(source, { file, projectRoot })
    const context = new Map<string, unknown[]>(
      Object.entries({ site: siteFields, ...data }).map(([key, value]) => [key, [value]]),
    )
    if (file.startsWith('src/components/')) {
      const { schema } = parseInlineSchema(contractSource(source, html), file)
      const inputs = Object.entries(schema.attrs ?? {}).map(([key, attr]) => {
        context.delete(key)
        const type = attr.enum?.map((value) => JSON.stringify(value)).join(' | ') || 'string'
        return `${JSON.stringify(key)}${attr.required ? '' : '?'}: ${type}`
      })
      attrs.push(`  ${JSON.stringify(basename(file, '.html'))}: { ${inputs.join('; ')} }`)
    }
    checkPaths(source, file, context)
    templates.push(`  ${JSON.stringify(file)}: ${typeOf([data])}`)
  }
  await Bun.write(
    '.snz/template-types.d.ts',
    `export type ComponentAttrs = {\n${attrs.join('\n')}\n}\nexport type Site = ${typeOf([site])}\nexport type TemplateData = {\n${templates.join('\n')}\n}\n`,
  )
}

if (import.meta.main) {
  try {
    await generate()
  } catch (error) {
    if (!(error instanceof BuildError)) throw error
    console.error(error.toPretty())
    process.exitCode = 1
  }
}
