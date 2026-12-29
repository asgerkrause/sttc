import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { compileContentFrom } from '../build/content'
import { BuildError } from '../build/errors'
import { writeDiscovery } from '../build/discovery'
import { createFixture, startServer } from './browser/fixture'

async function withProject(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'snz-content-'))
  try {
    await mkdir(join(dir, 'src', 'templates'), { recursive: true })
    await mkdir(join(dir, 'content'), { recursive: true })
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function writeCollectionConfig(dir: string, collections: unknown[]) {
  await writeFile(join(dir, 'content', 'collections.json'), JSON.stringify({ collections }, null, 2))
}

describe('custom content collections', () => {
  test('defaults posts to /insights/ and rejects generic CMS pages loudly', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await mkdir(join(dir, 'content', 'pages'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(
        join(dir, 'content', 'posts', 'hello-world.md'),
        '---\ntitle: Hello\ndate: 2026-05-26\ndescription: Post\n---\nPost body',
      )
      await writeFile(join(dir, 'content', 'pages', 'about.md'), '---\ntitle: About\n---\nPage body')

      await expect(compileContentFrom({ rootDir: dir, includeDrafts: false })).rejects.toThrow(
        'Generic CMS pages are not supported',
      )
      await rm(join(dir, 'content', 'pages', 'about.md'))

      const routes = await compileContentFrom({ rootDir: dir, includeDrafts: false })
      expect(routes.map((route) => [route.collection, route.slug])).toEqual([['posts', 'insights/hello-world']])
    })
  })

  test('escapes front-matter values before template substitution', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(
        join(dir, 'src', 'templates', 'post.html'),
        '<article data-title="{{title}}"><h1>{{title}}</h1><p>{{description}}</p>{{body}}</article>',
      )
      await writeFile(
        join(dir, 'content', 'posts', 'safe-post.md'),
        '---\ntitle: Bad "><img src=x onerror=alert(1)>\ndate: 2026-05-26\ndescription: Use <script>alert(1)</script> & keep safe\n---\nBody',
      )

      const [route] = await compileContentFrom({ rootDir: dir, includeDrafts: false })

      expect(route.body).not.toContain('<img src=x')
      expect(route.body).not.toContain('<script>alert(1)</script>')
      expect(route.body).toContain('data-title="Bad &quot;&gt;&lt;img src=x onerror=alert(1)&gt;"')
      expect(route.body).toContain('Use &lt;script&gt;alert(1)&lt;/script&gt; &amp; keep safe')
    })
  })

  test('rejects unsafe built-in content filenames', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(join(dir, 'content', 'posts', 'Hello World.md'), '---\ntitle: Hello\n---\nBody')

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('Unsafe content filename slug "Hello World"')
    })
  })

  test('rejects built-in posts missing date with file line and hint', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(
        join(dir, 'content', 'posts', 'missing-date.md'),
        '---\ntitle: Missing date\ndescription: Needs a date.\n---\nBody',
      )

      try {
        await compileContentFrom({ rootDir: dir })
        throw new Error('expected missing date BuildError')
      } catch (err) {
        expect(err).toBeInstanceOf(BuildError)
        const build = err as BuildError
        expect(build.message).toContain('missing "date"')
        expect(build.file).toBe('content/posts/missing-date.md')
        expect(build.line).toBe(1)
        expect(build.hint).toContain('date: YYYY-MM-DD')
      }
    })
  })

  test('rejects built-in posts missing description with file line and hint', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(
        join(dir, 'content', 'posts', 'missing-description.md'),
        '---\ntitle: Missing description\ndate: 2026-05-26\n---\nBody',
      )

      try {
        await compileContentFrom({ rootDir: dir })
        throw new Error('expected missing description BuildError')
      } catch (err) {
        expect(err).toBeInstanceOf(BuildError)
        const build = err as BuildError
        expect(build.message).toContain('missing "description"')
        expect(build.file).toBe('content/posts/missing-description.md')
        expect(build.hint).toContain('description:')
      }
    })
  })

  test('rejects built-in posts with invalid date with file line and hint', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(
        join(dir, 'content', 'posts', 'bad-date.md'),
        '---\ntitle: Bad date\ndate: 2026-02-31\ndescription: Invalid calendar day.\n---\nBody',
      )

      try {
        await compileContentFrom({ rootDir: dir })
        throw new Error('expected invalid date BuildError')
      } catch (err) {
        expect(err).toBeInstanceOf(BuildError)
        const build = err as BuildError
        expect(build.message).toContain('invalid "date"')
        expect(build.file).toBe('content/posts/bad-date.md')
        expect(build.line).toBe(3)
        expect(build.hint).toContain('real calendar date')
      }
    })
  })

  test('rejects unsafe front-matter slug overrides with the line', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(join(dir, 'content', 'posts', 'hello-world.md'), '---\ntitle: Hello\nslug: Not Safe\n---\nBody')

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('Unsafe front-matter slug "Not Safe"')
    })
  })

  test('normalizes nested CMS media refs to optimized image basename', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<img src="{{image}}">{{body}}')
      await writeFile(
        join(dir, 'content', 'posts', 'media-post.md'),
        '---\ntitle: Media\ndate: 2026-05-26\ndescription: Nested media.\nimage: /src/images/projects/hero.png\n---\n![Alt](/assets/images/nested/team.jpg)',
      )

      const [route] = await compileContentFrom({ rootDir: dir, includeDrafts: false })

      expect(route.data.image).toBe('/assets/images/hero.webp')
      expect(route.body).toContain('src="/assets/images/hero.webp"')
      expect(route.body).toContain('src="/assets/images/team.webp"')
    })
  })

  test('rejects unsupported CMS media extensions in front-matter and body', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(
        join(dir, 'content', 'posts', 'bad-media.md'),
        '---\ntitle: Bad media\ndate: 2026-05-26\ndescription: Bad media.\nimage: /src/images/file.svg\n---\nBody',
      )

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow(
        'Unsupported CMS media reference "/src/images/file.svg"',
      )
    })
  })

  test('compiles configured project collection through custom template', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          label: 'Projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
          required: ['title', 'client'],
        },
      ])
      await writeFile(
        join(dir, 'src', 'templates', 'project.html'),
        '<article data-collection="{{collection}}" data-base="{{basename}}"><h1>{{title}}</h1><p>{{client}}</p>{{body}}</article>',
      )
      await writeFile(
        join(dir, 'content', 'projects', 'acme.md'),
        '---\ntitle: Acme Redesign\nclient: Acme\ndescription: Case study\n---\n## Challenge\n\nShip fast.',
      )

      const routes = await compileContentFrom({ rootDir: dir, includeDrafts: false })
      const project = routes[0]

      expect(project.slug).toBe('work/acme')
      expect(project.source).toBe('content/projects/acme.md')
      expect(project.collection).toBe('projects')
      expect(project.body).toContain('data-collection="projects"')
      expect(project.body).toContain('data-base="acme"')
      expect(project.body).toContain('<h2 id="challenge">Challenge</h2>')
    })
  })

  test('renders content template each blocks from front-matter arrays', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])
      await writeFile(
        join(dir, 'src', 'templates', 'project.html'),
        '<ul>{#each services as service, i}<li data-i="{{i}}"><b>{{service.title}}</b><span>{{service.body}}</span></li>{/each}</ul>{{body}}',
      )
      await writeFile(
        join(dir, 'content', 'projects', 'acme.md'),
        '---\ntitle: Acme\nservices:\n  - title: Strategy\n    body: Positioning\n  - title: Build\n    body: "<script>bad()</script>"\n---\nBody',
      )

      const [route] = await compileContentFrom({ rootDir: dir, includeDrafts: false })

      expect(route.body).toContain('<li data-i="0"><b>Strategy</b><span>Positioning</span></li>')
      expect(route.body).toContain('<li data-i="1"><b>Build</b><span>&lt;script&gt;bad()&lt;/script&gt;</span></li>')
      expect(route.body).toContain('<p>Body</p>')
    })
  })

  test('renders content template else branches', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])
      await writeFile(
        join(dir, 'src', 'templates', 'project.html'),
        '{#if image}<img src="{{image}}">{:else}<p>No image</p>{/if}{{body}}',
      )
      await writeFile(join(dir, 'content', 'projects', 'acme.md'), '---\ntitle: Acme\n---\nBody')

      const [route] = await compileContentFrom({ rootDir: dir, includeDrafts: false })

      expect(route.body).toContain('<p>No image</p>')
      expect(route.body).not.toContain('<img')
    })
  })

  test('rejects content each blocks for non-array sources', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])
      await writeFile(join(dir, 'src', 'templates', 'project.html'), '{#each title as item}<p>{{item}}</p>{/each}')
      await writeFile(join(dir, 'content', 'projects', 'acme.md'), '---\ntitle: Acme\n---\nBody')

      await expect(compileContentFrom({ rootDir: dir, includeDrafts: false })).rejects.toThrow(
        'Component each source "title" is not an array',
      )
    })
  })

  test('rejects malformed content each blocks', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])
      await writeFile(join(dir, 'src', 'templates', 'project.html'), '{#each services}<p>Bad</p>{/each}')
      await writeFile(join(dir, 'content', 'projects', 'acme.md'), '---\ntitle: Acme\nservices: [One]\n---\nBody')

      await expect(compileContentFrom({ rootDir: dir, includeDrafts: false })).rejects.toThrow('Invalid component each')
    })
  })

  test('rejects malformed each sort clauses', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])
      await writeFile(
        join(dir, 'src', 'templates', 'project.html'),
        '{#each services sort title sideways as service}<p>{{service.title}}</p>{/each}',
      )
      await writeFile(
        join(dir, 'content', 'projects', 'acme.md'),
        '---\ntitle: Acme\nservices:\n  - title: Strategy\n---\nBody',
      )

      await expect(compileContentFrom({ rootDir: dir, includeDrafts: false })).rejects.toThrow(
        'Invalid component each sort',
      )
    })
  })

  test('rejects unknown placeholder filters', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])
      await writeFile(join(dir, 'src', 'templates', 'project.html'), '<p>{{title | upper}}</p>{{body}}')
      await writeFile(join(dir, 'content', 'projects', 'acme.md'), '---\ntitle: Acme\n---\nBody')

      await expect(compileContentFrom({ rootDir: dir, includeDrafts: false })).rejects.toThrow(
        'Unknown component placeholder filter "upper"',
      )
    })
  })

  test('rejects invalid custom route patterns', async () => {
    await withProject(async (dir) => {
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work',
        },
      ])

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow(BuildError)
      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('exactly one {slug}')
    })
  })

  test('lets collections.json declare posts with its own route and template', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeCollectionConfig(dir, [{ name: 'posts', route: 'blog/{slug}', template: 'entry.html' }])
      await writeFile(join(dir, 'src', 'templates', 'entry.html'), '<h1>{{title}}</h1>{{tagsHtml}}{{body}}')
      await writeFile(
        join(dir, 'content', 'posts', 'hello.md'),
        '---\ntitle: Hello\ndate: 2026-05-26\ndescription: Post\ntags: [R&D]\n---\nBody',
      )

      const [route] = await compileContentFrom({ rootDir: dir, includeDrafts: false })

      expect(route.collection).toBe('posts')
      expect(route.slug).toBe('blog/hello')
      expect(route.date).toBe('2026-05-26T00:00:00.000Z')
      expect(route.body).toContain('<a href="/tags/r-d/">R&amp;D</a>')
      expect(route.body).not.toContain('<Tag')
    })
  })

  test('still rejects posts without a date when declared in collections.json', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'posts'), { recursive: true })
      await writeCollectionConfig(dir, [{ name: 'posts', route: 'blog/{slug}' }])
      await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(join(dir, 'content', 'posts', 'hello.md'), '---\ntitle: Hello\ndescription: Post\n---\nBody')

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('missing "date"')
    })
  })

  test('rejects custom collections using the reserved pages name', async () => {
    await withProject(async (dir) => {
      await writeCollectionConfig(dir, [
        {
          name: 'pages',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('reserved')
    })
  })

  test('rejects custom collections outside content ownership', async () => {
    await withProject(async (dir) => {
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'src/pages',
          template: 'project.html',
          route: 'work/{slug}',
        },
      ])

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('non-built-in content subfolder')
    })
  })

  test('rejects custom collections reusing reserved content paths', async () => {
    await withProject(async (dir) => {
      for (const path of ['content/posts', 'content/pages']) {
        await writeCollectionConfig(dir, [
          {
            name: 'projects',
            path,
            template: 'project.html',
            route: 'work/{slug}',
          },
        ])

        await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('non-built-in content subfolder')
      }
    })
  })

  test('rejects duplicate generated content slugs across collections', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await mkdir(join(dir, 'content', 'services'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: '{slug}',
        },
        {
          name: 'services',
          path: 'content/services',
          template: 'service.html',
          route: '{slug}',
        },
      ])
      await writeFile(join(dir, 'src', 'templates', 'project.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(join(dir, 'src', 'templates', 'service.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(join(dir, 'content', 'projects', 'about.md'), '---\ntitle: About project\n---\nProject')
      await writeFile(join(dir, 'content', 'services', 'about.md'), '---\ntitle: About service\n---\nService')

      await expect(compileContentFrom({ rootDir: dir })).rejects.toThrow('Duplicate content route slug "/about/"')
    })
  })

  test('checks custom required front-matter fields', async () => {
    await withProject(async (dir) => {
      await mkdir(join(dir, 'content', 'projects'), { recursive: true })
      await writeCollectionConfig(dir, [
        {
          name: 'projects',
          path: 'content/projects',
          template: 'project.html',
          route: 'work/{slug}',
          required: ['title', 'client'],
        },
      ])
      await writeFile(join(dir, 'src', 'templates', 'project.html'), '<h1>{{title}}</h1>{{body}}')
      await writeFile(join(dir, 'content', 'projects', 'acme.md'), '---\ntitle: Acme\nclient:\n---\nBody')

      try {
        await compileContentFrom({ rootDir: dir })
        throw new Error('expected missing required field BuildError')
      } catch (err) {
        expect(err).toBeInstanceOf(BuildError)
        const build = err as BuildError
        expect(build.message).toContain('missing "client"')
        expect(build.line).toBe(3)
        expect(build.hint).toContain('Add client: ...')
      }
    })
  })

  test('custom content stays WebPage discovery, not BlogPosting', async () => {
    await withProject(async (dir) => {
      const distDir = join(dir, 'dist')
      await writeDiscovery(distDir, {
        site: {
          name: 'Example',
          url: 'https://example.com',
          description: 'Example site.',
        },
        routes: [
          {
            slug: 'work/acme',
            title: 'Acme',
            description: 'Case study.',
            components: [],
            internalLinks: [],
            schemas: ['WebPage'],
          },
        ],
        componentSchemas: new Map(),
        contentByslug: new Map([
          [
            'work/acme',
            {
              slug: 'work/acme',
              body: '',
              source: 'content/projects/acme.md',
              data: { title: 'Acme' },
              collection: 'projects',
              markdown: 'Body',
              tags: [],
              draft: false,
            },
          ],
        ]),
      })

      const route = JSON.parse(await readFile(join(distDir, 'routes', 'work', 'acme.json'), 'utf8'))
      expect(route.schemas).toEqual(['WebPage'])
      expect(route.extraJsonLd.map((item: { '@type': string }) => item['@type'])).not.toContain('BlogPosting')
    })
  })
})

