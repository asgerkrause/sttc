import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { prepareComponents } from '../build/components'
import { createComposer } from '../build/compose'
import { extractRouteStyleBlocks } from '../build/extract-css'
import { extractRouteTopScripts } from '../build/extract-js'
import { extractTemplateData } from '../build/template-data'
import { withSite } from './site'

const frameworkRoot = join(import.meta.dir, '..')
const repoRoot = join(import.meta.dir, '..', '..')
const scaffoldPath = join(frameworkRoot, 'build', 'scaffold.ts')
const binPath = join(frameworkRoot, 'cli', 'sttc.ts')

type RunResult = { code: number; stdout: string; stderr: string }

async function tempProject(prefix = 'snz-scaffold-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function runBun(entry: string, args: string[], cwd: string): Promise<RunResult> {
  const proc = Bun.spawn(['bun', entry, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    env: process.env,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

async function runScaffold(args: string[], cwd: string) {
  return runBun(scaffoldPath, args, cwd)
}

describe('CLI exploration', () => {
  test('help exits before creating, overwriting, serving or building a site', async () => {
    const dir = await tempProject()
    try {
      for (const args of [
        ['--help'],
        ['-h'],
        ['help'],
        ['help', 'check'],
        ['create', 'site', '--help'],
        ['new', 'route', 'work', '--force', '-h'],
        ['new', 'cms', '--help'],
        ['skills', 'sync', '--help'],
        ['build', '--help'],
        ['check', '-h'],
        ['doctor', '--help'],
        ['preview', '--help'],
        ['dev', '--help'],
      ]) {
        const result = await runBun(binPath, args, dir)
        expect(result.code, args.join(' ')).toBe(0)
        expect(result.stdout).toContain('sttc')
        expect(result.stderr).toBe('')
      }
      expect(await readdir(dir)).toEqual([])
      expect((await runBun(binPath, ['help', 'unknown'], dir)).code).toBe(1)
      expect((await runBun(binPath, ['unknown', '--help'], dir)).code).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('accepts Bun’s option separator before scaffold flags', async () => {
    const dir = await tempProject()
    try {
      for (const args of [
        ['route', 'work', '--', '--force'],
        ['collection', 'projects', '--', '--route', 'work/{slug}'],
      ]) {
        const result = await runBun(binPath, ['new', ...args], dir)
        expect(result.code, result.stderr).toBe(0)
      }
      expect(await readFile(join(dir, 'content/collections.json'), 'utf8')).toContain('work/{slug}')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('skills sync distinguishes missing from installed guides with the Bun separator', async () => {
    const dir = await tempProject()
    try {
      const check = () => runBun(binPath, ['skills', 'sync', '--', '--check'], dir)
      const pending = await check()
      expect(pending.code).toBe(1)
      expect(pending.stdout).toContain('missing: snz-collection')
      expect(await readdir(dir)).toEqual([])
      const installed = await runBun(binPath, ['skills', 'sync'], dir)
      expect(installed.code).toBe(0)
      expect(installed.stdout).toContain('created: snz-collection')
      expect(installed.stdout).not.toContain('missing:')
      expect((await check()).code).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('refuses unsupported arguments before writing any source', async () => {
    const dir = await tempProject()
    try {
      for (const args of [
        ['create', 'site', '--dry-run'],
        ['new', 'cms', '--dry-run'],
        ['new', 'component', 'Form', '--froce'],
        ['new', 'route', 'work', '--dry-run'],
        ['new', 'route', 'work', '--template', 'project'],
        ['new', 'collection', 'work', '--rouet', 'news/{slug}'],
        ['new', 'post', 'hello', 'world'],
        ['new', 'cms', 'help'],
        ['skills', 'sync', 'sync'],
      ]) {
        const result = await runBun(binPath, args, dir)
        expect(result.code, args.join(' ')).not.toBe(0)
        expect(result.stderr).toContain(args.find((arg) => arg.startsWith('--')) ?? args[args.length - 1])
      }
      expect(await readdir(dir)).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('collection scaffold', () => {
  test('creates custom collection config, folder, template, and PagesCMS entry', async () => {
    const dir = await tempProject()
    try {
      const result = await runScaffold(
        ['collection', 'projects', '--route', 'work/{slug}', '--template', 'project'],
        dir,
      )
      const config = JSON.parse(await readFile(join(dir, 'content', 'collections.json'), 'utf8'))
      const template = await readFile(join(dir, 'src', 'templates', 'project.html'), 'utf8')
      const pages = await readFile(join(dir, '.pages.yml'), 'utf8')

      expect(result.code).toBe(0)
      expect(config.collections[0]).toMatchObject({
        name: 'projects',
        label: 'Projects',
        path: 'content/projects',
        template: 'project.html',
        route: 'work/{slug}',
        required: ['title'],
      })
      expect(template).toContain('<SEO title="{{title}}" description="{{description}}" />')
      expect(template).toContain('{{body}}')
      expect(pages).toContain('name: projects')
      expect(result.stdout).toContain('Collection scaffold ready.')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('sttc new dispatches collection scaffold with defaults', async () => {
    const dir = await tempProject()
    try {
      const result = await runBun(binPath, ['new', 'collection', 'services'], dir)
      const config = JSON.parse(await readFile(join(dir, 'content', 'collections.json'), 'utf8'))
      expect(result.code).toBe(0)
      expect(config.collections[0].route).toBe('services/{slug}')
      expect(config.collections[0].template).toBe('service.html')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('rejects invalid collection route with clear error', async () => {
    const dir = await tempProject()
    try {
      const result = await runScaffold(['collection', 'projects', '--route', 'work'], dir)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('collection route must contain exactly one {slug} token')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('refuses a collection whose name matches a default PagesCMS entry without --force', async () => {
    const dir = await tempProject()
    try {
      const result = await runScaffold(['collection', 'brand'], dir)
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('collection "brand" already exists')
      expect(await readFile(join(dir, '.pages.yml'), 'utf8')).not.toContain('path: content/brand')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('create template surface', () => {
  test('one-package create skips generated and install artifacts', async () => {
    const dir = await tempProject()
    const templateRoot = join(repoRoot, 'templates', 'default')
    const artifacts = [
      join(templateRoot, 'dist'),
      join(templateRoot, 'node_modules'),
      join(templateRoot, '.snz'),
      join(templateRoot, 'bun.lock'),
    ]
    try {
      await mkdir(join(templateRoot, 'dist'), { recursive: true })
      await writeFile(join(templateRoot, 'dist', 'ignored.html'), 'ignored')
      await mkdir(join(templateRoot, 'node_modules'), { recursive: true })
      await mkdir(join(templateRoot, '.snz'), { recursive: true })
      await writeFile(join(templateRoot, '.snz', 'components-catalog.md'), '# ignored\n')
      await writeFile(join(templateRoot, 'bun.lock'), 'ignored')
      const target = join(dir, 'site')
      const result = await runBun(binPath, ['create', target], repoRoot)
      expect(result.code).toBe(0)
      for (const artifact of ['dist', 'node_modules', '.snz/components-catalog.md', 'bun.lock']) {
        expect(await Bun.file(join(target, artifact)).exists()).toBe(false)
      }
    } finally {
      for (const artifact of artifacts) await rm(artifact, { recursive: true, force: true })
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('ships exactly seven components and the flat Craft v3 package', async () => {
    const root = join(repoRoot, 'templates', 'default')
    const components = (await readdir(join(root, 'src', 'components'))).filter((file) => file.endsWith('.html')).sort()
    const styles = await readFile(join(root, 'src', 'styles.css'), 'utf8')
    const globalStyles = await readFile(join(root, 'src', 'styles', 'global.css'), 'utf8')
    const tokens = await readFile(join(root, 'src', 'styles', 'tokens.css'), 'utf8')
    const css = await readFile(join(root, 'src', 'styles', 'crft.css'), 'utf8')
    const manifest: unknown = JSON.parse(await readFile(join(root, 'src', 'styles', 'crft-manifest.json'), 'utf8'))
    expect(components).toEqual([
      'Footer.html',
      'Grid.html',
      'Header.html',
      'Image.html',
      'Logo.html',
      'Section.html',
      'Video.html',
    ])
    expect(styles).toBe('@import "/assets/css/global.css";\n')
    expect(globalStyles).toContain('@layer reset, base, tokens, type, layout, grid, motion, utility, project;')
    expect(globalStyles).toContain('@import "./tokens.css";')
    expect(globalStyles).toContain('@import "./crft.css";')
    expect(globalStyles).not.toContain('./layers/')
    expect(await readdir(join(root, 'src', 'styles'))).not.toContain('layers')
    expect(manifest).toMatchObject({
      contractVersion: 3,
      packagingVersion: 1,
      layers: ['base', 'tokens', 'type', 'layout', 'grid', 'motion', 'utility'],
      fonts: false,
    })
    expect(tokens).toContain('Craft semantic contract: 3.')
    expect(css).toContain('Craft semantic contract: 3.')
    expect(css).toContain(':where(h3, h4, h5, h6),')
    expect(css).toContain('font-size: var(--h3-size)')
    expect(css).toContain('section > .c { container: container / inline-size; }')
    expect(css).toContain('[g]>[c$="12"]')
    expect(css).toContain('[g]>[r$="4"]')
    expect(css).not.toMatch(/\[(?:t|s|x|y)(?:[~|^$*]?=|\])/)
    expect(css).not.toContain('data-skin')
  })

  test('Section and Grid preserve inputs while rendering Craft v3 hooks', async () => {
    const templateRoot = join(repoRoot, 'templates', 'default')
    // The dogfood carries Section but not Grid; the starter carries both.
    for (const root of [repoRoot, templateRoot]) {
      const withGrid = root === templateRoot
      const { templates, schemas } = await prepareComponents(join(root, 'src', 'components'), root)
      const composer = createComposer(templates, schemas, () => ({}))
      const grids = withGrid
        ? '<Grid>Default grid</Grid><Grid cols="3-2" x="2-1" y="2-1" order="f-a-l">Nested grid</Grid>'
        : '<p>Large</p>'
      const html = await composer.prepareRouteSource(
        `
<Section id="default" label="Overview"><p>Default</p></Section>
<Section id="small" c="sm"><p>Small</p></Section>
<Section id="large" c="lg">${grids}</Section>`,
        {
          slug: 'example',
          fileHint: 'src/pages/example.html',
        },
      )
      expect(html).toContain('<section id="default" aria-label="Overview">')
      expect(html).toContain('<div class="c"><p>Default</p></div>')
      expect(html).toContain('<div class="c sm"><p>Small</p></div>')
      expect(html).toContain('<div class="c lg">')
      if (withGrid) {
        expect(html).toContain('<div g>Default grid</div>')
        expect(html).toContain('<div g="3-2" c="2-1" r="2-1" o="f-a-l">Nested grid</div>')
        expect(html).not.toMatch(/\s[xy]=/)
      }
    }
  })

  test('Header keeps navigation layout in bounded component CSS', async () => {
    for (const root of [repoRoot, join(repoRoot, 'templates', 'default')]) {
      const { templates, schemas, data, cssBlocks } = await prepareComponents(join(root, 'src', 'components'), root)
      const composer = createComposer(templates, schemas, () => ({}), undefined, undefined, data)
      const html = await composer.prepareShellSource('<Header />')
      const css = cssBlocks
        .filter((block) => block.source === 'Header.html')
        .map((block) => block.css)
        .join('\n')
      expect(html).toContain('<nav aria-label="Primary">')
      expect(html).toContain('<a href="/">Home</a>')
      expect(html).not.toMatch(/\s[cs](?:=|>)/)
      expect(css).toMatch(/body\s*>\s*header\s*\{/)
      expect(css).toContain('display: flex;')
      expect(css).toContain('flex-wrap: wrap;')
      expect(css).toContain('align-items: center;')
      expect(css).toContain('justify-content: space-between;')
    }
  })

  test('dogfood and starter routes use identified sections and current hooks', async () => {
    for (const root of [repoRoot, join(repoRoot, 'templates', 'default')]) {
      const { templates, schemas, data } = await prepareComponents(join(root, 'src', 'components'), root)
      const composer = createComposer(templates, schemas, () => ({}), undefined, undefined, data)
      const pages = join(root, 'src', 'pages')
      for await (const file of new Bun.Glob('**/*.html').scan(pages)) {
        const raw = await readFile(join(pages, file), 'utf8')
        const route = await extractTemplateData(raw, { file, projectRoot: root })
        const { html: body } = extractRouteStyleBlocks(extractRouteTopScripts(route.html, file).body)
        const html = await composer.prepareRouteSource(body, {
          slug: file.replace(/\.html$/, ''),
          fileHint: file,
          data: route.data,
        })
        const ids: string[] = []
        const allIds: string[] = []
        const forbidden: string[] = []
        new HTMLRewriter()
          .on('main > section', {
            element(element) {
              ids.push(element.getAttribute('id') ?? '')
            },
          })
          .on('[id]', {
            element(element) {
              allIds.push(element.getAttribute('id') ?? '')
            },
          })
          .on('section[class], [t], [s], [x], [y], [data-skin]', {
            element(element) {
              forbidden.push(element.tagName)
            },
          })
          .transform(`<main>${html}</main>`)
        expect(ids.length, `${root}/${file}: direct main sections`).toBeGreaterThan(0)
        expect(
          ids.every((id) => id.trim().length > 0),
          `${root}/${file}: nonempty section IDs`,
        ).toBe(true)
        expect(new Set(allIds).size, `${root}/${file}: unique document IDs`).toBe(allIds.length)
        expect(forbidden, `${root}/${file}: legacy hooks or section classes`).toEqual([])
      }
    }
  })
})

describe('authoring scaffold', () => {
  test('creates nested route with basename title', async () => {
    const dir = await tempProject()
    try {
      const result = await runScaffold(['route', 'work/case-study'], dir)
      const html = await readFile(join(dir, 'src', 'pages', 'work', 'case-study.html'), 'utf8')
      expect(result.code).toBe(0)
      expect(html).toContain('<SEO title="Case Study" description="..." />')
      expect(html).toContain('<Section>')
      expect(html).toContain('<h1>Case Study</h1>')
      const composer = createComposer(
        new Map([['Section', '<section>{{slot}}</section>']]),
        new Map([['Section', { description: 'Project-owned wrapper.' }]]),
        () => ({}),
      )
      expect(
        await composer.prepareRouteSource(html, {
          slug: 'work/case-study',
          fileHint: 'src/pages/work/case-study.html',
        }),
      ).toContain('<section>')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('only supplies a section ID when the project declares a plain id input', async () => {
    const dir = await tempProject()
    try {
      const file = join(dir, 'src/components/Section.html')
      await mkdir(join(dir, 'src/components'), { recursive: true })
      const starter = await readFile(join(repoRoot, 'templates/default/src/components/Section.html'), 'utf8')
      for (const source of [
        starter,
        '<!-- @desc Local wrapper. --><section>{{slot}}</section>',
        '<!-- @attr id=[alpha|beta] Section. --><section id="{{id}}">{{slot}}</section>',
      ]) {
        await writeFile(file, source)
        expect((await runScaffold(['route', 'work/case-study', '--force'], dir)).code).toBe(0)
        const route = await readFile(join(dir, 'src/pages/work/case-study.html'), 'utf8')
        expect(route).toContain(source === starter ? '<Section id="case-study-section">' : '<Section>')
      }
      await writeFile(file, '<!-- @unknown example --><section>{{slot}}</section>')
      const invalid = await runScaffold(['route', 'about'], dir)
      expect(invalid.code).toBe(1)
      expect(invalid.stderr.trim()).toBe(
        'BuildError: Unknown contract tag "@unknown" (src/components/Section.html:1)\n  hint: Supported: @desc, @attr, @schema',
      )
      expect(await Bun.file(join(dir, 'src/pages/about.html')).exists()).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('creates PascalCase component', async () => {
    const dir = await tempProject()
    try {
      const ok = await runScaffold(['component', 'Hero'], dir)
      const bad = await runScaffold(['component', 'hero'], dir)
      const html = await readFile(join(dir, 'src', 'components', 'Hero.html'), 'utf8')
      expect(ok.code).toBe(0)
      expect(html).toContain('@desc Hero — TODO describe what this component does.')
      expect(bad.code).toBe(1)
      expect(bad.stderr).toContain('component name must be PascalCase (got "hero")')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('component demo uses a native identified section without requiring Section', async () => {
    const dir = await tempProject()
    try {
      const page = join(dir, 'src', 'pages', 'styles.html')
      await mkdir(join(dir, 'src', 'pages'), { recursive: true })
      await writeFile(page, '<h1>Styles</h1>\n')
      const first = await runScaffold(['component', 'Hero', '--demo'], dir)
      const again = await runScaffold(['component', 'Hero', '--force', '--demo'], dir)
      const html = await readFile(page, 'utf8')
      expect(first.code).toBe(0)
      expect(again.code).toBe(0)
      expect(html).toContain('<section id="hero-demo-section"><Hero title="Hero demo">Demo content.</Hero></section>')
      const { templates, schemas } = await prepareComponents(join(dir, 'src', 'components'), dir)
      const composer = createComposer(templates, schemas, () => ({}))
      const rendered = await composer.prepareRouteSource(html, { slug: 'styles', fileHint: 'src/pages/styles.html' })
      expect(rendered).toContain('<h2 id="hero-demo">Hero demo</h2>')
      const ids: string[] = []
      new HTMLRewriter()
        .on('[id]', {
          element(element) {
            ids.push(element.getAttribute('id') ?? '')
          },
        })
        .transform(rendered)
      expect(new Set(ids).size).toBe(ids.length)
      expect(rendered.match(/id="hero-demo-section"/g)).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('lets scaffolds follow collection route and slug changes without editing SEO', async () => {
    await withSite({ 'src/components/Section.html': '<section>{{slot}}</section>' }, async (site) => {
      expect((await runScaffold(['cms'], site.dir)).code).toBe(0)
      expect((await runScaffold(['collection', 'projects'], site.dir)).code).toBe(0)
      await site.write({
        'content/collections.json': JSON.stringify({
          collections: [
            { name: 'posts', route: 'journal/{slug}' },
            { name: 'projects', path: 'content/projects', route: 'work/{slug}', template: 'project.html' },
          ],
        }),
        'content/posts/story.md': '---\ntitle: Story\ndescription: A story.\ndate: 2026-01-15\n---\n\nBody.',
        'content/projects/file.md': '---\ntitle: Case\nslug: study\ndescription: A case.\n---\n\nBody.',
      })
      await site.build()
      for (const route of ['journal/story', 'work/study']) {
        expect(await site.dist(`${route}/index.html`)).toContain(
          `rel="canonical" href="https://fixture.test/${route}/"`,
        )
        expect(await site.dist('sitemap.xml')).toContain(`https://fixture.test/${route}/`)
      }
      expect(await site.dist('feed.xml')).toContain('https://fixture.test/journal/story/')
    })
  })

  test('cms scaffold remains opt-in', async () => {
    const dir = await tempProject()
    try {
      const cms = await runScaffold(['cms'], dir)
      const post = await runScaffold(['post', 'smoke-post'], dir)
      expect(cms.code).toBe(0)
      expect(cms.stdout).toContain('CMS scaffold ready')
      expect(post.code).toBe(0)
      expect(await readFile(join(dir, 'src', 'templates', 'post.html'), 'utf8')).toContain(
        '<SEO title="{{title}}" description="{{description}}" />',
      )
      expect(await readFile(join(dir, 'content', 'posts', 'smoke-post.md'), 'utf8')).toContain('title: Smoke Post')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
