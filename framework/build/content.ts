// Compiles Markdown and structured collections into in-memory routes.
// `posts` is an ordinary collection with defaults (content/posts, src/templates/post.html,
// /insights/{slug}/); content/collections.json may override its route and template or add more.

import { readFileSync } from 'fs'
import { readdir, readFile } from 'fs/promises'
import { join } from 'path'
import { BuildError, lineOf } from './errors'
import { isUnlisted, renderPostTemplate, type PostBlock, type PostBody } from './compose'
import type { DependencyCapture } from './dependencies'
import { fmString, fmStringArray, normalizeSource, render as renderMarkdown, slugify } from './markdown'
import { htmlTokens, isComponentOpen, readAttr } from './tags'
import { dropLines } from './marks'
import { exists, root } from './paths'
import { discoverSourceRoutes } from './source-files'
import { escapeHtml } from './html'
import { collectionIndex, collectionLoader, fieldLine, readRecord } from './collections/loader'
import { html as safeHtml, type TemplateContext, type TemplateValue } from './template-directives'

type ContentFieldConfig = {
  name: string
  type?: string
  required?: boolean
  [key: string]: unknown
}

export type ContentCollectionConfig = {
  name: string
  label?: string
  path: string
  template: string
  route: string
  required: string[]
  loader?: boolean
  fields?: ContentFieldConfig[]
}

export type ContentRoute = {
  slug: string
  /** Final HTML body (with <head> SEO and composed components stripped — same shape as src/pages files). */
  body: string
  /** Source path (for error messages). */
  source: string
  /** Front-matter data (title, date, description, hero, etc.) */
  data: Record<string, string>
  /** Normalized ISO date for built-in posts. */
  date?: string
  /** Collection name. */
  collection: string
  /** Markdown body with site image paths normalized, for feed.json. */
  markdown: string
  /** The line of the source file that `markdown` starts on. */
  markdownLine?: number
  anchoredBody?: boolean
  /** Display labels parsed from front-matter `tags: [a, b]`; route slugs are derived with slugify. */
  tags: string[]
  /** Draft flag — excluded from prod. Always built in dev with a banner. */
  draft: boolean
}

const POSTS_COLLECTION: ContentCollectionConfig = {
  name: 'posts',
  path: 'content/posts',
  template: 'post.html',
  route: 'insights/{slug}',
  required: ['title', 'description'],
}

const ISO_DATE_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T\s]\s*(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:Z|([+-]\d{2})(?::?(\d{2}))?)?)?$/i
const ZONE_RE = /(?<![a-z])(?:Z|UTC?|GMT|[ECMP][SD]T)(?![a-z])|:\d{2}(?:\.\d+)?\s*(?:[ap]m\s*)?[+-]\d/i

/** Any date `new Date` reads, as ISO. A written calendar day must exist, and a date without a zone is UTC. */
export function isoDate(value: string | undefined) {
  const text = value?.trim()
  if (!text) return undefined
  const written = text.match(/^\d{4}-\d{2}-\d{2}/)?.[0]
  if (written && toIso(new Date(written))?.slice(0, 10) !== written) return undefined
  const iso = text.match(ISO_DATE_RE)
  // Not `0001-01 UTC`, which `new Date` reads as 2001.
  if (/^\d{4}(?:-\d{2}){0,2}$/.test(text)) return toIso(new Date(text))
  if (iso?.[2]) return toIso(new Date(`${iso[1]}T${iso[2]}${iso[3] ? `${iso[3]}:${iso[4] ?? '00'}` : 'Z'}`))
  // `new Date` skips text in parentheses.
  if (ZONE_RE.test(text.replace(/\(.*?\)/g, ''))) return toIso(new Date(text))
  // `2026-05T10:00` takes only the ISO form of a zone.
  return toIso(new Date(`${text} UTC`)) ?? toIso(new Date(`${text}Z`))
}

function toIso(date: Date) {
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined
}

/** The modified date every output publishes. */
export function contentDateModified(content: ContentRoute) {
  return isoDate(content.data.dateModified) ?? isoDate(content.data.modified) ?? isoDate(content.data.updated)
}

async function contentFiles(dir: string, loader = false) {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith('.md') || (loader && /\.(?:ya?ml|json)$/.test(f))).sort()
  } catch {
    return []
  }
}

