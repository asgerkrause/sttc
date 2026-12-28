import { join } from 'path'
import type { CollectionLoader } from '../../types/collections'
import { BuildError, lineOf } from '../errors'
import { parseFrontMatter } from '../markdown'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Promise)
}

export function fieldLine(raw: string, field: string) {
  const key = RegExp.escape(field)
  const match = new RegExp(`(?:^|[{,])\\s*("${key}"|'${key}'|${key})\\s*:`, 'm').exec(raw)
  return match ? lineOf(raw, match.index + match[0].indexOf(match[1])) : 1
}

export function readRecord(raw: string, file: string) {
  if (file.endsWith('.md')) return parseFrontMatter(raw, file)
  let data: unknown
  try {
    data = file.endsWith('.json') ? JSON.parse(raw) : Bun.YAML.parse(raw)
  } catch (error) {
    throw new BuildError('Invalid collection record', {
      file,
      line: 1,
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
      line: fieldLine(raw, 'body'),
      hint: 'Write body as a string.',
    })
  }
  if (data.draft !== undefined && typeof data.draft !== 'boolean') {
    throw new BuildError('Expected a boolean draft', {
      file,
      line: fieldLine(raw, 'draft'),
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
    throw new BuildError('Cannot load collection loader', { file: 'src/' + file, hint: String(error) })
  }
  throw new BuildError('Missing collection loader', { file: 'src/' + file, hint: 'Export a default function.' })
}

type Entry = {
  file: string
  raw: string
  data: Record<string, unknown>
  loader: CollectionLoader
  pending?: boolean
  result?: Record<string, unknown>
}

/** A fresh index for every build. Resolve forward references on demand and validate each target once. */
export function collectionIndex() {
  const entries = new Map<string, Entry>()
  function resolve(entry: Entry): Record<string, unknown> {
    if (entry.result) return entry.result
    const { file, raw, data } = entry
    function invalid(field: string, message: string): never {
      throw new BuildError(`${field}: ${message}`, {
        file,
        line: fieldLine(raw, field),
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
      if (!isRecord(fields)) return invalid('loader', 'Return a record of fields synchronously')
      entry.result = { ...data, ...fields }
      return entry.result
    } catch (error) {
      if (error instanceof BuildError) throw error
      throw new BuildError('Collection validation failed', { file, line: 1, hint: String(error) })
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