const cases = `[
  {"name":"cases","path":"content/cases","route":"work/{slug}","template":"case.html","loader":true},
  {"name":"studios","path":"content/studios","route":"studios/{slug}","template":"studio.html","loader":true}
]`
const caseTemplate = `<article><h1>{{title}}</h1><p>{{studio.title}}</p>
{#each selected as row}<p>{{row}}</p>{/each}{{body}}</article>`
const studioTemplate = '<article><h1>{{title}}</h1>{{body}}</article>'
const caseLoader = `import type { CollectionLoader } from '@byak/sttc/framework/types/collections'
export default (({ reference, select }) => {
  const studio = reference('studio', 'studios')
  return { studio, selected: select('rows', studio.rows) }
}) satisfies CollectionLoader`
const studioLoader = `import type { CollectionLoader } from '@byak/sttc/framework/types/collections'
export default (({ data, invalid }) => {
  const rows = data.rows
  if (!Array.isArray(rows) || !rows.every(row => typeof row === 'string')) return invalid('rows', 'Expected text rows')
  return { rows }
}) satisfies CollectionLoader<{ rows: string[] }>`
const story = 'title: Harbor\nstudio: north\nrows: [1, 0]\nbody: "**Open**"'
const studio = '{\n  "title": "North & Co",\n  "rows": ["Blue", "<Green>"]\n}'

