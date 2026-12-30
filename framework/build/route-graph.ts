import type { Composer, ComposeInstance, PostBody } from './compose'
import type { TemplateContext } from './template-directives'
import { extractRouteMetadata, type RouteRecord } from './discovery'
import { BuildError } from './errors'
import { publicMarkdownPathFromSlug, routeMarkdownPathFromSlug } from '../runtime/lib/paths.js'

type RouteComposer = Pick<Composer, 'prepareRoute'>

type RouteKind = 'static' | 'content' | 'generated'

export type RouteOwner = {
  slug: string
  kind: RouteKind
  source: string
}

export type RouteGraphOptions = {
  composer: RouteComposer
  instancesFor?: (slug: string) => ComposeInstance[]
}

export type RouteComposeOptions = {
  schemas?: string[]
  lastModified?: string
  headLinks?: string[]
  data?: TemplateContext
  post?: PostBody
  index?: number
}

/** Files that every build writes at the root of dist. A route of the same name would need a folder there. */
const ROOT_FILES = new Set([
  '404.html',
  'index.html',
  'index.md',
  'llms-full.txt',
  'llms.txt',
  'robots.txt',
  'site.jsonld',
  'site.manifest.json',
  'sitemap.xml',
])

export class RouteGraph {
  #routes = new Map<string, RouteOwner>()
  /** Public routes by the Markdown files they write. */
  #markdownFiles = new Map<string, RouteOwner>()
  #composed = new Set<string>()
  #records: Array<RouteRecord | undefined> = []
  #nextIndex = 0
  #composer: RouteComposer
  #instancesFor: (slug: string) => ComposeInstance[]

  constructor(options: RouteGraphOptions) {
    this.#composer = options.composer
    this.#instancesFor = options.instancesFor ?? (() => [])
  }

  #duplicate(owner: RouteOwner, existing: RouteOwner) {
    return new BuildError(`Duplicate route slug "${owner.slug}"`, {
      file: owner.source,
      hint: `${owner.source} (${owner.kind}) conflicts with ${existing.source} (${existing.kind}) at /${owner.slug === 'index' ? '' : `${owner.slug}/`}`,
    })
  }

  #reserved(owner: RouteOwner, name: string) {
    return new BuildError(`Reserved route "/${owner.slug}/"`, {
      file: owner.source,
      hint: `The build writes its own output to /${name}. Give ${owner.source} another name.`,
    })
  }

  /** A public route also writes Markdown to /routes/<slug>.md and /<slug>/index.md. */
  #claimPublic(owner: RouteOwner) {
    if (/^assets(?:\/|$)/.test(owner.slug)) throw this.#reserved(owner, 'assets/')
    const alias = publicMarkdownPathFromSlug(owner.slug)
    for (const path of [routeMarkdownPathFromSlug(owner.slug), alias]) {
      const other = this.#markdownFiles.get(path)
      if (other) {
        const [renamed, kept] = path === alias ? [owner, other] : [other, owner]
        throw new BuildError(`Two routes write ${path}`, {
          file: renamed.source,
          hint: `${renamed.source} (${renamed.kind}) and ${kept.source} (${kept.kind}) both publish their Markdown there. Rename ${renamed.source}.`,
        })
      }
      this.#markdownFiles.set(path, owner)
    }
  }

  register(owner: RouteOwner) {
    const existing = this.#routes.get(owner.slug)
    if (existing) throw this.#duplicate(owner, existing)
    const top = owner.slug.split('/')[0] ?? ''
    if (ROOT_FILES.has(top)) throw this.#reserved(owner, top)
    this.#routes.set(owner.slug, owner)
    return owner
  }

  /** For a file at the root of dist that only some builds write. */
  reserve(name: string) {
    for (const owner of this.#routes.values()) if (owner.slug.split('/')[0] === name) throw this.#reserved(owner, name)
  }

  async compose(owner: RouteOwner, body: string, options: RouteComposeOptions = {}) {
    const existing = this.#routes.get(owner.slug)
    // A slug composes once, by its registered owner; anything else is a duplicate route.
    if (existing && this.#composed.has(owner.slug)) throw this.#duplicate(owner, existing)
    const route =
      existing && existing.kind === owner.kind && existing.source === owner.source ? existing : this.register(owner)
    this.#composed.add(route.slug)
    const { html, unlisted, renderedBody, excludeMarkdown } = await this.#composer.prepareRoute(body, {
      slug: route.slug,
      fileHint: route.source,
      headLinks: options.headLinks,
      data: options.data,
      post: options.post,
    })
    if (!unlisted && route.slug !== '404') this.#claimPublic(route)

    const { title, description, internalLinks, schemas } = extractRouteMetadata(html)
    const index = options.index ?? this.#nextIndex++
    if (index >= this.#nextIndex) this.#nextIndex = index + 1
    this.#records[index] = {
      slug: route.slug,
      title,
      description,
      components: this.#instancesFor(route.slug),
      internalLinks,
      schemas: [...new Set([...(options.schemas ?? ['WebPage']), ...schemas])],
      unlisted,
      renderedHtml: html,
      renderedBody,
      excludeMarkdown,
      lastModified: options.lastModified,
    }

    return { route, html }
  }

  get(slug: string) {
    return this.#routes.get(slug)
  }

  slugs() {
    return [...this.#routes.keys()].sort()
  }

  records() {
    return this.#records.filter((record): record is RouteRecord => !!record)
  }
}