async function loadTemplate(srcDir: string, name: string): Promise<string> {
  const path = join(srcDir, 'templates', name)
  if (!(await exists(path))) {
    throw new BuildError(`Missing template ${path}`, {
      file: `src/templates/${name}`,
      hint: `Create src/templates/${name} — it's used to render compiled content.`,
    })
  }
  return readFile(path, 'utf8')
}

export function normalizeContentTags(tags: string[]) {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of tags) {
    const label = raw.trim()
    const slug = slugify(label)
    if (!label || !slug || seen.has(slug)) continue
    seen.add(slug)
    out.push(label)
  }
  return out
}

const CONTENT_MEDIA_EXT_RE = /\.(jpe?g|png|webp)$/i

const URL_HOST_RE = /((?:https?:)?\/\/)([^\s/?#"'`<>()[\]|,;\\]+)/gi

/** Every spelling of the site's own host in `text`, such as one with letters outside ASCII or the default port. */
function ownHosts(text: string, siteUrl = '') {
  const own = URL.parse(siteUrl)?.host
  if (!own) return []
  const hosts = new Set([own])
  for (const [, scheme, host = ''] of text.matchAll(URL_HOST_RE)) {
    if (!hosts.has(host) && URL.parse(`${scheme}${host}`, siteUrl)?.host === own) hosts.add(host)
  }
  return [...hosts].map((host) => host.replace(/\W/g, String.raw`\$&`))
}

/** Matches an absolute URL on another host whole, or a site image path, alone or after the host of `siteUrl`. */
function mediaRefPattern(text: string, siteUrl?: string) {
  const hosts = ownHosts(text, siteUrl)
  const own = hosts.length ? String.raw`(?:https?:)?//(?:${hosts.join('|')})(?![\w.:-])` : '(?!)'
  const base = String.raw`(?:\.\.?/)*(?:\.\.?)?`
  // A `|`, the next link, or a `,` or `;` before a site image ends a URL.
  const urlEnd = String.raw`\||\]\(|!?\[[^\]\n]*\]\(|[,;](?:${own})?${base}/(?:src|assets)/images/`
  const foreign = String.raw`(?!${own})(?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:)?//(?:(?!${urlEnd})(?:[^\s"'<>()]|\([^\s"'<>()]*\)))+`
  // `photo-<size>.png` and `photo(1).png` are one path, and the `>` of `</src/images/a.png>` ends one.
  const char = String.raw`[^\s)<>"'${'`'}]`
  const image = String.raw`(${base})/(?:src|assets)/images/((?:\((?:(?!\()${char})*\)|${char}|<${char}*>)+)`
  return new RegExp(String.raw`${foreign}|(?:(?<=${own})|(?<![\w~%./-]))${image}`, 'gi')
}

type MediaRef = {
  written: string
  path: string
  supported: boolean
  index: number
  inCode: boolean
}

const IMAGE_LINE_RE = /(?<![^\n])[^\n]*\/(?:src|assets)\/images\/[^\n]*/gi

/** Swaps each site image path for what `swap` returns. `path` is the optimized WebP file. */
function replaceMediaRefs(value: string, siteUrl: string | undefined, swap: (ref: MediaRef) => string) {
  if (!/\/(?:src|assets)\/images\//i.test(value)) return value
  const pattern = mediaRefPattern(value, siteUrl)
  // No match crosses a line, so only the lines with an image path need the slow pattern.
  return value.replace(IMAGE_LINE_RE, (line: string, start: number) =>
    line.replace(pattern, (written: string, base = '', image: string | undefined, index) => {
      if (!image) return written
      const supported = CONTENT_MEDIA_EXT_RE.test(image)
      const name = image.split('/').at(-1)?.replace(CONTENT_MEDIA_EXT_RE, '')
      const path = supported ? `${base}/assets/images/${name}.webp` : written
      return swap({ written, path, supported, index: start + index, inCode: false })
    }),
  )
}

function unsupportedMedia(ref: MediaRef, file: string, line: number) {
  return new BuildError(`Unsupported CMS media reference "${ref.written}"`, {
    file,
    line,
    hint: 'Use /src/images/name.jpg, .png, or .webp. CMS media is optimized to /assets/images/name.webp at build time. Encode spaces in file names as %20.',
  })
}

// A mark is a number in U+FDD0 to U+FDD9 and an end sign. Unicode reserves these for use inside a program.
const MEDIA_MARK_RE = /([\ufdd0-\ufdd9]+)\ufdda/g

function mediaMark(id: number) {
  return `${String(id).replace(/\d/g, (digit) => String.fromCharCode(0xfdd0 + Number(digit)))}\ufdda`
}

/**
 * Renders a markdown body with its site image paths optimized, except in code. Only the renderer knows what
 * is code, so each new path carries a mark, and the renderer hands back the code it finds.
 */
function renderBody(
  body: string,
  line: number,
  file: string,
  anchored: boolean,
  siteUrl?: string,
  markLinks?: boolean,
) {
  const refs: MediaRef[] = []
  const marked = replaceMediaRefs(body, siteUrl, (ref) => {
    return ref.path + mediaMark(refs.push(ref) - 1)
  })
  const blocks: (PostBlock & { offset: number })[] = []
  const original: PostBody['original'] = []
  const withoutMediaMarks = (value: string) => (refs.length ? value.replace(/[\ufdd0-\ufdda]/g, '') : value)
  let offset = 0
  const resolve = (text: string, pick: (ref: MediaRef) => string) => {
    let out = ''
    let cursor = 0
    for (const mark of text.matchAll(MEDIA_MARK_RE)) {
      const id = (mark[1] ?? '').replace(/./g, (digit) => String(digit.charCodeAt(0) - 0xfdd0))
      const ref = refs[Number(id)]
      if (!ref) continue
      out += text.slice(cursor, mark.index - ref.path.length) + pick(ref)
      cursor = mark.index + mark[0].length
    }
    return out + text.slice(cursor)
  }
  let html: string
  try {
    html = renderMarkdown(marked, {
      file,
      markLinks,
      line,
      onBlock: /<[A-Z]/.test(marked)
        ? (content, lines, ordinary) => {
            const part = withoutMediaMarks(content)
            const block = { ...lines, html: dropLines(part), offset, ordinary }
            original.push(block)
            if (ordinary) blocks.push(block)
            offset += part.length + 1
          }
        : undefined,
      code: (text) =>
        resolve(text, (ref) => {
          ref.inCode = true
          return ref.written
        }),
    })
  } catch (error) {
    if (error instanceof BuildError) {
      if (anchored) error.line = line
      error.message = refs
        .reduce((text, ref, id) => text.replaceAll(ref.path + mediaMark(id), ref.written), error.message)
        .replace(MEDIA_MARK_RE, '')
    }
    throw error
  }
  const unsupported = refs.find((ref) => !ref.supported && !ref.inCode)
  if (unsupported)
    throw unsupportedMedia(unsupported, file, anchored ? line : line + lineOf(body, unsupported.index) - 1)
  return {
    html: withoutMediaMarks(html),
    blocks,
    original,
    markdown: resolve(marked, (ref) => (ref.inCode ? ref.written : ref.path)),
  }
}

function normalizeContentTemplateValue(value: unknown, file: string, source: string, siteUrl?: string): TemplateValue {
  if (typeof value === 'string') {
    return replaceMediaRefs(value, siteUrl, (ref) => {
      if (ref.supported) return ref.path
      throw unsupportedMedia(ref, file, lineOf(source, Math.max(0, source.indexOf(value)) + ref.index))
    })
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value as TemplateValue
  if (Array.isArray(value)) return value.map((item) => normalizeContentTemplateValue(item, file, source, siteUrl))
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeContentTemplateValue(item, file, source, siteUrl)]),
    ) as TemplateValue
  }
  return String(value)
}