async function editorial(dir: string) {
  for (const path of ['content/studios', 'content/cases', 'src/collections', 'src/templates']) {
    await mkdir(join(dir, path), { recursive: true })
  }
  const sources = {
    'content/collections.json': cases,
    'src/templates/case.html': caseTemplate,
    'src/templates/studio.html': studioTemplate,
    'src/collections/cases.ts': caseLoader,
    'src/collections/studios.ts': studioLoader,
    'content/cases/port.yaml': story,
    'content/studios/north.json': studio,
  }
  for (const [file, text] of Object.entries(sources)) await writeFile(join(dir, file), text)
  return [cases, caseTemplate, studioTemplate, caseLoader].reduce((n, text) => n + text.split('\n').length, 0)
}

describe('typed editorial records', () => {
  test('loads forward references and ordered rows, escapes text and renders Markdown', async () => {
    await withProject(async (dir) => {
      expect(await editorial(dir)).toBeLessThanOrEqual(17)
      const [route] = await compileContentFrom({ rootDir: dir })
      expect(route?.slug).toBe('work/port')
      expect(route.body).toContain('<p>North &amp; Co</p>')
      expect(route.body).toContain('<p>&lt;Green&gt;</p><p>Blue</p>')
      expect(route.body).toContain('<strong>Open</strong>')
      await writeFile(join(dir, 'content/studios/north.json'), studio.replace('Blue', 'Red'))
      expect((await compileContentFrom({ rootDir: dir }))[0].body).toContain('<p>Red</p>')
    })
  })

  test('reports the source field for bad references, selections and target data', async () => {
    await withProject(async (dir) => {
      await editorial(dir)
      const file = 'content/cases/port.yaml'
      const compile = () => compileContentFrom({ rootDir: dir, includeDrafts: false })
      await writeFile(join(dir, file), story.replace('north', 'nort'))
      await expect(compile()).rejects.toMatchObject({ file, line: 2, message: expect.stringContaining('nort') })
      for (const rows of ['[2]', '[-1]', '[0.5]', '["1"]', '[1, 1]', '[]', '1']) {
        await writeFile(join(dir, file), story.replace('[1, 0]', rows))
        await expect(compile()).rejects.toMatchObject({ file, line: 3, message: expect.stringContaining('rows') })
      }
      await writeFile(join(dir, file), story)
      const target = 'content/studios/north.json'
      await writeFile(join(dir, target), studio.replace('"Blue"', '42'))
      await expect(compile()).rejects.toMatchObject({
        file: target,
        line: 3,
        message: expect.stringContaining('Expected text rows'),
      })
      await writeFile(join(dir, target), studio.replace('{', '{"draft":true,'))
      await expect(compile()).rejects.toMatchObject({ file, line: 2 })
      expect(await compileContentFrom({ rootDir: dir, includeDrafts: true })).toHaveLength(2)
      await writeFile(join(dir, file), story + '\ndraft: true')
      expect(await compile()).toHaveLength(0)
    })
  })
})

