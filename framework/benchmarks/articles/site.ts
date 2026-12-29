import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const site = {
  name: 'Tide Log',
  url: 'https://tide.invalid',
  description: 'Daily observations from the north breakwater.',
  locale: 'en',
  scroll: 'native',
}

export const posts = Array.from({ length: 1000 }, (_, i) => {
  const id = 1000 - i
  const slug = 'watch-' + id
  const date = new Date(Date.UTC(2023, 0, id)).toISOString().slice(0, 10)
  const title = 'Harbor watch ' + id
  const description = 'Buoy readings for watch ' + id + ' at the north breakwater.'
  const body = `The gauge reached **${80 + ((id * 17) % 93)} cm** on ${date}.\n\n[All watches](/insights/)`
  return { slug, path: '/insights/' + slug + '/', date, title, description, body }
})
export const target = posts[500]
export const revised = 'High water at watch 500'

const head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
const styles = 'body{max-width:42rem;margin:2rem auto;padding:0 1rem;font:1rem/1.6 system-ui}li{margin-block:.5rem}'
const home = '<h1>Tide Log</h1><a href="/insights/">All watches</a>'
const sttc = {
  'src/site.json': JSON.stringify(site),
  'src/styles.css': styles,
  'src/app.ts': '',
  'src/shell.html': `<!doctype html><html lang="en"><head>${head}<script src="/router.js" type="module"></script><script src="/assets/js/app.js" type="module"></script></head><body><main></main></body></html>`,
  'src/pages/404.html': '<head><SEO title="Missing" description="Watch unavailable." /></head><h1>Missing</h1>',
  'src/pages/index.html': `<head><SEO title="Tide Log" description="${site.description}" /></head>${home}`,
  'src/templates/post.html': `<head><SEO title="{{title}}" description="{{description}}" /></head>
<article><h1>{{title}}</h1><time datetime="{{date}}">{{date}}</time>{{body}}</article>`,
  'src/templates/posts-index.html': `<head><SEO title="Watches" description="${site.description}" /></head>
<h1>Watches</h1><ol>{#each posts as post}<li><a href="{{post.path}}">{{post.title}}</a></li>{/each}</ol>`,
}

const astro = {
  'src/content.config.ts': `import { defineCollection } from 'astro:content'
import { glob } from 'astro/loaders'
export const collections = { posts: defineCollection({ loader: glob({ base: './content/posts', pattern: '*.md' }) }) }`,
  'src/posts.ts': `import { getCollection } from 'astro:content'
export async function watches() {
  return (await getCollection('posts')).sort((a,b) => b.data.date.localeCompare(a.data.date))
}`,
  'src/Layout.astro': `---
import './styles.css'
const { title, description = '${site.description}' } = Astro.props
---
<!doctype html><html lang="en"><head>${head}
<title>{title}</title><meta name="description" content={description}>
<link rel="canonical" href={'${site.url}' + Astro.url.pathname}>
</head><body><main><slot /></main></body></html>`,
  'src/styles.css': styles,
  'src/pages/404.astro': `---
import Layout from '../Layout.astro'
---
<Layout title="Missing" description="Watch unavailable."><h1>Missing</h1></Layout>`,
  'src/pages/index.astro': `---
import Layout from '../Layout.astro'
---
<Layout title="Tide Log">${home}</Layout>`,
  'src/pages/insights/index.astro': `---
import Layout from '../../Layout.astro'
import { watches } from '../../posts'
---
<Layout title="Watches"><h1>Watches</h1><ol>{(await watches()).map(post =>
  <li><a href={'/insights/' + post.id + '/'}>{post.data.title}</a></li>)}</ol></Layout>`,
  'src/pages/insights/[slug].astro': `---
import Layout from '../../Layout.astro'
import { getCollection, render } from 'astro:content'
export async function getStaticPaths() {
  return (await getCollection('posts')).map(post => ({ params: { slug: post.id }, props: { post } }))
}
const { post } = Astro.props
const { Content } = await render(post)
const { title, description, date } = post.data
---
<Layout title={title} description={description}><article><h1>{title}</h1><time datetime={date}>{date}</time><Content /></article></Layout>`,
  'src/pages/feed.json.ts': `import { watches } from '../posts'
export async function GET() {
  const home_page_url = '${site.url}'
  const items = (await watches()).map(({ id, data, body }) => {
    const url = home_page_url + '/insights/' + id + '/'
    return { id: url, url, title: data.title, content_text: body, summary: data.description,
      date_published: new Date(data.date).toISOString(), tags: [] }
  })
  return Response.json({ version: 'https://jsonfeed.org/version/1.1', title: 'Tide Log', home_page_url,
    feed_url: home_page_url + '/feed.json', description: '${site.description}', language: 'en', items })
}`,
}

function command(dir: string, ...args: string[]) {
  const start = performance.now()
  const proc = Bun.spawnSync([process.execPath, ...args], {
    cwd: dir,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', SNZ_DEV: undefined },
  })
  assert.equal(proc.exitCode, 0, proc.stdout.toString().slice(-800) + proc.stderr.toString().slice(-2000))
  return Math.round(performance.now() - start)
}

export function prepare(dir: string, stack: 'sttc' | 'astro') {
  mkdirSync(dir)
  const files: Record<string, number> = {}
  for (const [file, source] of Object.entries(stack === 'astro' ? astro : sttc)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), source)
    files[file] = Buffer.byteLength(source)
  }
  mkdirSync(join(dir, 'content/posts'), { recursive: true })
  let markdownBytes = 0
  for (const { slug, date, title, description, body } of posts) {
    const source = `---\ntitle: ${title}\ndate: "${date}"\ndescription: ${description}\n---\n${body}`
    writeFileSync(join(dir, 'content/posts', slug + '.md'), source)
    markdownBytes += Buffer.byteLength(source)
  }
  return { files, markdownBytes }
}

export function install(dir: string, stack: 'sttc' | 'astro') {
  if (stack === 'sttc') return null
  for (const name of ['package.json', 'bun.lock'])
    copyFileSync(join(import.meta.dir, '../marketing/sites/astro', name), join(dir, name))
  return command(dir, 'install', '--frozen-lockfile')
}

export function build(dir: string, stack: 'sttc' | 'astro') {
  return command(
    dir,
    stack === 'astro' ? 'node_modules/astro/bin/astro.mjs' : join(import.meta.dir, '../../cli/sttc.ts'),
    'build',
  )
}

export function edit(dir: string) {
  const path = join(dir, 'content/posts', target.slug + '.md')
  const original = readFileSync(path, 'utf8')
  assert.equal(original.split(target.title).length, 2)
  writeFileSync(path, original.replace(target.title, revised))
}