function assertPostDate(data: Record<string, unknown>, file: string, raw: string) {
  const value = fmString(data, 'date').trim()
  if (!value) {
    throw new BuildError(`${file} missing "date" in front-matter`, {
      file,
      line: 1,
      hint: 'Add date: YYYY-MM-DD. Built-in posts need stable feed and BlogPosting dates.',
    })
  }

  const iso = isoDate(value)
  if (!iso) {
    throw new BuildError(`${file} has invalid "date" in front-matter`, {
      file,
      line: fieldLine(raw, 'date', file),
      hint: 'Use a real calendar date like 2026-05-26, or a valid ISO date with a time.',
    })
  }
  return iso
}

function configError(message: string, hint?: string): never {
  throw new BuildError(message, {
    file: 'content/collections.json',
    hint,
  })
}

function normalizeContentPath(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim()) configError('Custom collection path must be a non-empty string')
  const rel = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/g, '')
  const parts = rel.split('/').filter(Boolean)
  if (!parts.length || rel.startsWith('/') || parts.includes('..') || parts.includes('.')) {
    configError(
      'Custom collection path must be a safe repo-relative path',
      'Use paths like content/projects. Path traversal and absolute paths are not allowed.',
    )
  }
  const normalized = parts.join('/')
  if (
    !normalized.startsWith('content/') ||
    (normalized === 'content/posts' && name !== 'posts') ||
    normalized === 'content/pages'
  ) {
    configError(
      'Custom collection path must be a non-built-in content subfolder',
      'Use paths like content/projects. content/pages is reserved; authored pages belong in src/pages.',
    )
  }
  return normalized
}

