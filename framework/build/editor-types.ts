import { basename } from 'path'
import { parseInlineSchema } from './component-meta'
import { editorData } from './editor-data'
import { buildErrorAt, BuildError, diagnostic, jsonResult } from './errors'
import { extractInlineScripts } from './extract-js'
import { loadSiteConfig } from './site-config'
import { htmlTokens, readAttr } from './tags'
import { extractTemplateData } from './template-data'

const outputs = ['.snz/template-types.d.ts', '.snz/html-custom-data.json']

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
    else if (typeof value !== 'object') {
      const kind = typeof value
      types.add(kind === 'function' || kind === 'symbol' || kind === 'bigint' ? 'string' : kind)
    }
  }
  return [...types].join(' | ') || 'unknown'
}

// Only explore the first mismatch, with at most two edits including adjacent swaps.
function withinEdits(a: string, b: string, budget: number): boolean {
  if (!budget) return a === b
  if (Math.abs(a.length - b.length) > budget) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  if (i === a.length || i === b.length) return true
  const left = a.slice(i + 1)
  const right = b.slice(i + 1)
  return (
    withinEdits(left, right, budget - 1) ||
    withinEdits(left, b.slice(i), budget - 1) ||
    withinEdits(a.slice(i), right, budget - 1) ||
    (a[i] === right[0] && b[i] === left[0] && withinEdits(left.slice(1), right.slice(1), budget - 1))
  )
}

function checkPaths(
  source: string,
  file: string,
  context: Map<string, unknown[]>,
  warn: (warning: BuildError) => void,
) {
  const template = file.startsWith('src/templates/')
  const scopes = [context]
  function resolve(path: string, index: number) {
    const [root, ...parts] = path.split('.')
    const scope = scopes[scopes.length - 1]
    if (scope.has(path)) return scope.get(path) ?? []
    if (template && root === 'site' && parts.length && !scope.has(root)) {
      throw buildErrorAt(`No site configuration for "${path}" in content templates`, source, index, {
        file,
        hint: 'No record declares "site". If it is optional, use a distinct field name. For global site data, move the lookup into a component.',
      })
    }
    let values = scope.get(root) ?? []
    for (const [i, part] of parts.entries()) {
      const members = fields(values.filter(record))
      const found = members.find((member) => member.key === part)
      if (!found) {
        // Short keys need a closer match. Missing optional fields can resemble a typo.
        const oneEdit = members.find(({ key }) => withinEdits(part, key, 1))
        const nearest = oneEdit ?? (part.length >= 5 && members.find(({ key }) => withinEdits(part, key, 2)))
        if (nearest) {
          parts[i] = nearest.key
          const diagnostic = buildErrorAt(`Unknown template path "${path}"`, source, index, {
            file,
            hint: `Did you mean "${[root, ...parts].join('.')}"?`,
          })
          // A single edit changing two positions is an adjacent transposition.
          if (
            oneEdit &&
            part.length === oneEdit.key.length &&
            [...part].filter((letter, j) => letter !== oneEdit.key[j]).length === 2
          )
            throw diagnostic
          warn(diagnostic)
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
    if (
      template &&
      token.kind === 'raw' &&
      token.name.toLowerCase() === 'script' &&
      readAttr(token.attrs, 'data-snz') !== undefined &&
      readAttr(token.attrs, 'type')?.toLowerCase() === 'application/json'
    ) {
      throw buildErrorAt('Content templates do not load data-snz scripts', source, token.index, {
        file,
        hint: 'Supply data in the record or move the script into a component.',
      })
    }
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

export async function generateEditorTypes(onWarning?: (warning: BuildError) => void) {
  const projectRoot = process.cwd()
  const site = await loadSiteConfig('src/site.json')
  // Both are valid site fields even when the project only supplies one.
  const siteFields = { author: site.author, authors: site.authors, ...site }
  const { templates: content, draftSiteTemplates } = await editorData(projectRoot)
  const warnings: BuildError[] = []
  const tags = []
  const attrs = []
  const templates = []
  const files = ['src/components/*.html', 'src/pages/**/*.html', 'src/templates/**/*.html', 'src/shell.html'].flatMap(
    (pattern) => [...new Bun.Glob(pattern).scanSync(projectRoot)],
  )
  for (const file of files.sort()) {
    const source = await Bun.file(file).text()
    const template = file.startsWith('src/templates/')
    const { data, html } = template
      ? { data: {}, html: source }
      : await extractTemplateData(source, { file, projectRoot })
    const rows = content.get(file) ?? [data]
    const context = new Map<string, unknown[]>()
    if (!template) context.set('site', [siteFields])
    // No observations to check. A published field below takes precedence over this empty scope.
    else if (!content.has(file) || draftSiteTemplates.has(file)) context.set('site', [])
    for (const { key, values } of fields(rows)) context.set(key, values)
    if (file.startsWith('src/components/')) {
      const { schema } = parseInlineSchema(contractSource(source, html), file)
      const name = basename(file, '.html')
      const entries = Object.entries(schema.attrs ?? {})
      tags.push({
        name,
        description: schema.description,
        attributes: entries.map(([name, attr]) => ({
          name,
          description: attr.required ? ('Required. ' + (attr.description ?? '')).trim() : attr.description,
          values: attr.enum?.map((name) => ({ name })),
        })),
      })
      const inputs = entries.map(([key, attr]) => {
        context.delete(key)
        const type = attr.enum?.map((value) => JSON.stringify(value)).join(' | ') || 'string'
        return `${JSON.stringify(key)}${attr.required ? '' : '?'}: ${type}`
      })
      attrs.push(`  ${JSON.stringify(name)}: { ${inputs.join('; ')} }`)
    }
    checkPaths(source, file, context, (warning) => {
      warnings.push(warning)
      onWarning?.(warning)
    })
    templates.push(`  ${JSON.stringify(file)}: ${typeOf(rows)}`)
  }
  await Bun.write(
    outputs[0],
    `export type ComponentAttrs = {\n${attrs.join('\n')}\n}\nexport type Site = ${typeOf([site])}\nexport type TemplateData = {\n${templates.join('\n')}\n}\n`,
  )
  await Bun.write(outputs[1], JSON.stringify({ version: 1.1, tags }, null, 2) + '\n')
  return { warnings }
}

if (import.meta.main) {
  const sendJson = process.argv.includes('--json') && process.send
  const warnings: BuildError[] = []
  try {
    await generateEditorTypes((warning) => {
      if (sendJson) warnings.push(warning)
      else console.warn(warning.toPretty().replace(/^BuildError:/, 'Warning:'))
    })
    if (sendJson) sendJson(jsonResult('types', [], warnings, undefined, outputs))
    else process.send?.('Generated ' + outputs.join(' and '))
  } catch (error) {
    if (sendJson) sendJson(jsonResult('types', [diagnostic(error)], warnings))
    else if (error instanceof BuildError) console.error(error.toPretty())
    else throw error
    process.exitCode = 1
  }
}