test('checks loader return types in a consumer project', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const repo = join(import.meta.dir, '../..')
    await mkdir(join(dir, 'node_modules/@byak'), { recursive: true })
    await symlink(repo, join(dir, 'node_modules/@byak/sttc'), 'dir')
    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, module: 'Preserve', types: [] },
        include: ['src/collections/*.ts'],
      }),
    )
    const check = () => Bun.spawnSync([process.execPath, join(repo, 'node_modules/.bin/tsc')], { cwd: dir })
    const good = check()
    expect(good.stdout.toString()).toBe('')
    expect(good.exitCode).toBe(0)
    await writeFile(join(dir, 'src/collections/studios.ts'), studioLoader.replace('string[]', 'number[]'))
    const bad = check()
    expect(bad.exitCode).not.toBe(0)
    expect(bad.stdout.toString()).toContain("Type 'string[]' is not assignable to type 'number[]'")
  })
})

test('dev rebuilds cases when the referenced record or loader changes', async () => {
  const fixture = await createFixture()
  try {
    await editorial(fixture.root)
    const server = await startServer(fixture.root, fixture.repo, 'dev')
    try {
      const read = async () => (await fetch(server.url + '/work/port/')).text()
      expect(await read()).toContain('<p>Blue</p>')
      for (const [file, text, expected] of [
        ['content/studios/north.json', studio.replace('Blue', 'Gold'), '<p>Gold</p>'],
        ['content/cases/port.yaml', story.replace('Harbor', 'Canal'), '>Canal</h1>'],
        [
          'src/collections/cases.ts',
          caseLoader.replace('return { studio', "return { title: 'Bridge', studio"),
          '>Bridge</h1>',
        ],
      ]) {
        await writeFile(join(fixture.root, file), text)
        const deadline = Date.now() + 5000
        while (!(await read()).includes(expected) && Date.now() < deadline) await Bun.sleep(50)
        expect(await read()).toContain(expected)
      }
    } finally {
      await server.stop()
    }
  } finally {
    await fixture.remove()
  }
}, 25000)