function normalizeTemplate(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) configError('Custom collection template must be a non-empty string')
  const template = value.trim()
  if (template.includes('/') || template.includes('\\') || template.includes('..') || !template.endsWith('.html')) {
    configError(
      'Custom collection template must be an .html file in src/templates/',
      'Use a filename like project.html, with no path segments.',
    )
  }
  return template
}

function normalizeRoutePattern(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) configError('Custom collection route must be a non-empty string')
  const route = value.trim().replace(/^\/+|\/+$/g, '')
  const tokenCount = route.match(/\{slug\}/g)?.length ?? 0
  if (tokenCount !== 1) configError('Custom collection route must contain exactly one {slug} token')
  const parts = route.split('/')
  for (const part of parts) {
    if (part === '{slug}') continue
    if (!/^[a-z0-9][a-z0-9-]*$/.test(part)) {
      configError(
        'Custom collection route segments must be lowercase URL-safe literals or {slug}',
        'Use a route like work/{slug} or locations/{slug}.',
      )
    }
  }
  return route
}

function normalizeRequired(value: unknown, fallback = ['title']) {
  if (value == null) return fallback
  if (!Array.isArray(value)) configError('Custom collection required must be an array of front-matter keys')
  const required = value.map((item) => {
    if (typeof item !== 'string' || !item.trim())
      configError('Custom collection required keys must be non-empty strings')
    return item.trim()
  })
  return required.length ? required : fallback
}

function normalizeFields(value: unknown): ContentFieldConfig[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value)) configError('Custom collection fields must be an array')
  return value.map((field) => {
    if (!field || typeof field !== 'object' || Array.isArray(field))
      configError('Custom collection fields must be objects')
    const record = field as Record<string, unknown>
    if (typeof record.name !== 'string' || !record.name.trim())
      configError('Custom collection field.name must be a non-empty string')
    return { ...record, name: record.name.trim() }
  })
}

function validateCustomCollection(raw: unknown): ContentCollectionConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) configError('Custom collection entries must be objects')
  const record = raw as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    configError('Custom collection name must be a lowercase id', 'Use [a-z][a-z0-9-]*, e.g. projects or team-members.')
  }
  if (name === 'pages') {
    configError(
      'Custom collection name "pages" is reserved',
      'Authored pages belong in src/pages. Use another collection name.',
    )
  }

  if (record.loader !== undefined && typeof record.loader !== 'boolean')
    configError('Collection loader must be a boolean')
  const defaults = name === 'posts' ? POSTS_COLLECTION : undefined
  return {
    name,
    label: typeof record.label === 'string' ? record.label : undefined,
    path: defaults && record.path == null ? defaults.path : normalizeContentPath(record.path, name),
    template: defaults && record.template == null ? defaults.template : normalizeTemplate(record.template),
    route: defaults && record.route == null ? defaults.route : normalizeRoutePattern(record.route),
    required: normalizeRequired(record.required, defaults?.required),
    fields: normalizeFields(record.fields),
    loader: record.loader === true,
  }
}

export async function loadCustomContentCollections(projectRoot = root): Promise<ContentCollectionConfig[]> {
  const rel = 'content/collections.json'
  const path = join(projectRoot, rel)
  if (!(await exists(path))) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch (err) {
    throw new BuildError('Invalid content/collections.json', {
      file: rel,
      hint: err instanceof Error ? err.message : 'Fix JSON syntax.',
    })
  }

  const collections = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>).collections
      : undefined

  if (!Array.isArray(collections)) {
    configError(
      'content/collections.json must contain a collections array',
      'Use { "collections": [{ "name": "projects", ... }] }.',
    )
  }

  const seen = new Set<string>()
  return collections.map((entry) => {
    const collection = validateCustomCollection(entry)
    if (seen.has(collection.name)) configError(`Duplicate custom collection name "${collection.name}"`)
    seen.add(collection.name)
    return collection
  })
}

