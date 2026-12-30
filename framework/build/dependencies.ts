import { existsSync, lstatSync } from 'fs'
import { basename, extname, join, posix, relative, sep } from 'path'
import { publicPathFromSlug } from '../runtime/lib/paths.js'
import { assetCandidates, attrAssetRefs, extractBuiltPublicAssetRefs } from './check'
import type { ComposeInstance } from './compose'
import type { ContentCollectionConfig, ContentRoute } from './content'
import type { ImageMeta, ImageSourceRoot } from './images'
import type { Alternate } from './localization'
import { decodeEntities } from './html'
import { slugify } from './markdown'
import type { RouteOwner } from './route-graph'
import { htmlTokens, isComponentOpen, readAttr, readAttrs, type HtmlToken } from './tags'

const shell = 'src/shell.html'
const config = 'content/collections.json'
const component = (name: string) => 'src/components/' + name + '.html'
type Edges = Map<string, Set<string>>
function add(edges: Edges, key: string, value: string) {
  const values = edges.get(key) ?? new Set<string>()
  values.add(value)
  edges.set(key, values)
}

// Keep parent segments until we know the site host. A quoted value can extend
// past punctuation that ends the checker's free-text match.
function possibleImagePath(src: string) {
  return src.includes('assets/images/') || (src.includes('/assets/') && /(?:\/|%2f)(?:\.|%2e){2}(?:\/|%2f)/i.test(src))
}

// Both requestPath and distPath decode once and keep malformed escapes literal.
function decodePath(ref: string) {
  try {
    return decodeURIComponent(ref)
  } catch {
    return ref
  }
}

function checkerImage(refs: string[], direct?: string) {
  for (const ref of refs) {
    for (const candidate of assetCandidates(ref)) {
      const path = posix.normalize(decodePath(candidate))
      if (!path.startsWith('/assets/images/')) continue
      // Even a direct URL can hide a fallback to a different master.
      if (!direct || (path !== direct && path.endsWith('.webp'))) return true
    }
  }
  return false
}

function textImage(src: string, siteUrl: string) {
  return src.includes('/assets/') && checkerImage(extractBuiltPublicAssetRefs(src, siteUrl))
}