test('rejects malformed structured records, circular references and unsafe Markdown bodies', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const file = 'content/cases/port.yaml'
    const compile = () => compileContentFrom({ rootDir: dir })
    for (const raw of ['title: [', '- a', story + '\ndraft: "false"', story.replace('"**Open**"', '[]')]) {
      await writeFile(join(dir, file), raw)
      await expect(compile()).rejects.toMatchObject({ file, hint: expect.any(String) })
    }
    await writeFile(join(dir, file), story.replace('**Open**', '<script>unsafe()</script>'))
    await expect(compile()).rejects.toMatchObject({ file, line: 4 })
    await writeFile(join(dir, file), story.replace('north', 'port'))
    await writeFile(join(dir, 'src/collections/cases.ts'), caseLoader.replace("'studios'", "'cases'"))
    await expect(compile()).rejects.toMatchObject({ file, line: 2, message: expect.stringContaining('Circular') })
  })
})

test('keeps unconfigured sidecars private and supports Markdown beside yml', async () => {
  await withProject(async (dir) => {
    await mkdir(join(dir, 'content/posts'))
    await writeFile(join(dir, 'content/posts/sidecar.json'), 'invalid')
    await editorial(dir)
    await writeFile(join(dir, 'content/cases/other.yml'), story)
    await writeFile(join(dir, 'content/cases/third.md'), '---\ntitle: Third\nstudio: north\nrows: [0]\n---\n**Text**')
    const routes = await compileContentFrom({ rootDir: dir })
    expect(routes.map((route) => route.slug)).toEqual(['work/other', 'work/port', 'work/third', 'studios/north'])
    expect(routes[2].body).toContain('<strong>Text</strong>')
  })
})