export async function loadContentCollections(projectRoot = root): Promise<ContentCollectionConfig[]> {
  const custom = await loadCustomContentCollections(projectRoot)
  return custom.some((collection) => collection.name === 'posts') ? custom : [POSTS_COLLECTION, ...custom]
}

function assertSafeSlug(slug: string, sourceRel: string, raw: string, fromFrontMatter: boolean) {
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return
  throw new BuildError(
    fromFrontMatter ? `Unsafe front-matter slug "${slug}"` : `Unsafe content filename slug "${slug}"`,
    {
      file: sourceRel,
      line: fromFrontMatter ? fieldLine(raw, 'slug', sourceRel) : undefined,
      hint: 'Use lowercase URL-safe slugs like acme-project. Rename the file, or set front-matter slug to override the filename.',
    },
  )
}

function routeSlugFor(pattern: string, basename: string) {
  return pattern.replace('{slug}', basename).replace(/^\/+|\/+$/g, '')
}

/** The literal prefix before {slug}: blog/{slug}/entry indexes at /blog/. */
export function postsIndexSlug(route = POSTS_COLLECTION.route) {
  return route.split('{slug}')[0].replace(/^\/+|\/+$/g, '')
}

/** Title and description print as text, so a list or an object there is as good as missing. */
function hasValue(data: Record<string, unknown>, field: string) {
  const value = data[field]
  if (typeof value !== 'object' || field === 'title' || field === 'description') return !!fmString(data, field)
  return value !== null && Object.keys(value).length > 0
}

export function isPublicPost(
  route: ContentRoute,
  { localized, unlisted }: { localized?: boolean; unlisted?: boolean } = {},
) {
  // Only legacy sites count a root-level 404 post towards feeds and generated pages.
  if (localized && route.slug === '404') return false
  return route.collection === 'posts' && !route.draft && !(unlisted ?? isUnlisted(route.body))
}

function tagPage(tag: string) {
  return `tags/${slugify(tag)}`
}

/** Legacy tagsHtml used the first raw flag on uppercase SEO, even when composition decoded a different value. */
function legacyUnlisted(body: string) {
  for (const token of htmlTokens(body)) {
    if (token.kind === 'close' && token.name.toLowerCase() === 'head') return false
    if (token.name === 'SEO') return ['', '1', 'true'].includes(readAttr(token.attrs, 'unlisted') ?? 'false')
  }
  return false
}

type ContentInput = {
  collection: ContentCollectionConfig
  template: string
  sourceRel: string
  raw: string
  body: string
  basename: string
  draft: boolean
  load: () => Record<string, unknown>
}

/** The template can render again for tag links. Keep its offsets with the
 * input that produced them, even if a discarded draft has the same slug. */
function postBody({ html, blocks, original }: ReturnType<typeof renderBody>): PostBody | undefined {
  if (!/<[A-Z]/.test(html)) return
  for (const token of htmlTokens(html)) {
    if (isComponentOpen(token)) return { original, html: '', blocks, copies: [] }
  }
}

