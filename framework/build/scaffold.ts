// CLI: bun run new <kind> <name> [--force] (components also support --demo)
//      bun run new collection <name> [--route <pattern>] [--template <name>] [--label <label>] [--force]
// kind: component | route | post | cms | collection
// route writes src/pages/*.html. cms has no name.
// collection writes config/folder/template/editor scaffold; compiler owns compile.
//
// Writes the minimum viable shape for each. Refuses to overwrite without --force.

import { mkdir, writeFile } from 'fs/promises'
import { join } from 'path'
import { parseInlineSchema } from './component-meta'
import { BuildError } from './errors'
import { exists, root } from './paths'

type Kind = 'component' | 'route' | 'post' | 'page' | 'cms' | 'collection'
const args = process.argv.slice(2)
const kind = args[0] as Kind | undefined
const name = args[1]
const force = args.includes('--force')
const demo = args.includes('--demo')

function usage(): never {
  console.error('Usage: bun run new component <name> [--force] [--demo]')
  console.error('       bun run new <route|post> <name> [--force]')
  console.error('       bun run new cms [--force]')
  console.error(
    '       bun run new collection <name> [--route <pattern>] [--template <name>] [--label <label>] [--force]',
  )
  process.exit(1)
}

if (!kind) usage()
if (kind === 'page') {
  console.error(
    'CMS pages are not supported. Use `bun run new route <slug>` for authored pages or `bun run new collection <name>` for custom records.',
  )
  process.exit(1)
}
if (!['component', 'route', 'post', 'cms', 'collection'].includes(kind)) usage()
if (kind !== 'cms' && !name) usage()

const requiredName = name ?? ''

async function writeIfMissing(path: string, content: string) {
  if ((await exists(path)) && !force) {
    console.error(`refusing to overwrite ${path} (pass --force to overwrite)`)
    process.exit(2)
  }
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
  console.log(`wrote ${path}`)
}

const options = new Map<string, string>()
for (let i = kind === 'cms' ? 1 : 2; i < args.length; i++) {
  const flag = args[i]
  if (flag === '--' || flag === '--force' || (flag === '--demo' && kind === 'component')) continue
  if (kind !== 'collection' || !['--route', '--template', '--label'].includes(flag) || options.has(flag)) {
    console.error(`Unexpected argument "${flag}" for sttc new ${kind}. Run sttc new --help.`)
    process.exit(1)
  }
  const value = args[++i]
  if (!value || value.startsWith('-')) {
    console.error(`${flag} requires a value`)
    process.exit(1)
  }
  options.set(flag, value)
}

function titleize(value: string) {
  return value
    .split('-')
    .filter(Boolean)
    .map((w) => `${w[0]?.toUpperCase() ?? ''}${w.slice(1)}`)
    .join(' ')
}

function singularize(value: string) {
  if (value.endsWith('ies')) return `${value.slice(0, -3)}y`
  if (value.endsWith('s')) return value.slice(0, -1)
  return value
}

function validateCollectionName(value: string) {
  if (/^[a-z][a-z0-9-]*$/.test(value) && value !== 'posts' && value !== 'pages') return
  console.error(`collection name must be a lowercase id and not reserved (got "${value}")`)
  process.exit(1)
}

function validateCollectionRoute(value: string) {
  const route = value.replace(/^\/+|\/+$/g, '')
  const tokenCount = route.match(/\{slug\}/g)?.length ?? 0
  if (tokenCount !== 1) {
    console.error('collection route must contain exactly one {slug} token')
    process.exit(1)
  }
  for (const part of route.split('/')) {
    if (part === '{slug}') continue
    if (/^[a-z0-9][a-z0-9-]*$/.test(part)) continue
    console.error('collection route segments must be lowercase URL-safe literals or {slug}')
    process.exit(1)
  }
  return route
}