test('launch still finds all four draft outputs after a draft reference breaks', async () => {
  const fixture = await createFixture()
  try {
    await editorial(fixture.root)
    const file = join(fixture.root, 'content/cases/port.yaml')
    const draft = story + '\ndraft: true'
    await writeFile(file, draft)
    const cli = (dev: boolean, ...args: string[]) =>
      Bun.spawnSync([process.execPath, join(fixture.repo, 'framework/cli/sttc.ts'), ...args], {
        cwd: fixture.root,
        env: { ...process.env, SNZ_DEV: dev ? '1' : '' },
      })
    expect(cli(true, 'build').exitCode).toBe(0)
    await writeFile(file, draft.replace('north', 'missing'))
    const check = cli(false, 'check', '--launch', '--skip-build')
    expect(check.stderr.toString().match(/port.yaml: draft content emitted/g)).toHaveLength(4)
    expect(check.exitCode).not.toBe(0)
    expect(cli(false, 'build').exitCode).toBe(0)
    expect(await Bun.file(join(fixture.root, 'dist/work/port/index.html')).exists()).toBe(false)
  } finally {
    await fixture.remove()
  }
})

test('diagnoses only top-level front matter fields', async () => {
  await withProject(async (dir) => {
    await mkdir(join(dir, 'content/posts'))
    await writeFile(join(dir, 'src/templates/post.html'), '{{title}}{{body}}')
    const file = 'content/posts/demo.md'
    for (const [source, line] of [
      ['---\nevent:\n  date: today\ntitle: X\ndescription: Y\ndate: invalid\n---', 6],
      ['---\nhero:\n  slug: demo\nslug: Bad\n---', 4],
      ['---\ndescription: Text\n---\n```\ntitle: example\n```', 1],
    ] satisfies [string, number][]) {
      await writeFile(join(dir, file), source)
      await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({ file, line })
    }
  })
})

test('nested row keys cannot shadow YAML or JSON validation lines', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const file = 'content/cases/port.yaml'
    await writeFile(join(dir, file), 'meta:\n  rows: [0]\n' + story.replace('[1, 0]', '[9]'))
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({ file, line: 5 })
    await writeFile(join(dir, file), story)
    await writeFile(
      join(dir, 'content/studios/north.json'),
      studio.replace('{', '{"meta":{"rows":[]},').replace('"Blue"', '1'),
    )
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
      file: 'content/studios/north.json',
      line: 3,
    })
  })
})

test('maps literal and escaped Markdown errors to physical source lines', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const file = 'content/cases/port.yaml'
    await writeFile(join(dir, file), story.replace('"**Open**"', '|\n  Intro\n  <script>bad()</script>'))
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({ file, line: 6 })
    await writeFile(join(dir, file), story)
    await writeFile(
      join(dir, 'content/studios/north.json'),
      studio.replace('{', '{"body":"Intro\\n<script>bad()</script>",'),
    )
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
      file: 'content/studios/north.json',
      line: 1,
    })
  })
})

test('referenced bodies keep code spans and bad media names its owner', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const file = 'content/studios/north.json'
    await writeFile(join(dir, file), studio.replace('{', '{"hero":"/src/images/a.gif",'))
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({ file, line: 1 })
    await writeFile(join(dir, file), studio.replace('{', '{"body":"`/src/images/a.gif`",'))
    expect((await compileContentFrom({ rootDir: dir }))[1].body).toContain('<code>/src/images/a.gif</code>')
  })
})

