import { join } from 'path'
import type { CollectionLoader } from '../../types/collections'
import { BuildError, lineOf } from '../errors'
import { parseFrontMatter, FRONT_MATTER_RE, yamlErrorLine } from '../markdown'

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function fieldLine(raw: string, field: string, file: string) {
  const markdown = file.endsWith('.md')
  const text = markdown ? (raw.match(FRONT_MATTER_RE)?.[1] ?? '') : raw
  const offset = markdown ? 1 : 0
  if (/^\s*(?:---\s+)?\{/.test(text)) {
    // Flow mappings can put several keys on one line. Skip nested mappings and quoted punctuation.
    let depth = 0
    for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[{}[\]]|[\w-]+/g)) {
      const value = token[0]
      if (value === '{' || value === '[') depth++
      else if (value === '}' || value === ']') depth--
      else if (
        depth === 1 &&
        (value === field || value === JSON.stringify(field) || value === `'${field}'`) &&
        /^\s*:/.test(text.slice(token.index + value.length))
      )
        return offset + lineOf(text, token.index)
    }
    return 1
  }
  const indent = text.match(/^ *(?=[^\s#])/m)?.[0] ?? ''
  const key = RegExp.escape(field)
  const match = new RegExp(`^${indent}("${key}"|'${key}'|${key})[ \\t]*:`, 'm').exec(text)
  return match ? offset + lineOf(text, match.index) : 1
}

export function readRecord(raw: string, file: string) {
  if (file.endsWith('.md')) return parseFrontMatter(raw, file)
  let data: unknown
  try {
    data = file.endsWith('.json') ? JSON.parse(raw) : Bun.YAML.parse(raw)
  } catch (error) {
    throw new BuildError('Invalid collection record', {
      file,
      line: file.endsWith('.json') ? 1 : yamlErrorLine(raw, 1),
      cause: error,
      hint: error instanceof Error ? error.message : 'Check the record syntax.',
    })
  }
  if (!isRecord(data))
    throw new BuildError('Expected one record per file', {
      file,
      line: 1,
      hint: 'Use a mapping of field names to values.',
    })
  if (data.body !== undefined && typeof data.body !== 'string') {
    throw new BuildError('Expected Markdown text in body', {
      file,
      line: fieldLine(raw, 'body', file),
      hint: 'Write body as a string.',
    })
  }
  if (data.draft !== undefined && typeof data.draft !== 'boolean') {
    throw new BuildError('Expected a boolean draft', {
      file,
      line: fieldLine(raw, 'draft', file),
      hint: 'Use true or false.',
    })
  }
  return { data, body: data.body ?? '' }
}

export async function collectionLoader(src: string, name: string): Promise<CollectionLoader> {
  const file = `collections/${name}.ts`
  try {
    const path = join(src, file)
    const revision = Bun.hash(await Bun.file(path).text())
    const loader: unknown = (await import(`${path}?${revision}`)).default
    if (typeof loader === 'function') return (context) => loader(context)
  } catch (error) {
    throw new BuildError('Cannot load collection loader', { file: 'src/' + file, hint: String(error), cause: error })
  }
  throw new BuildError('Missing collection loader', { file: 'src/' + file, hint: 'Export a default function.' })
}

type Entry = {
  file: string
  raw: string
  data: Record<string, unknown>
  name: string
  loader: CollectionLoader
  pending?: boolean
  result?: Record<string, unknown>
}

/** A fresh index for every build. Resolve forward references on demand and validate each target once. */
export function collectionIndex(
  validate: (data: Record<string, unknown>, file: string, raw: string) => void,
  onReference?: (file: string, target: string) => void,
) {
  const entries = new Map<string, Entry>()
  function resolve(entry: Entry): Record<string, unknown> {
    if (entry.result) return entry.result
    const { file, raw, data } = entry
    function invalid(field: string, message: string): never {
      throw new BuildError(`${field}: ${message}`, {
        file,
        line: fieldLine(raw, field, file),
        hint: `Check "${field}" in ${file}.`,
      })
    }
    entry.pending = true
    try {
      const fields: unknown = entry.loader({
        data,
        invalid,
        reference(field, collection) {
          const slug = data[field]
          const target =
            typeof slug === 'string' && !collection.includes('/') ? entries.get(`${collection}/${slug}`) : undefined
          if (!target) return invalid(field, `Unknown reference to ${collection}: ${JSON.stringify(slug)}`)
          if (target.pending) return invalid(field, `Circular reference to ${target.file}`)
          onReference?.(file, target.file)
          return resolve(target)
        },
        select(field, rows) {
          const indices = data[field]
          if (!Array.isArray(rows)) return invalid(field, 'Expected a list of source rows')
          if (!Array.isArray(indices) || !indices.length || new Set(indices).size !== indices.length)
            return invalid(field, 'Select one or more distinct row indices')
          return indices.map((index) => {
            if (!Number.isSafeInteger(index) || index < 0 || index >= rows.length)
              return invalid(field, `Invalid row ${JSON.stringify(index)} for ${rows.length} rows`)
            return rows[index]
          })
        },
      })
      if (!isRecord(fields)) {
        // Reject async loaders immediately, but consume any later rejection.
        if (fields instanceof Promise) void fields.catch(() => {})
        throw new BuildError('Invalid collection loader return value', {
          file: `src/collections/${entry.name}.ts`,
          hint: 'Return a record of fields synchronously.',
        })
      }
      const result = { ...data, ...fields }
      if (!file.endsWith('.md')) delete result.body
      validate(result, file, raw)
      entry.result = result
      return entry.result
    } catch (error) {
      if (error instanceof BuildError) throw error
      throw new BuildError('Collection validation failed', {
        file,
        line: 1,
        hint: String(error),
        cause: error,
        frames: [{ file: `src/collections/${entry.name}.ts` }],
      })
    } finally {
      entry.pending = false
    }
  }
  return (key: string, entry: Entry) => {
    const other = entries.get(key)
    if (other)
      throw new BuildError(`Duplicate record "${key}"`, { file: entry.file, hint: `Already defined in ${other.file}.` })
    entries.set(key, entry)
    return () => resolve(entry)
  }
}