function validateTemplateName(value: string) {
  const template = value.endsWith('.html') ? value : `${value}.html`
  if (
    !template.includes('/') &&
    !template.includes('\\') &&
    !template.includes('..') &&
    /^[a-z][a-z0-9-]*\.html$/.test(template)
  )
    return template
  console.error('collection template must be a lowercase .html filename in src/templates/')
  process.exit(1)
}

const today = new Date().toISOString().slice(0, 10)

const pagesYml = `# Pages CMS — https://pagescms.org/docs/configuration/
# Content compiles at build time. CMS uploads land in src/images and feed optimized /assets/images output.

media:
  - name: images
    label: Images
    input: src/images
    output: /assets/images
    extensions: [png, jpg, jpeg, webp]
    rename: safe

content:
  - name: editorial
    label: Content
    type: group
    items:
      - name: posts
        label: Insights
        type: collection
        path: content/posts
        format: yaml-frontmatter
        filename: "{primary}.md"
        view:
          primary: title
          sort: date
          order: desc
        fields:
          - name: title
            type: string
            required: true
          - name: date
            type: date
            required: true
          - name: description
            type: text
          - name: image
            type: image
          - name: body
            type: rich-text
            required: true
  - name: site
    label: Site settings
    type: file
    path: src/site.json
    format: json
    operations:
      delete: false
    fields:
      - name: name
        type: string
        required: true
      - name: url
        type: string
        required: true
      - name: description
        type: text
        required: true
      - name: locale
        type: string
      - name: image
        type: string
      - name: twitter
        type: string
      - name: organization
        type: object
        fields:
          - name: name
            type: string
          - name: legalName
            type: string
          - name: logo
            type: string
          - name: sameAs
            type: string
            list: true
      - name: brand
        type: object
        fields:
          - name: name
            type: string
          - name: slogan
            type: string
      - name: product
        type: object
        fields:
          - name: name
            type: string
          - name: description
            type: text
          - name: path
            type: string
          - name: image
            type: string
          - name: category
            type: string

settings:
  merge: false
`

const contentReadme = `# Content (PagesCMS)

Editors add files here via [Pages CMS](https://pagescms.org/). Paths match \`.pages.yml\`.

## Collections

| Folder | CMS label | Default URL |
| ------ | --------- | -------- |
| \`content/posts/\` | Insights | \`/insights/{slug}/\` |

Markdown renders to static HTML at build time. Supported: headings with anchors, lists, tables, blockquotes, code fences, safe links/images, and PascalCase components. Unsafe HTML and unsafe URL protocols fail the build. Authored pages live in \`src/pages/\`, not PagesCMS.

## Custom collections

Run \`bun run new collection projects --route work/{slug} --template project\` to add a custom markdown collection. The command updates \`content/collections.json\`, \`.pages.yml\`, \`content/{name}/\`, and \`src/templates/{template}.html\`.

## Site settings

\`src/site.json\` is editable in PagesCMS under **Site settings**. Rebuild after changes.
`

const postTemplate = `<head>
  <SEO title="{{title}}" description="{{description}}" />
</head>
<article>
  <header>
    <h1>{{title}}</h1>
    <p><time datetime="{{date}}">{{date}}</time></p>
  </header>
  <div>{{body}}</div>
  <footer><a href="/">← Home</a></footer>
</article>
`

function collectionTemplate(collectionName: string) {
  return `<head>
  <SEO title="{{title}}" description="{{description}}" />
</head>
<article data-collection="${collectionName}">
  <h1>{{title}}</h1>
  <div>{{body}}</div>
</article>
`
}

function collectionConfigEntry(collectionName: string, label: string, template: string, route: string) {
  return {
    name: collectionName,
    label,
    path: `content/${collectionName}`,
    template,
    route,
    required: ['title'],
    fields: [
      { name: 'title', type: 'string', required: true },
      { name: 'description', type: 'text' },
      { name: 'image', type: 'image' },
      { name: 'body', type: 'rich-text', required: true },
    ],
  }
}

type CollectionFile = { collections: unknown[] }