/** `compose` renders the template; with `pages`, only tags whose page is listed there become links. */
function compileFile(
  input: ContentInput,
  siteUrl?: string,
  markLinks?: boolean,
  dependencies?: DependencyCapture,
  trackPosts = false,
) {
  const { collection, template, sourceRel, raw, body, basename, draft } = input
  const data = input.load()
  const slug = routeSlugFor(collection.route, basename)
  for (const field of collection.required) {
    if (field === 'body' ? body.trim() : hasValue(data, field)) continue
    throw new BuildError(`${sourceRel} missing "${field}" in front-matter`, {
      file: sourceRel,
      line: fieldLine(raw, field, sourceRel),
      hint: `Add ${field}: ... to the front matter, or remove it from the collection required fields.`,
    })
  }
  const date = collection.name === 'posts' ? assertPostDate(data, sourceRel, raw) : undefined

  const md = sourceRel.endsWith('.md')
  const keyLine = md ? lineOf(raw, raw.length - body.length) : fieldLine(raw, 'body', sourceRel)
  const literal = !md && /^\s*(?:"body"|'body'|body)\s*:\s*\|/.test(raw.split('\n')[keyLine - 1])
  const anchoredBody = !md && !literal
  const markdownLine = literal ? keyLine + 1 : keyLine
  const content = renderBody(body, markdownLine, sourceRel, anchoredBody, siteUrl, markLinks)
  const { html, markdown } = content
  dependencies?.content(sourceRel, collection, html)
  const frontMatterTags = fmStringArray(data, 'tags')
  const tags = normalizeContentTags(frontMatterTags.length ? frontMatterTags : parseTags(fmString(data, 'tags')))
  const flat: Record<string, string> = {}
  const typedData: TemplateContext = {}
  for (const [k, v] of Object.entries(data)) {
    const normalized = normalizeContentTemplateValue(v, sourceRel, raw, siteUrl)
    typedData[k] = normalized
    flat[k] = typeof normalized === 'string' ? normalized : normalized == null ? '' : JSON.stringify(normalized)
  }
  const post = trackPosts && collection.name === 'posts' && !draft ? postBody(content) : undefined
  const vars: TemplateContext = {
    ...typedData,
    title: fmString(data, 'title'),
    description: fmString(data, 'description'),
    slug,
    basename,
    collection: collection.name,
    body: safeHtml(dropLines(html), html),
  }
  const compose = (pages?: Set<string>) => {
    const links = tags.map((tag) => {
      const label = escapeHtml(tag)
      return !pages || pages.has(tagPage(tag)) ? `<a href="/${tagPage(tag)}/">${label}</a>` : label
    })
    const composed = renderPostTemplate(
      template,
      { ...vars, tagsHtml: safeHtml(links.join(' ')) },
      { allowEach: true, placeholders: true, preserveUnknownPlaceholders: true, file: sourceRel },
      post,
    )
    if (!draft || !process.env.SNZ_DEV) return composed
    return composed.replace(
      /(<article[^>]*>)/,
      '$1\n<aside class="draft-banner">Draft — not in production build</aside>',
    )
  }

  const route = {
    slug,
    body: compose(),
    source: sourceRel,
    data: flat,
    date,
    collection: collection.name,
    markdown,
    markdownLine,
    anchoredBody,
    tags,
    draft,
  }
  return { route, compose, post }
}

/** The line of the source file for a line of `route.body`, or undefined when its tags may come from the template. */
function sourceLine(route: ContentRoute, line: number | undefined) {
  const lines = [...htmlTokens(route.body)]
    .filter((token) => isComponentOpen(token) && lineOf(route.body, token.index) === line)
    .map(({ name, index }) => {
      // A code sample holds the same name, escaped. Any tag of the template makes the counts differ.
      const places = (text: string) => [...text.matchAll(new RegExp(`(?:<|&lt;)${name}\\b`, 'g'))].map((m) => m.index)
      const rendered = places(route.body)
      const written = places(route.markdown)
      const at = rendered.length === written.length ? written[rendered.indexOf(index)] : undefined
      return at === undefined
        ? undefined
        : route.anchoredBody
          ? route.markdownLine
          : (route.markdownLine ?? 1) - 1 + lineOf(route.markdown, at)
    })
  return lines.every((other) => other === lines[0]) ? lines[0] : undefined
}

/** Composing counts the lines of the rendered template. Makes an error from it name the lines of the source file. */
export function withSourceLines(error: unknown, route: ContentRoute) {
  if (!(error instanceof BuildError)) return error
  for (const at of [error, ...error.frames]) if (at.file === route.source) at.line = sourceLine(route, at.line)
  return error
}