test('preserves loader exceptions and pinpoints malformed YAML', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const file = 'content/cases/port.yaml'
    await writeFile(join(dir, file), story + '\nbroken: [')
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({ file, line: 5 })
    await writeFile(join(dir, file), story)
    await writeFile(join(dir, 'src/collections/cases.ts'), "export default () => { throw new Error('schema failed') }")
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
      file,
      cause: expect.any(Error),
      frames: [{ file: 'src/collections/cases.ts' }],
    })
  })
})

test('invalid loader returns name the module and rejected promises stay handled', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const file = 'src/collections/cases.ts'
    for (const loader of [
      "async () => { throw new Error('rejected loader') }",
      'async () => ({})',
      '() => {}',
      '() => null',
      '() => []',
      '() => 42',
      '() => new Map()',
    ]) {
      await writeFile(join(dir, file), 'export default ' + loader)
      await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
        file,
        hint: expect.stringContaining('synchronously'),
      })
    }
  })
})

test('YAML flow mappings after a document marker retain physical field lines', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    const file = 'content/cases/port.yaml'
    await writeFile(join(dir, file), '---\n{title: Harbor, studio: missing, rows: [0]}')
    await expect(compileContentFrom({ rootDir: dir })).rejects.toMatchObject({
      file,
      line: 2,
      message: expect.stringContaining('missing'),
    })
  })
})

test('editor checks selected rows and Markdown references against all published template records', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    await writeFile(
      join(dir, 'src/site.json'),
      '{"name":"Example","description":"Example site","url":"https://example.org"}',
    )
    await writeFile(join(dir, 'content/studios/studio.json'), studio.replace('{', '{"slug":"north",'))
    await rm(join(dir, 'content/studios/north.json'))
    const template = 'src/templates/case.html'
    const yaml = 'content/cases/port.yaml'
    const md = 'content/cases/bay.md'
    const markdown = '---\ntitle: Bay\nstudio: north\nrows: [0]\ncredit: New\n---\nBody'
    await writeFile(join(dir, md), markdown)
    await writeFile(join(dir, 'content/cases/old.yml'), 'draft: true\nstudio: missing\nsecret: value')
    await writeFile(
      join(dir, 'src/collections/cases.ts'),
      caseLoader.replace('studio.rows)', 'studio.rows).map(label => ({ items: [{ label }] }))'),
    )
    const markup = '{#each selected as row}\n{#each row.items as item}\n{{item.label}} {{studio.title}}\n{/each}{/each}'
    await writeFile(join(dir, template), markup.replace('item.label', 'item.lbael'))
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, ...args], { cwd: dir, env: { ...process.env, SNZ_DEV: '' } })
    const command = join(import.meta.dir, '../build/editor-types.ts')
    const generate = () => run(command)
    const dev = Bun.spawnSync([process.execPath, command], { cwd: dir, env: { ...process.env, SNZ_DEV: '1' } })
    expect(dev.exitCode).toBe(1)
    expect(dev.stderr.toString()).toContain('content/cases/old.yml:2')
    expect(generate().stderr.toString()).toContain(`item.lbael" (${template}:3)`)
    await writeFile(join(dir, template), markup)
    await writeFile(join(dir, md), markdown.replace('north', 'missing'))
    expect(generate().stderr.toString()).toContain(`${md}:3`)
    await writeFile(join(dir, md), markdown)
    for (const rows of ['[2]', '[0, 0]', '[]']) {
      await writeFile(join(dir, yaml), story.replace('[1, 0]', rows))
      expect(generate().stderr.toString()).toContain(`${yaml}:3`)
    }
    await writeFile(join(dir, yaml), story)
    const good = generate()
    expect(good.stderr.toString()).toBe('')
    expect(good.exitCode).toBe(0)
    const usage = `import type { TemplateData } from './.snz/template-types'
declare const data: TemplateData['src/templates/case.html']
const label: string = data.selected[0].items[0].label
const title: string = data.studio.title
const credit: string | undefined = data.credit
const body: string = data.body`
    const check = () =>
      run(join(import.meta.dir, '../../node_modules/typescript/bin/tsc'), '--strict', '--noEmit', 'usage.ts')
    await writeFile(join(dir, 'usage.ts'), usage)
    expect(check().exitCode).toBe(0)
    await writeFile(join(dir, 'usage.ts'), usage + '\ndata.secret\ndata.credit.toUpperCase()\ndata.studio.tilte')
    const errors = check().stdout.toString()
    for (const code of ['TS2339', 'TS18048', 'TS2551']) expect(errors).toContain(code)
  })
}, 15000)

