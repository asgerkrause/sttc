import { existsSync, lstatSync } from 'fs'
import { basename, extname, join, relative, sep } from 'path'
import { publicPathFromSlug } from '../runtime/lib/paths.js'
import type { ComposeInstance } from './compose'
import type { ContentCollectionConfig, ContentRoute } from './content'
import type { ImageSourceRoot } from './images'
import { slugify } from './markdown'
import type { RouteOwner } from './route-graph'
import { htmlTokens, isComponentOpen, readAttr, type HtmlToken } from './tags'

function imageKey(src: string) {
  const name = src.match(/^\/assets\/images\/([^/]+)\.webp$/)?.[1]
  return name ? 'image:' + name : undefined
}

const shell = 'src/shell.html'
const config = 'content/collections.json'
const component = (name: string) => 'src/components/' + name + '.html'
type Edges = Map<string, Set<string>>
function add(edges: Edges, key: string, value: string) {
  const values = edges.get(key) ?? new Set<string>()
  values.add(value)
  edges.set(key, values)
}

function status(root: string, file: string, known: boolean) {
  if (/[\\:\0]/.test(file) || file.split('/').some((part) => !part || part === '.' || part === '..')) return 'unsafe'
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
  private styles = new Set<string>()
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

  images(roots: ImageSourceRoot[]) {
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

  token(file: string, token: HtmlToken, attrs?: Record<string, string>) {
    if (isComponentOpen(token) && token.name !== 'SEO') {
      add(this.written, file, component(token.name))
      if (token.name === 'Image') {
        const src = attrs ? attrs.src : readAttr(token.attrs, 'src')
        if (src && !src.includes('{')) add(this.written, file, 'image:' + src)
        else this.dynamic.add(file)
      }
    }
    if (token.kind === 'open' && token.name === 'img') {
      const key = imageKey(readAttr(token.attrs, 'src') ?? '')
      if (key) add(this.written, file, key)
    }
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

  image = (route: string | undefined, src: string) => {
    const key = imageKey(src)
    if (key) add(this.instances, route === undefined ? shell : publicPathFromSlug(route), key)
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

  route(owner: RouteOwner, links: string[]) {
    const path = publicPathFromSlug(owner.slug)
    for (const link of links) add(this.incoming, link.endsWith('/') ? link : link + '/', path)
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

  result() {
    const direct: Edges = new Map()
    const potential: Edges = new Map()
    const uncertain = new Set<string>()
    const visit = (path: string, source: string) => {
      const record = (key: string, possible = false) => {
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