async function readCollectionConfig(path: string) {
  let config: CollectionFile = { collections: [] }
  if (!(await exists(path))) return config

  try {
    const parsed = JSON.parse(await Bun.file(path).text())
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.collections))
      throw new Error('expected { "collections": [] }')
    config = parsed
  } catch (err) {
    console.error(`invalid ${path}: ${err instanceof Error ? err.message : 'fix JSON syntax'}`)
    process.exit(1)
  }
  return config
}

async function writeCollectionConfig(collectionName: string, label: string, template: string, route: string) {
  const path = join(root, 'content', 'collections.json')
  const entry = collectionConfigEntry(collectionName, label, template, route)
  const config = await readCollectionConfig(path)

  const index = config.collections.findIndex(
    (item) => item && typeof item === 'object' && (item as { name?: unknown }).name === collectionName,
  )
  if (index === -1) config.collections.push(entry)
  else config.collections[index] = entry

  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`)
  console.log(`${index === -1 ? 'wrote' : 'updated'} ${path}`)
}

function pagesCollectionBlock(collectionName: string, label: string) {
  return `      - name: ${collectionName}
        label: ${label}
        type: collection
        path: content/${collectionName}
        format: yaml-frontmatter
        filename: "{primary}.md"
        view:
          primary: title
        fields:
          - name: title
            type: string
            required: true
          - name: description
            type: text
          - name: image
            type: image
          - name: body
            type: rich-text
            required: true
`
}

function pagesCollectionPattern(collectionName: string) {
  return new RegExp(`\\n      - name: ${collectionName}\\n[\\s\\S]*?(?=\\n      - name: |\\n  - name: |\\nsettings:|$)`)
}

async function upsertPagesCollection(collectionName: string, label: string) {
  const path = join(root, '.pages.yml')
  if (!(await exists(path))) await writeIfMissing(path, pagesYml)

  const current = await Bun.file(path).text()
  const block = pagesCollectionBlock(collectionName, label)
  const itemPattern = pagesCollectionPattern(collectionName)
  if (itemPattern.test(current)) {
    if (!force) {
      console.error(`collection "${collectionName}" already exists in ${path} (pass --force to replace)`)
      process.exit(2)
    }
    await writeFile(path, current.replace(itemPattern, `\n${block.trimEnd()}`))
    console.log(`updated ${path}`)
    return
  }

  const marker = '\n  - name: site\n'
  if (!current.includes(marker)) {
    console.error(`could not find editorial group in ${path}`)
    process.exit(1)
  }
  await writeFile(path, current.replace(marker, `\n${block}${marker.slice(1)}`))
  console.log(`updated ${path}`)
}

if (kind === 'cms') {
  await writeIfMissing(join(root, '.pages.yml'), pagesYml)
  await writeIfMissing(join(root, 'content', 'README.md'), contentReadme)
  await writeIfMissing(join(root, 'content', 'posts', '.gitkeep'), '')
  const imageGitkeep = join(root, 'src', 'images', '.gitkeep')
  if (!(await exists(imageGitkeep))) await writeIfMissing(imageGitkeep, '')
  await writeIfMissing(join(root, 'src', 'templates', 'post.html'), postTemplate)
  console.log('\nCMS scaffold ready.')
  console.log('Next steps:')
  console.log('- bun run new post hello-world')
  console.log('- bun run new route about')
  console.log('- bun run check')
} else if (kind === 'component') {
  if (requiredName === 'SEO') {
    console.error('SEO is a renderer directive and cannot be scaffolded as a component')
    process.exit(1)
  }
  if (!/^[A-Z][A-Za-z0-9]*$/.test(requiredName)) {
    console.error(`component name must be PascalCase (got "${requiredName}")`)
    process.exit(1)
  }
  const html = `<!--
  @desc ${requiredName} — TODO describe what this component does.
  @attr title! Heading text.
-->
<article>
  <h2>{{title}}</h2>
  <div>{{slot}}</div>
</article>
`
  await writeIfMissing(join(root, 'src', 'components', `${requiredName}.html`), html)
  if (demo) {
    const stylesPath = join(root, 'src', 'pages', 'styles.html')
    if (await exists(stylesPath)) {
      const cur = await Bun.file(stylesPath).text()
      const id = `${requiredName.toLowerCase()}-demo-section`
      if (!cur.includes(`id="${id}"`)) {
        const append = `\n<section id="${id}"><${requiredName} title="${requiredName} demo">Demo content.</${requiredName}></section>\n`
        await writeFile(stylesPath, cur + append)
        console.log(`appended demo to ${stylesPath}`)
      }
    }
  }
} else if (kind === 'route') {
  if (!/^[a-z][a-z0-9-/]*$/.test(requiredName) || requiredName.includes('//') || requiredName.endsWith('/')) {
    console.error(`route slug must be kebab-case path (got "${requiredName}")`)
    process.exit(1)
  }
  const basename = requiredName.split('/').at(-1) ?? requiredName
  const title = titleize(basename)
  const section = Bun.file(join(root, 'src/components/Section.html'))
  let sectionId = ''
  if (await section.exists()) {
    try {
      const id = parseInlineSchema(await section.text(), 'src/components/Section.html').schema.attrs?.id
      if (id && !id.enum && !id.asClass) sectionId = ` id="${basename}-section"`
    } catch (error) {
      console.error(error instanceof BuildError ? error.toPretty() : String(error))
      process.exit(1)
    }
  }
  const html = `<head>
  <SEO title="${title}" description="..." />
</head>

<Section${sectionId}>
  <h1>${title}</h1>
  <p>Route body.</p>
</Section>
`
  await writeIfMissing(join(root, 'src', 'pages', `${requiredName}.html`), html)
} else if (kind === 'post') {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(requiredName)) {
    console.error(`post slug must be kebab-case (got "${requiredName}")`)
    process.exit(1)
  }
  const md = `---
title: ${titleize(requiredName)}
date: ${today}
description: TODO
tags: []
---

Write here.
`
  await writeIfMissing(join(root, 'content', 'posts', `${requiredName}.md`), md)
} else if (kind === 'collection') {
  validateCollectionName(requiredName)
  const route = validateCollectionRoute(options.get('--route') ?? `${requiredName}/{slug}`)
  const template = validateTemplateName(options.get('--template') ?? singularize(requiredName))
  const label = options.get('--label') ?? titleize(requiredName)
  const configPath = join(root, 'content', 'collections.json')
  const templatePath = join(root, 'src', 'templates', template)
  const pagesPath = join(root, '.pages.yml')

  const config = await readCollectionConfig(configPath)
  if (
    !force &&
    config.collections.some(
      (item) => item && typeof item === 'object' && (item as { name?: unknown }).name === requiredName,
    )
  ) {
    console.error(`collection "${requiredName}" already exists in ${configPath} (pass --force to replace)`)
    process.exit(2)
  }
  if (!force && (await exists(templatePath))) {
    console.error(`refusing to overwrite ${templatePath} (pass --force to overwrite)`)
    process.exit(2)
  }
  if (
    !force &&
    (await exists(pagesPath)) &&
    pagesCollectionPattern(requiredName).test(await Bun.file(pagesPath).text())
  ) {
    console.error(`collection "${requiredName}" already exists in ${pagesPath} (pass --force to replace)`)
    process.exit(2)
  }

  await writeCollectionConfig(requiredName, label, template, route)
  await mkdir(join(root, 'content', requiredName), { recursive: true })
  if (!(await exists(join(root, 'content', requiredName, '.gitkeep'))))
    await writeFile(join(root, 'content', requiredName, '.gitkeep'), '')
  await writeIfMissing(templatePath, collectionTemplate(requiredName))
  await upsertPagesCollection(requiredName, label)

  console.log('\nCollection scaffold ready.')
  console.log('Next steps:')
  console.log(`- add markdown files in content/${requiredName}/`)
  console.log('- bun run check')
}