function parseTags(raw: string | undefined): string[] {
  if (!raw) return []
  // Supports `tags: [a, b]` or `tags: a, b`
  const inner = raw.replace(/^\[|\]$/g, '')
  return inner
    .split(',')
    .map((t) => t.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
}

function readContentFile(dir: string, collection: ContentCollectionConfig, filename: string) {
  const sourceRel = `${collection.path}/${filename}`
  const raw = normalizeSource(readFileSync(join(dir, filename), 'utf8'))
  const { data, body } = readRecord(raw, sourceRel)
  const override = data.slug !== undefined
  const basename = override ? fmString(data, 'slug') : filename.replace(/\.[^.]+$/, '')
  assertSafeSlug(basename, sourceRel, raw, override)
  const draft = fmString(data, 'draft') === 'true' || fmString(data, 'draft') === '1'
  return { sourceRel, raw, data, body, basename, draft }
}

// A stale draft can outlive its template, loader or references. Only its route identity matters here.
export async function contentIdentities(projectRoot: string, warn: (message: string) => void) {
  const routes = []
  for (const collection of await loadContentCollections(projectRoot)) {
    const dir = join(projectRoot, collection.path)
    for (const filename of await contentFiles(dir, collection.loader)) {
      try {
        const { basename, sourceRel, draft } = readContentFile(dir, collection, filename)
        routes.push({
          collection: collection.name,
          slug: routeSlugFor(collection.route, basename),
          source: sourceRel,
          draft,
        })
      } catch (error) {
        warn(`draft leak check skipped for ${collection.path}/${filename}: ${String(error)}`)
      }
    }
  }
  return routes
}

export async function compileContentFrom(
  options: {
    rootDir?: string
    srcDir?: string
    /** Site origin, so absolute URLs to the site's own images count as site images. */
    siteUrl?: string
    localized?: boolean
    redirectSlugs?: string[]
    dependencies?: DependencyCapture
    /** Published component posts and their rendered ranges for JSON Feed. */
    feedBodies?: Map<string, PostBody>
    includeDrafts?: boolean
    markLinks?: boolean
  } = {},
): Promise<ContentRoute[]> {
  const projectRoot = options.rootDir ?? root
  const sourceRoot = options.srcDir ?? join(projectRoot, 'src')
  const includeDrafts = options.includeDrafts ?? !!process.env.SNZ_DEV
  const out: ReturnType<typeof compileFile>[] = []
  const seenSlugs = new Map<string, string>()
  const cmsPages = await contentFiles(join(projectRoot, 'content', 'pages'))
  if (cmsPages.length) {
    throw new BuildError('Generic CMS pages are not supported', {
      file: `content/pages/${cmsPages[0]}`,
      hint: 'Move authored pages to src/pages, or create a named custom collection with `bun run new collection <name>`.',
    })
  }

  const register = collectionIndex(
    (data, file, raw) => normalizeContentTemplateValue(data, file, raw, options.siteUrl),
    options.dependencies?.reference,
  )
  const inputs: ContentInput[] = []
  const collections = await loadContentCollections(projectRoot)
  for (const collection of collections) {
    const dir = join(projectRoot, collection.path)
    if (!(await exists(dir))) continue
    const files = await contentFiles(dir, collection.loader)
    if (files.length === 0) continue
    const template = await loadTemplate(sourceRoot, collection.template)
    const loader = collection.loader ? await collectionLoader(sourceRoot, collection.name) : undefined
    if (loader) options.dependencies?.loader(collection.name)
    for (const filename of files) {
      const { sourceRel, raw, data, body, basename, draft } = readContentFile(dir, collection, filename)
      if (loader && draft && !includeDrafts) continue
      const load = loader
        ? register(`${collection.name}/${basename}`, { file: sourceRel, raw, data, loader, name: collection.name })
        : () => data
      inputs.push({ collection, template, sourceRel, raw, body, basename, draft, load })
    }
  }
  for (const input of inputs) {
    const file = compileFile(input, options.siteUrl, options.markLinks, options.dependencies, !!options.feedBodies)
    const { route } = file
    if (route.draft && !includeDrafts) continue
    const existing = seenSlugs.get(route.slug)
    if (existing) {
      throw new BuildError(`Duplicate content route slug "/${route.slug}/"`, {
        file: route.source,
        hint: `Already generated by ${existing}. Rename one record or change the custom collection route.`,
      })
    }
    seenSlugs.set(route.slug, route.source)
    if (file.post) options.feedBodies?.set(route.slug, file.post)
    out.push(file)
  }

  // Keep the legacy link decision separate from actual publication and author checks.
  const posts = out.filter(({ route }) =>
    options.localized
      ? isPublicPost(route, options)
      : route.collection === 'posts' && !route.draft && !legacyUnlisted(route.body),
  )
  const pages = new Set([
    ...(await discoverSourceRoutes({ srcDir: sourceRoot })).map((route) => route.slug),
    ...out.map(({ route }) => route.slug),
    ...posts.flatMap(({ route }) => route.tags.map(tagPage)),
    ...(options.redirectSlugs ?? []),
  ])
  if (options.localized && posts.length) pages.add(postsIndexSlug(collections.find((c) => c.name === 'posts')?.route))
  return out.map(({ route, compose }) =>
    route.tags.every((tag) => pages.has(tagPage(tag))) ? route : { ...route, body: compose(pages) },
  )
}