test('editor uses record fields and generated post lists without page-only bindings', async () => {
  await withProject(async (dir) => {
    await writeFile(
      join(dir, 'src/site.json'),
      '{"name":"Example","description":"Example site","url":"https://example.org"}',
    )
    const post = 'content/posts/news.md'
    const template = 'src/templates/post.html'
    await Bun.write(
      join(dir, post),
      '---\ntitle: News\ndate: 2026-03-01\ndescription: Updates\ncredit: Author\ntags: [Art]\n---\nBody',
    )
    await Bun.write(join(dir, 'src/pages/index.html'), '<a href="{{site.url}}">Home</a>')
    const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, '../build/editor-types.ts')], { cwd: dir })
    for (const source of [
      '<a href="{{site.url}}">Home</a>',
      '{#if site.name}Yes{/if}',
      '{{site.ulr}}',
      '<script type="application/json" data-snz>{"cta":{"label":"Go"}}</script>{{cta.label}}',
    ]) {
      await writeFile(join(dir, template), '\n' + source)
      const result = run()
      expect(result.exitCode).toBe(1)
      expect(result.stderr.toString()).toContain(template + ':2')
      expect(result.stderr.toString()).not.toContain('Did you mean')
    }
    await writeFile(join(dir, template), '{#each tags as site}{{site.label}}{/each}')
    for (const name of ['posts-index', 'tags']) {
      const file = 'src/templates/' + name + '.html'
      const list = '{#each posts as post}\n{{post.credit}}{/each}'
      await writeFile(join(dir, file), list.replace('credit', 'creidt'))
      expect(run().stderr.toString()).toContain(file + ':2')
      await writeFile(join(dir, file), list)
    }
    expect(run().exitCode).toBe(0)
    await writeFile(
      join(dir, 'usage.ts'),
      `import type { TemplateData } from './.snz/template-types'
declare const tags: TemplateData['src/templates/tags.html']
declare const index: TemplateData['src/templates/posts-index.html']
const fields: string[] = [tags.tag, tags.posts[0].credit, index.title, index.posts[0].credit]`,
    )
    const check = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, '../../node_modules/typescript/bin/tsc'),
        '--strict',
        '--noEmit',
        'usage.ts',
      ],
      { cwd: dir },
    )
    expect(check.exitCode, check.stdout.toString()).toBe(0)
    await writeFile(join(dir, post), '---\ntitle: News\nsite: {url: local}\n---\nBody')
    await writeFile(join(dir, template), '{{site.url}}')
    expect(run().exitCode).toBe(0)
    expect(await Bun.file(join(dir, '.snz/template-types.d.ts')).text()).toContain('"site": { "url": string }')
  })
})

test('editor recognizes draft site ownership without loading drafts or inferring their values', async () => {
  await withProject(async (dir) => {
    await editorial(dir)
    await writeFile(
      join(dir, 'src/site.json'),
      '{"name":"Example","description":"Example site","url":"https://example.org"}',
    )
    const template = 'src/templates/case.html'
    const draft = join(dir, 'content/cases/port.yaml')
    const loader = join(dir, 'src/collections/cases.ts')
    const run = () =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, '../build/editor-types.ts')], {
        cwd: dir,
        env: { ...process.env, SNZ_DEV: '' },
      })
    await writeFile(join(dir, template), '{{site.url}}')
    await writeFile(loader, 'throw new Error("draft-only module imported")')
    await rm(draft)
    expect(run().exitCode).toBe(0)
    await writeFile(draft, 'draft: true\nsite: {url: /local/, privateKey: example}\nstudio: missing')
    expect(run().exitCode).toBe(0)
    await writeFile(loader, caseLoader)
    await writeFile(join(dir, 'content/cases/live.yaml'), story)
    await writeFile(join(dir, template), '{#if site.url}{{site.url}}{/if}')
    expect(run().exitCode).toBe(0)
    const types = await Bun.file(join(dir, '.snz/template-types.d.ts')).text()
    expect(types).not.toContain('"site":')
    expect(types).not.toContain('privateKey')
    await writeFile(join(dir, 'src/templates/studio.html'), '{{site.name}}')
    expect(run().stderr.toString()).toContain('src/templates/studio.html:1')
    await writeFile(join(dir, 'src/templates/studio.html'), studioTemplate)
    await writeFile(draft, 'draft: true\nstudio: missing')
    const unrelated = run()
    expect(unrelated.exitCode).toBe(1)
    expect(unrelated.stderr.toString()).toContain(
      'No site configuration for "site.url" in content templates (src/templates/case.html:1)',
    )
    await rm(draft)
    const missing = run()
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr.toString()).toContain('optional')
  })
})