// Resolve shared markup at its consumer. Shell-relative URLs have no single base.
// undefined means unrelated, null means the master cannot be identified safely.
function imageSource(key: string, path: string, siteUrl: string) {
  const source = key.slice(key.indexOf(':') + 1)
  const opaque = key.startsWith('opaque:')
  const src = opaque ? source : decodeEntities(source)
  if (opaque && !/^(?:https?:)?\/\/\S+$/i.test(src.trim())) return null
  if (path === shell && !/^[\t\n\f\r ]*\//.test(src) && !URL.canParse(src)) return null
  const base = new URL(path === shell ? '/' : path, siteUrl)
  const url = URL.parse(src, base)
  if (!url) return null
  if (opaque) return url.host === base.host || textImage(src, siteUrl) ? null : undefined
  const refs = attrAssetRefs('src', source, siteUrl)
  // A space or quote can end the checker's external URL before a local asset.
  if (url.host !== base.host) return checkerImage(refs) ? null : undefined
  // The browser resolves dot segments before the server decodes the request path.
  const pathname = decodePath(url.pathname).replace(/\/$/, '')
  if (!pathname.startsWith('/assets/images/')) {
    // The checker can find an asset below the route root or before URL dot-segment normalization.
    if (pathname.includes('/assets/images/') || src.includes('/assets/images/')) return null
    if (posix.normalize(pathname).startsWith('/assets/images/')) return null
    if (src.includes('/assets/') && src.includes('%')) return null
    // Whole attributes preserve punctuation that ends a free-text match.
    if (checkerImage(refs)) return null
    return textImage(src, siteUrl) ? null : undefined
  }
  const name = pathname.match(/^\/assets\/images\/([^/]+)\.webp$/)?.[1]
  // The browser can still load this image when the checker also depends on another.
  return name ? { key: 'image:' + name, uncertain: checkerImage(refs, pathname) } : null
}

function imageQuery(src: string) {
  if (!src.includes('%') || !src.includes('?')) return false
  // A CSS color or an earlier srcset candidate can contain a hash.
  for (const [, query] of src.matchAll(/\?([^?#]+)/g)) {
    for (const [key, value] of new URLSearchParams(query)) {
      if (key.includes('/assets/images/') || value.includes('/assets/images/')) return true
    }
  }
  return false
}

function mediaPlaceholder(tag: string, name: string, value: string) {
  if (!value.includes('{{')) return false
  if (name === 'style') {
    // Only ignore placeholders confined to numeric layout values, including the Image wrapper.
    return value.split(';').some((part) => {
      if (!part.includes('{{')) return false
      const sample = part.replace(/\{\{[\w.-]+\}\}/g, '1')
      return !/^\s*(?:(?:width|height)\s*:\s*1(?:px|em|rem|%)?|aspect-ratio\s*:\s*1\s*\/\s*1)\s*$/i.test(sample)
    })
  }
  if (name === 'src') return /^(?:img|input|source|video|embed|iframe)$/i.test(tag)
  if (name === 'href' || name === 'xlink:href') return /^(?:link|image|use|feimage)$/i.test(tag)
  if (name === 'srcdoc') return tag.toLowerCase() === 'iframe'
  if (name === 'data') return tag.toLowerCase() === 'object'
  if (name === 'content') return tag.toLowerCase() === 'meta'
  return (
    name === 'poster' ||
    name === 'background' ||
    name.endsWith('srcset') ||
    (tag === 'SEO' && (name === 'image' || name === 'ogimage'))
  )
}

function status(root: string, file: string, known: boolean) {
  if (
    /[\\\0]/.test(file) ||
    /^[a-z]:/i.test(file) ||
    (process.platform === 'win32' && file.includes(':')) ||
    file.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return 'unsafe'
  const target = join(root, file)
  let path = root
  try {
    for (const part of file.split('/')) {
      path = join(path, part)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return known ? 'deleted' : 'missing'
      if (stat.isSymbolicLink()) return 'symlink'
      if (path === target ? !stat.isFile() : !stat.isDirectory()) return 'unsafe'
    }
  } catch {
    return 'unsafe'
  }
  return known ? 'known' : 'new-or-unknown'
}

/** Per composition pass. File reads and written calls are different edges:
 * a referenced record supplies data, never its template or its component tree. */
export class DependencyCapture {
  known = new Set(['src/site.json'])
  routeStyles = new Set<string>()
  private schemaImages: Edges = new Map()
  private styles = new Set<string>()
  private variants: Edges = new Map()
  private masters = new Map<string, string>()
  private reads: Edges = new Map()
  private written: Edges = new Map()
  private instances: Edges = new Map()
  private references: Edges = new Map()
  private incoming: Edges = new Map()
  private descendants: Edges = new Map()
  private routes: RouteOwner[] = []
  private opaque = false
  private dynamic = new Set<string>()

  constructor(private root: string) {
    if (existsSync(join(root, config))) this.known.add(config)
  }

  private local(path: string) {
    return relative(this.root, path).split(sep).join('/')
  }

  style = (path: string) => {
    const file = this.local(path)
    this.styles.add(file)
    this.known.add(file)
  }

  data = (file: string, path: string) => {
    const source = this.local(path)
    this.known.add(source)
    add(this.reads, file, source)
  }

  reference = (file: string, target: string) => add(this.references, file, target)

  images(roots: ImageSourceRoot[], meta: Record<string, ImageMeta>) {
    // The encoder disambiguates collisions such as hero-320.webp and reports actual widths.
    for (const [name, image] of Object.entries(meta)) {
      for (const { file, width } of image.variants ?? [])
        add(this.variants, '/assets/images/' + name + '.webp', '/assets/images/' + file + ' ' + width + 'w')
    }
    for (const { dir } of roots) {
      if (!existsSync(dir)) continue
      for (const path of new Bun.Glob('**/*').scanSync({ cwd: dir, absolute: true, dot: true, onlyFiles: true })) {
        if (!/\.(jpe?g|png|webp)$/i.test(path)) continue
        const file = this.local(path)
        this.known.add(file)
        this.masters.set(basename(path, extname(path)), file)
      }
    }
  }

  schema(name: string, fields: Record<string, string>) {
    for (const [field, attr] of Object.entries(fields)) {
      if (/^(?:image|logo|thumbnailUrl|contentUrl|primaryImageOfPage)$/i.test(field))
        add(this.schemaImages, name, attr.toLowerCase())
    }
  }

  token(file: string, token: HtmlToken, attrs?: Record<string, string>) {
    if (isComponentOpen(token) && token.name !== 'SEO') {
      add(this.written, file, component(token.name))
      if (token.name === 'Image') {
        const src = attrs ? attrs.src : readAttr(token.attrs, 'src')
        if (src && !src.includes('{')) add(this.written, file, 'image:' + src)
        else this.dynamic.add(file)
      }
    }
    this.media(this.written, file, token)
  }

  loader(name: string) {
    this.opaque = true
    this.known.add('src/collections/' + name + '.ts')
  }

  content(file: string, collection: ContentCollectionConfig, html: string) {
    add(this.reads, file, 'src/templates/' + collection.template)
    for (const token of htmlTokens(html)) this.token(file, token)
    if (collection.loader) {
      add(this.references, file, 'src/collections/' + collection.name + '.ts')
    }
  }

  private jsonLd(edges: Edges, owner: string, body: string) {
    // JSON escapes can hide a slash or any character in an asset path.
    if (!body.includes('assets/') && !body.includes('%') && !body.includes('\\') && !body.includes('{{')) return
    const inspect = (text: string) => {
      if (text.includes('{{')) this.dynamic.add(owner)
      if (possibleImagePath(text) || imageQuery(text)) add(edges, owner, 'opaque:' + text)
    }
    try {
      JSON.parse(body, (key, value: unknown) => {
        inspect(key)
        if (typeof value === 'string') inspect(value)
        return value
      })
    } catch {
      // A dormant template can be incomplete. Checks own diagnostics for emitted JSON.
      this.dynamic.add(owner)
    }
  }

  private media(edges: Edges, owner: string, token: HtmlToken) {
    if (token.kind !== 'open' && token.kind !== 'raw') return
    if (
      token.kind === 'raw' &&
      token.name.toLowerCase() === 'script' &&
      decodeEntities(readAttr(token.attrs, 'type') ?? '')
        .trim()
        .toLowerCase() === 'application/ld+json'
    ) {
      this.jsonLd(edges, owner, token.body)
    }
    const img = token.name.toLowerCase() === 'img'
    for (const [name, value] of readAttrs(token.attrs)) {
      const src = decodeEntities(value)
      if (
        mediaPlaceholder(token.name, name, src) ||
        (src.includes('{{') && this.schemaImages.get(token.name)?.has(name))
      ) {
        this.dynamic.add(owner)
        continue
      }
      const source = img && name === 'src'
      if (source && src) add(edges, owner, 'url:' + value)
      if (imageQuery(src) || (!source && possibleImagePath(src))) {
        if (img && name === 'srcset') {
          const variants = this.variants.get(readAttr(token.attrs, 'src') ?? '')
          if (variants && src.split(', ').every((candidate) => variants.has(candidate))) continue
        }
        // Lists, metadata and embedded URLs cannot safely be treated as one img source.
        if (name.endsWith('srcset') && src.includes(',')) this.dynamic.add(owner)
        else add(edges, owner, 'opaque:' + src)
      }
    }
  }

  image = (route: string | undefined, token: HtmlToken) => {
    this.media(this.instances, route === undefined ? shell : publicPathFromSlug(route), token)
  }

  instance({ name, attrs, route }: ComposeInstance) {
    const path = route === undefined ? shell : publicPathFromSlug(route)
    add(this.instances, path, component(name))
    if (name === 'Image' && attrs.src) add(this.instances, path, 'image:' + attrs.src)
  }

  // Match generated owners once, without re-rendering an index or scanning all posts per tag.
  posts(posts: ContentRoute[]) {
    for (const post of posts) {
      add(this.references, 'generated:posts-index', post.source)
      if (post.tags.length) add(this.references, 'generated:tags-index', post.source)
      for (const tag of post.tags) add(this.references, 'generated:tag:' + slugify(tag), post.source)
    }
  }

  route(owner: RouteOwner, links: string[], alternates: readonly Alternate[] = []) {
    const path = publicPathFromSlug(owner.slug)
    for (const { canonical } of alternates) {
      const target = decodePath(new URL(canonical).pathname)
      if (target !== path) add(this.incoming, target, path)
    }
    for (const link of links) {
      const target = link.replace(/\/index\.html$/, '/')
      add(this.incoming, target.endsWith('/') ? target : target + '/', path)
    }
    const segments = owner.slug.split('/')
    while (segments.length > 1) {
      segments.pop()
      add(this.descendants, '/' + segments.join('/') + '/', path)
    }
    this.routes.push(owner)
    if (owner.kind !== 'generated') return
    const template =
      owner.source === 'generated:posts-index'
        ? 'posts-index.html'
        : owner.source.startsWith('generated:tag:')
          ? 'tags.html'
          : undefined
    if (template && this.known.has('src/templates/' + template))
      add(this.reads, owner.source, 'src/templates/' + template)
  }

  result(siteUrl: string) {
    const direct: Edges = new Map()
    const potential: Edges = new Map()
    const uncertain = new Set<string>()
    const visit = (path: string, source: string) => {
      if (this.dynamic.has(path)) uncertain.add(path)
      const record = (key: string, possible = false) => {
        if (key.startsWith('url:') || key.startsWith('opaque:')) {
          const image = imageSource(key, path, siteUrl)
          if (image === undefined) return
          if (image === null) {
            uncertain.add(path)
            return
          }
          if (image.uncertain) uncertain.add(path)
          key = image.key
        }
        const file = key.startsWith('image:') ? this.masters.get(key.slice(6)) : key
        if (!file) {
          uncertain.add(path)
          return
        }
        if (!possible) this.known.add(file)
        add(possible ? potential : direct, file, path)
      }
      // Follow each edge kind independently. A dormant component may refer back to itself.
      function expand(edges: Edges, inputs: Set<string>, possible = false) {
        for (const input of inputs) {
          for (const item of edges.get(input) ?? []) {
            record(item, possible)
            inputs.add(item)
          }
        }
      }
      if (!source.startsWith('generated:')) record(source)
      expand(this.references, new Set([source]))
      const inputs = new Set([source])
      for (const item of this.instances.get(path) ?? []) {
        record(item)
        inputs.add(item)
      }
      expand(this.reads, inputs)
      expand(this.written, inputs, true)
      for (const item of inputs) {
        if (this.dynamic.has(item)) uncertain.add(path)
        for (const data of this.reads.get(item) ?? []) record(data, true)
      }
    }
    visit(shell, shell)
    for (const owner of this.routes) {
      const path = publicPathFromSlug(owner.slug)
      visit(path, owner.source)
      if (owner.kind !== 'static' && this.known.has(config)) add(direct, config, path)
    }
    const routes = this.routes
      .map(({ slug, kind, source }) => ({ path: publicPathFromSlug(slug), kind, source }))
      .sort((a, b) => a.path.localeCompare(b.path))
    return {
      routes,
      uncertainImages: [...uncertain].sort(),
      lookup: (file: string) => {
        const state = status(this.root, file, this.known.has(file))
        const used = direct.get(file) ?? new Set<string>()
        const possible = potential.get(file) ?? new Set<string>()
        const global = this.styles.has(file) || file === 'src/site.json'
        const related = (edges: Edges) => [...new Set([...used].flatMap((path) => [...(edges.get(path) ?? [])]))].sort()
        const effects = ['bundles', 'discovery', 'links']
        const descendants = related(this.descendants)
        if (descendants.length) effects.push('ancestor-titles')
        if (uncertain.size && this.masters.get(basename(file, extname(file))) === file) effects.push('uncertain-images')
        if (this.opaque) effects.push('opaque-loaders')
        if (
          state !== 'known' ||
          global ||
          used.has(shell) ||
          possible.has(shell) ||
          this.opaque ||
          effects.includes('uncertain-images') ||
          !used.size
        )
          effects.push('full-build')
        return {
          status: state,
          descendants,
          linkedFrom: related(this.incoming),
          direct: [...used].filter((path) => path !== shell).sort(),
          potential: [...possible].filter((path) => path !== shell && !used.has(path)).sort(),
          shell: used.has(shell) ? 'direct' : possible.has(shell) ? 'potential' : undefined,
          style: this.styles.has(file) ? 'global' : this.routeStyles.has(file) ? 'route' : undefined,
          global,
          effects,
        }
      },
    }
  }
}
