import { expect, test } from 'bun:test'
import { rm, symlink, unlink } from 'fs/promises'
import { join } from 'path'
import { findDistFile, requestPath } from '../build/dist-file'
import { diagnostic } from '../build/errors'
import { decodeEntities } from '../build/html'
import { buildWithDependencies } from '../build/index'
import { withSite, type SiteFiles } from './site'

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
)
const badge = 'src/components/Badge.html'
const page = 'src/pages/da/work/index.html'
const capture = (rootDir: string) => buildWithDependencies({ rootDir, logger: { log: () => {}, warn: () => {} } })

test('a dormant Badge remains a potential dependency until removed or activated', async () => {
  await withSite(
    {
      [page]: '<Card />',
      'src/components/Card.html': '<div>{#if show}<Badge />{/if}</div>',
      [badge]: '<b>New</b>',
    },
    async (site) => {
      const lookup = async () => (await capture(site.dir)).dependencies.lookup(badge)
      expect(await lookup()).toMatchObject({ direct: [], potential: ['/da/work/'] })
      expect(await site.dist('da/work/index.html')).not.toContain('<b>New</b>')
      await site.write({ [page]: '<Card show />' })
      await site.build()
      const independent = await site.dist('da/work/index.html')
      expect(await lookup()).toMatchObject({ direct: ['/da/work/'], potential: [] })
      expect(await site.dist('da/work/index.html')).toEqual(independent)
      expect(await site.dist('da/work/index.html')).toContain('<b>New</b>')
      await site.write({ 'src/components/Card.html': '<div><!-- <Badge /> --></div>' })
      expect(await lookup()).toMatchObject({ direct: [], potential: [], status: 'known' })
    },
  )
})

test('checked publication is byte identical with capture and keeps shell and shared inputs separate', async () => {
  const data = '<script type="application/json" data-snz src="values.json"></script>'
  const values = 'src/data/values.json'
  const image = 'src/images/nested/hero.png'
  await withSite(
    {
      [badge]: data + '<b>{{label}}</b>',
      [values]: '{"label":"New"}',
      'src/components/Header.html': '<header><Badge /></header>',
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      [image]: pixel,
      'src/styles.css': '@import "./styles/theme.css";',
      'src/styles/theme.css': '@import "./colors.css";',
      'src/styles/colors.css': 'body{color:red}',
      [page]: data + '<h1>{{label}}</h1><Image src="hero" alt="" max="640" /><style>h1{color:blue}</style>',
      'src/pages/index.html': '<Badge /><a href="/da/">Danish</a>',
      'src/pages/da.html': '<h1>Danish</h1>',
      'src/pages/other.html': '<img src="/assets/images/hero.webp" alt="">',
      'src/pages/dynamic.html': '{#if hidden}<Image src="{{asset}}" alt="" />{/if}',
      'src/pages/potential.html': '{#if hidden}<Image src="hero" alt="" />{/if}',
      'src/pages/rooms.html': '<Badge />',
    },
    async (site) => {
      const shell = 'src/shell.html'
      await site.write({
        [shell]: (await Bun.file(join(site.dir, shell)).text()).replace('<main>', '<Header /><main>'),
      })
      await site.build()
      const tree = async () => {
        const cwd = join(site.dir, 'dist')
        const files = [...new Bun.Glob('**/*').scanSync({ cwd, onlyFiles: true, dot: true })].sort()
        return Promise.all(files.map(async (file) => [file, await Bun.file(join(cwd, file)).bytes()]))
      }
      const before = await tree()
      const {
        dependencies: { lookup, uncertainImages },
      } = await capture(site.dir)
      expect(await tree()).toEqual(before)
      expect(lookup(shell)).toMatchObject({ direct: [], shell: 'direct' })
      expect(lookup('src/components/Header.html')).toMatchObject({ direct: [], shell: 'direct' })
      expect(lookup(badge)).toMatchObject({ direct: ['/', '/rooms/'], shell: 'direct' })
      expect(lookup(values)).toMatchObject({ direct: ['/', '/da/work/', '/rooms/'], shell: 'direct' })
      expect(lookup(page)).toMatchObject({ style: 'route', direct: ['/da/work/'] })
      expect(uncertainImages).toEqual(['/dynamic/'])
      expect(lookup(image).effects).toContain('uncertain-images')
      expect(lookup(image)).toMatchObject({ direct: ['/da/work/', '/other/'], potential: ['/potential/'] })
      expect(lookup('src/pages/da.html')).toMatchObject({
        direct: ['/da/'],
        descendants: ['/da/work/'],
        linkedFrom: ['/'],
      })
      for (const file of ['src/styles.css', 'src/styles/theme.css', 'src/styles/colors.css']) {
        expect(lookup(file)).toMatchObject({ global: true, style: 'global', direct: [] })
      }
    },
  )
})

test('post and generated templates include inactive branches, Markdown excludes code', async () => {
  const post = 'content/posts/work.md'
  const template = 'src/templates/post.html'
  await withSite(
    {
      [post]:
        '---\ntitle: Work\ndescription: Example\ndate: 2026-01-01\ntags: [Art]\n---\n\n<Badge />\n\n`<Sample />`\n\n```html\n<Sample />\n```',
      [template]: '<article>{#if featured}<Sample />{/if}{{body}}</article>',
      'src/templates/posts-index.html': '<div>{#if featured}<Sample />{/if}{{items}}</div>',
      'src/templates/tags.html': '<div><Badge />{{items}}</div>',
      'src/components/Sample.html': '<p>Sample</p>',
      [badge]: '<b>New</b>',
      'src/components/Section.html': '<div>{{slot}}</div>',
    },
    async (site) => {
      const {
        dependencies: { lookup, routes },
      } = await capture(site.dir)
      expect(routes).toContainEqual({ path: '/tags/art/', kind: 'generated', source: 'generated:tag:art' })
      expect(lookup(post).direct).toEqual(['/insights/', '/insights/work/', '/tags/', '/tags/art/'])
      expect(lookup(template).direct).toEqual(['/insights/work/'])
      expect(lookup('src/templates/tags.html').direct).toEqual(['/tags/art/'])
      expect(lookup(badge).direct).toEqual(['/insights/work/', '/tags/art/'])
      expect(lookup('src/components/Sample.html')).toMatchObject({
        direct: [],
        potential: ['/insights/', '/insights/work/'],
      })
      await site.write({ [template]: '<article>{#if featured}{{body}}{/if}</article>' })
      const next = await capture(site.dir)
      expect(next.dependencies.lookup(badge)).toMatchObject({ direct: ['/tags/art/'], potential: ['/insights/work/'] })
      expect(next.dependencies.lookup('src/components/Sample.html').potential).toEqual(['/insights/'])
      expect(await site.dist('insights/work/index.html')).not.toContain('<b>New</b>')
    },
  )
})

test('loader references cross records without inheriting their templates', async () => {
  const config = 'content/collections.json'
  await withSite(
    {
      [config]: JSON.stringify(
        ['cases', 'studios'].map((name) => ({
          name,
          path: 'content/' + name,
          route: name + '/{slug}',
          template: name + '.html',
          loader: true,
        })),
      ),
      'src/templates/cases.html': '<p>{{studio.title}}</p>{{body}}',
      'src/templates/studios.html': '<h1>{{title}}</h1>{{body}}',
      'src/collections/cases.ts': "export default ({reference})=>({studio:reference('studio','studios')})",
      'src/collections/studios.ts': 'export default ()=>({})',
      'content/cases/work.yaml': 'title: Work\nstudio: north',
      'content/studios/north.json': '{"title":"North"}',
    },
    async (site) => {
      const {
        dependencies: { lookup },
      } = await capture(site.dir)
      for (const file of [config, 'content/studios/north.json', 'src/collections/studios.ts']) {
        expect(lookup(file).direct).toEqual(['/cases/work/', '/studios/north/'])
      }
      expect(lookup('src/templates/studios.html').direct).toEqual(['/studios/north/'])
      expect(lookup('src/pages/index.html').effects).toContain('opaque-loaders')
      expect(await site.dist('cases/work/index.html')).toContain('<p>North</p>')
    },
  )
})

test('failed checks give no new evidence and unsafe or missing inputs require a full build', async () => {
  await withSite({ [page]: '<Badge />', [badge]: '<b>New</b>' }, async (site) => {
    const {
      dependencies: { lookup },
    } = await capture(site.dir)
    await site.write({ [page]: '<a href="/missing/">Broken</a>' })
    await expect(capture(site.dir)).rejects.toThrow()
    expect(await site.dist('da/work/index.html')).toContain('<b>New</b>')
    await site.write({ [page]: '<p>Recovered</p>', 'src/pages/new.html': '<p>New</p>' })
    await symlink('pages', join(site.dir, 'src/alias'))
    await unlink(join(site.dir, badge))
    for (const [file, status] of Object.entries({
      [badge]: 'deleted',
      'src/alias/index.html': 'symlink',
      'src/pages/new.html': 'new-or-unknown',
      'src/app.ts': 'new-or-unknown',
      'src/missing': 'missing',
      '../escape': 'unsafe',
      '/root': 'unsafe',
      'src\\pages': 'unsafe',
      'src/pages': 'unsafe',
    })) {
      expect(lookup(file).status).toBe(status)
      expect(lookup(file).effects).toContain('full-build')
    }
    expect(lookup(badge).direct).toEqual(['/da/work/'])
    const next = await capture(site.dir)
    expect(next.dependencies.lookup(badge)).toMatchObject({ status: 'missing', direct: [] })
    expect(next.dependencies.lookup('src/pages/new.html').direct).toEqual(['/new/'])
  })
})

test('image consumers resolve local URLs per route, excluding other hosts', async () => {
  const hero = 'src/images/hero.png'
  const post = (title: string, path: string) =>
    '---\ntitle: ' + title + '\ndescription: E\ndate: 2026-01-01\n---\n\n![x](' + path + ')'
  await withSite(
    {
      [hero]: pixel,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/components/Section.html': '<div>{{slot}}</div>',
      'src/templates/post.html': '<article>{{body}}</article>',
      'content/posts/relative.md': post('Relative', '../../src/images/hero.png'),
      'content/posts/absolute.md': post('Absolute', 'https://fixture.test/src/images/hero.png'),
      'src/pages/uses.html': '<Image src="hero" alt="" />',
      'content/posts/http.md': post('HTTP', 'http://fixture.test/src/images/hero.png'),
      'src/pages/http.html': '<img src="http://fixture.test/assets/images/hero.webp">',
      'src/pages/cdn.html': '<video poster="//cdn.test/assets/images/hero.webp"></video>',
      'src/pages/query.html': '<img src="/assets/images/hero.webp?v=1#x">',
      'src/pages/external.html': '<img src="https://cdn.test/assets/images/hero.webp">',
      'src/pages/dormant.html': '{#if show}<IMG src="../assets/images/hero.webp">{/if}',
    },
    async (site) => {
      const { dependencies } = await capture(site.dir)
      expect(dependencies.lookup(hero)).toMatchObject({
        direct: ['/http/', '/insights/absolute/', '/insights/http/', '/insights/relative/', '/query/', '/uses/'],
        potential: ['/dormant/'],
      })
      expect(dependencies.uncertainImages).toEqual([])
      await site.write({
        'src/pages/dynamic.html': '{#if show}<img src="{{src}}">{/if}',
        'src/templates/post.html': '<article>{#if show}<img src="{{hero}}">{/if}{{body}}</article>',
        'src/pages/compact.html': '<div style="background-image:url(/assets/images/hero.webp)"></div>',
        'src/pages/entity.html': '<video poster="/assets&#47;images/hero.webp"></video>',
        'src/pages/http-poster.html': '<video poster="http://fixture.test/assets/images/hero.webp"></video>',
        'src/pages/poster.html':
          '<script type="application/json" data-snz>{"p":"/assets/images/hero.webp"}</script>{#if x}<video poster="{{p}}"></video>{/if}',
        'src/pages/list.html':
          '<script type="application/json" data-snz>{"p":"/assets/images/hero.webp 1x"}</script>{#if x}<source srcset="{{p}}">{/if}',
        'src/pages/video.html': '<video poster="/assets/images/hero.webp"></video>',
        'src/pages/picture.html': '<picture><source srcset="/assets/images/hero.webp 1x"></picture>',
        'src/pages/seo.html':
          '<script type="application/json" data-snz>{"photo":"/assets/images/hero.webp"}</script><head><SEO image="{{photo}}" /></head><p>SEO</p>',
        'src/pages/unknown.html': '{#if show}<img src="/assets/images/missing.webp">{/if}',
      })
      const next = (await capture(site.dir)).dependencies
      expect(next.uncertainImages).toEqual([
        '/compact/',
        '/dynamic/',
        '/entity/',
        '/http-poster/',
        '/insights/absolute/',
        '/insights/http/',
        '/insights/relative/',
        '/list/',
        '/picture/',
        '/poster/',
        '/seo/',
        '/unknown/',
        '/video/',
      ])
      expect(next.lookup(hero).effects).toContain('uncertain-images')
      expect(next.lookup(hero).effects).toContain('full-build')
    },
  )
})

test('incoming links include explicit directory index files', async () => {
  await withSite(
    {
      'src/pages/da.html': '<a href="/index.html">Home</a>',
      'src/pages/index.html': '<a href="/da/index.html">Dansk</a>',
      'src/pages/other.html': '<a href="/da/">Dansk</a>',
    },
    async (site) => {
      const { dependencies } = await capture(site.dir)
      expect(dependencies.lookup('src/pages/da.html').linkedFrom).toEqual(['/', '/other/'])
      expect(dependencies.lookup('src/pages/index.html').linkedFrom).toEqual(['/da/'])
    },
  )
})

test('responsive lists use emitted variants even when a master owns a candidate filename', async () => {
  const wide = await new Bun.Image(pixel).resize(1600, 900, { fit: 'fill' }).png().bytes()
  await withSite(
    {
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/images/hero.png': wide,
      'src/images/other.png': wide,
      'src/images/hero-320.png': pixel,
      'src/pages/a.html': '<Image src="hero" alt="" max="800" />',
      'src/pages/b.html': '<Image src="other" alt="" />',
    },
    async (site) => {
      const { dependencies } = await capture(site.dir)
      expect(await site.dist('a/index.html')).toContain('hero-320w.webp 320w')
      expect(dependencies.uncertainImages).toEqual([])
      for (const [name, path] of [
        ['hero', '/a/'],
        ['other', '/b/'],
      ]) {
        const use = dependencies.lookup('src/images/' + name + '.png')
        expect(use.direct).toEqual([path])
        expect(use.effects).not.toContain('full-build')
      }
      expect(dependencies.lookup('src/images/hero-320.png').direct).toEqual([])
      await site.write({
        'src/pages/collision.html': '<img src="/assets/images/hero.webp" srcset="/assets/images/hero-320.webp 320w">',
        'src/pages/mixed.html':
          '<img src="/assets/images/hero.webp" srcset="/assets/images/hero-320.webp 320w, /assets/images/other-640.webp 640w">',
      })
      const mixed = (await capture(site.dir)).dependencies
      expect(mixed.uncertainImages).toEqual(['/collision/', '/mixed/'])
      expect(mixed.lookup('src/images/hero-320.png').effects).toContain('uncertain-images')
    },
  )
})

test('generated and authored JSON-LD retain image uncertainty beside an ordinary consumer', async () => {
  const hero = 'src/images/hero.png'
  const image = '/assets/images/hero.webp'
  const schema = (value: string) =>
    '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Thing","nested":[{"image":"' +
    value +
    '"}]}</script>'
  const escaped = schema(image.replaceAll('/', '\\/'))
  const config = { name: 'Fixture', url: 'https://fixture.test', description: 'Site', locale: 'en', scroll: 'native' }
  await withSite(
    {
      [hero]: pixel,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/pages/a.html': '<Image src="hero" alt="" />',
      'src/site.json': JSON.stringify({ ...config, brand: { name: 'Brand', logo: image } }),
    },
    async (site) => {
      const first = (await capture(site.dir)).dependencies
      expect(first.lookup(hero).direct).toEqual(['/a/'])
      expect(first.uncertainImages).toEqual(['/', '/404/', '/a/'])
      expect(first.lookup(hero).effects).toContain('full-build')
      const shell = 'src/shell.html'
      await site.write({
        'src/site.json': JSON.stringify({
          ...config,
          product: { name: 'Product', path: '/product/', description: 'Product', image },
        }),
        'src/pages/product.html': '<p>Product</p>',
        'src/components/Offer.html':
          '<!--\n @desc Offer\n @attr pic Image\n @schema Product image=pic\n-->\n<div>Offer</div>',
        'src/pages/offer.html':
          '<script type="application/json" data-snz>{"asset":"/assets/images/hero.webp"}</script><Offer pic="{{asset}}" />',
        'src/pages/head.html': '<head>' + schema(image) + '</head><p>Head</p>',
        'src/pages/escaped.html': '<head>' + escaped + '</head><p>Escaped</p>',
        'src/pages/body.html': '<p>Body</p>' + schema(image.replaceAll('/', '\\u002F')),
        'src/pages/external.html': schema('https://cdn.test' + image) + '<p>External</p>',
        [shell]: (await Bun.file(join(site.dir, shell)).text()).replace('</head>', escaped + '</head>'),
      })
      const next = (await capture(site.dir)).dependencies
      expect(next.uncertainImages).toEqual(['/body/', '/escaped/', '/head/', '/offer/', '/product/', shell])
      expect(next.lookup(hero).direct).toEqual(['/a/'])
      expect(next.lookup(hero).effects).toContain('uncertain-images')
      expect(await site.dist('product/index.html')).toContain('https://fixture.test' + image)
    },
  )
})

test('dormant media placeholders are uncertain without penalizing navigation or layout', async () => {
  const data = '<script type="application/json" data-snz>{"p":"/assets/images/hero.webp","path":"/","width":5}</script>'
  const hidden = (html: string) => data + '{#if show}' + html + '{/if}'
  await withSite(
    {
      'src/images/hero.png': pixel,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/pages/uses.html': '<Image src="hero" alt="" />',
      'src/pages/custom.html': hidden('<div style="--bg: {{p}}"></div>'),
      'src/pages/fragment.html': hidden('<div style="color:red;{{p}}"></div>'),
      'src/pages/shape.html': hidden('<div style="shape-outside:{{p}}"></div>'),
      'src/components/Offer.html':
        '<!--\n @desc Offer\n @attr pic Image\n @schema Product image=pic\n-->\n<div>Offer</div>',
      'src/pages/schema.html': hidden('<Offer pic="{{p}}" />'),
      'src/pages/style.html': hidden('<div style="background:url({{p}})"></div>'),
      'src/pages/link.html': hidden('<link href="{{p}}">'),
      'src/pages/input.html': hidden('<input type="image" src="{{p}}">'),
      'src/pages/svg.html': hidden('<svg><image xlink:href="{{p}}"/></svg>'),
      'src/pages/nav.html': data + '<a href="{{path}}" style="width:{{width}}px">Home</a>',
    },
    async (site) => {
      const { dependencies } = await capture(site.dir)
      expect(dependencies.uncertainImages).toEqual([
        '/custom/',
        '/fragment/',
        '/input/',
        '/link/',
        '/schema/',
        '/shape/',
        '/style/',
        '/svg/',
      ])
      expect(dependencies.lookup('src/images/hero.png').effects).toContain('full-build')
    },
  )
})

test('deep routes keep checker image references even when URLs miss the site root', async () => {
  const hero = 'src/images/hero.png'
  await withSite(
    {
      [hero]: pixel,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/pages/uses.html': '<Image src="hero" alt="" />',
      'content/collections.json': JSON.stringify([
        { name: 'work', path: 'content/work', route: 'da/work/{slug}', template: 'work.html' },
      ]),
      'src/templates/work.html': '<article>{{body}}</article>',
      'content/work/a.md': '---\ntitle: A\n---\n![x](../../src/images/hero.png)',
      'src/pages/da/work/x.html': '<img src="../assets/images/hero.webp">',
      'src/pages/da/work/root.html': '<img src="../../../assets/images/hero.webp">',
      'src/pages/da/work/nested.html': '<img src="/da/assets/images/hero.webp?v=1">',
      'src/pages/da/work/normalized.html': '<img src="../assets/images/../files/manual.txt">',
      'src/files/manual.txt': 'Manual',
      'src/pages/da/work/external.html': '<img src="https://cdn.test/da/assets/images/hero.webp">',
    },
    async (site) => {
      const { dependencies } = await capture(site.dir)
      expect(await site.dist('da/work/a/index.html')).toContain('src="../../assets/images/hero.webp"')
      expect(dependencies.lookup(hero).direct).toEqual(['/da/work/root/', '/uses/'])
      expect(dependencies.uncertainImages).toEqual([
        '/da/work/a/',
        '/da/work/nested/',
        '/da/work/normalized/',
        '/da/work/x/',
      ])
      expect(dependencies.lookup(hero).effects).toContain('full-build')
      await site.write({ 'src/pages/uses.html': '<p>Gone</p>', 'src/pages/da/work/root.html': '<p>Gone</p>' })
      await unlink(join(site.dir, hero))
      await expect(site.build()).rejects.toThrow('missing public asset /assets/images/hero.webp')
    },
  )
})

test('unusual URLs retain checker matches beside a direct image consumer', async () => {
  const hero = 'src/images/hero.png'
  const image = '/assets/images/hero.webp'
  const quoted = "https://cdn.test/it's" + image
  await withSite(
    {
      [hero]: pixel,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/pages/uses.html': '<Image src="hero" alt="" />',
      'src/pages/space.html': `<img src="https://cdn.test/a b${image}">`,
      'src/pages/quote.html': `<img src="${quoted}">`,
      'src/pages/poster.html': `<video poster="${quoted}"></video>`,
      'src/pages/svg.html': `<img src="data:image/svg+xml,&lt;svg&gt;&lt;image href='${image}'/&gt;&lt;/svg&gt;">`,
      'src/pages/scheme.html': `<img src="http:${image}">`,
      'src/templates/post.html': '<article>{{body}}</article>',
      'src/components/Section.html': '<div>{{slot}}</div>',
      'content/posts/quote.md': `---\ntitle: Quote\ndescription: E\ndate: 2026-01-01\n---\n\n![x](${quoted})`,
    },
    async (site) => {
      const paths = ['/insights/quote/', '/poster/', '/quote/', '/scheme/', '/space/', '/svg/']
      const { dependencies } = await capture(site.dir)
      expect(dependencies.uncertainImages).toEqual(paths)
      expect(dependencies.lookup(hero).direct).toEqual(['/uses/'])
      expect(dependencies.lookup(hero).effects).toContain('full-build')
      await site.write({ 'src/pages/uses.html': '<p>Gone</p>' })
      await unlink(join(site.dir, hero))
      await expect(site.build()).rejects.toThrow('missing public asset ' + image)
      await expect(capture(site.dir)).rejects.toThrow('missing public asset ' + image)
    },
  )
})

test('same-host image queries remain uncertain even when deletion passes checks', async () => {
  const hero = 'src/images/hero.png'
  const query = '/_vercel/image?url=%2Fassets%2Fimages%2Fhero.webp&w=640&q=75'
  await withSite(
    {
      [hero]: pixel,
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/pages/uses.html': '<Image src="hero" alt="" />',
      'src/pages/query.html': `<img src="${query}">`,
      'src/pages/schema.html': `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Thing","image":"${query}"}</script>`,
      'src/pages/poster.html': `<video poster="https://fixture.test${query.replaceAll('%2F', '%2f')}"></video>`,
      'src/pages/external.html': `<img src="https://cdn.test${query}">`,
      'src/pages/style.html': `<div style="color:#fff;background-image:url(${query})"></div>`,
      'src/pages/list.html': `<img srcset="https://cdn.test/p#a 1x, ${query} 2x">`,
      'src/pages/compact.html': `<img srcset="https://cdn.test/p,${query}">`,
      'src/pages/trim.html': `<img src="https://cdn.test${query} ">`,
      'src/pages/comma.html': `<img src="https://cdn.test/w=80,q=75${query}">`,
      'src/pages/share.html': `<a href="https://pin.test/create${query}&d=a,b">Share</a>`,
      'src/pages/ordinary.html': '<img src="/photo?label=a%20b">',
    },
    async (site) => {
      await site.build()
      const before = await site.dist('query/index.html')
      const { dependencies } = await capture(site.dir)
      expect(dependencies.uncertainImages).toEqual([
        '/compact/',
        '/list/',
        '/poster/',
        '/query/',
        '/schema/',
        '/style/',
      ])
      expect(dependencies.lookup(hero).direct).toEqual(['/uses/'])
      expect(dependencies.lookup(hero).effects).toContain('full-build')
      expect((await capture(site.dir)).dependencies.uncertainImages).toEqual(dependencies.uncertainImages)
      expect(await site.dist('query/index.html')).toEqual(before)
      await site.write({ 'src/pages/uses.html': '<p>Gone</p>' })
      await unlink(join(site.dir, hero))
      for (const dir of ['dist', '.snz']) await rm(join(site.dir, dir), { recursive: true, force: true })
      await site.build()
      expect(await site.dist('query/index.html')).toContain(query)
    },
  )
})

test('checker paths can reach an image through another asset directory', async () => {
  const hero = 'src/images/hero.png'
  const path = '/assets/files/../images/hero.webp'
  await withSite(
    {
      [hero]: pixel,
      'src/pages/uses.html': '<img src="/assets/images/hero.webp">',
      'src/pages/external.html': `<img src="https://cdn.test${path}">`,
      'src/pages/cdn.html': `<video poster="https://cdn.test${path}"></video>`,
      'src/pages/local.html': `<video poster="https://fixture.test${path}"></video>`,
      'src/pages/protocol.html': `<video poster="//fixture.test${path}"></video>`,
      'src/pages/escaped.html': `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Thing","image":"https://fixture.test${path.replace('..', '%2e%2e')}"}</script>`,
      'src/pages/list.html': `<img srcset="https://fixture.test${path} 2x">`,
      'src/pages/style.html': `<div style="background:url(https://fixture.test${path})"></div>`,
      'src/pages/anchor.html': `<a href="https://fixture.test${path}">Image</a>`,
      'src/pages/apostrophe.html': `<video poster="/assets/files/it's/../../images/hero.webp"></video>`,
      'src/pages/paren.html': '<video poster="/assets/files/a)/../../images/hero.webp"></video>',
      'src/pages/file.html': '<a href="/assets/files/my%20file.pdf">File</a>',
      'src/files/my file.pdf': 'File',
      'src/pages/schema.html': `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Thing","image":"https://cdn.test/it's${path}"}</script>`,
      'src/pages/quote.html': `<img src="https://cdn.test/it's${path}">`,
      'src/pages/poster.html': `<video poster="https://cdn.test/it's${path}"></video>`,
    },
    async (site) => {
      const { dependencies } = await capture(site.dir)
      expect(dependencies.uncertainImages).toEqual([
        '/anchor/',
        '/apostrophe/',
        '/escaped/',
        '/list/',
        '/local/',
        '/paren/',
        '/poster/',
        '/protocol/',
        '/quote/',
        '/schema/',
        '/style/',
      ])
      expect(dependencies.lookup(hero).direct).toEqual(['/uses/'])
      expect(dependencies.lookup(hero).effects).toContain('full-build')
      await site.write({ 'src/pages/uses.html': '<p>Gone</p>' })
      await unlink(join(site.dir, hero))
      await expect(site.build()).rejects.toThrow('missing public asset ' + path)
    },
  )
})

const emptySegment = '/assets/files/..//images/hero.webp'
const shortened = '/assets/files/a(/../..//images/hero.webp)/../../files/absent.svg'
for (const [variant, path] of Object.entries({
  local: emptySegment,
  'same-host': emptySegment,
  markdown: emptySegment,
  'before-parent': '/assets/files//../images/hero.webp',
  apostrophe: "/assets/files/it's/../..//images/hero.webp",
  parenthesis: '/assets/files/a)/../..//images/hero.webp',
  shortened,
  'without-empty-segment': shortened.replace('//', '/'),
  'same-host-shortened': shortened,
  'after-quote': shortened,
  'punctuation-before-parenthesis': shortened.replace('webp)', 'webp.,;)'),
  'different-image': '/assets/files/a(/../../images/hero.webp)/..//../other.webp',
})) {
  test('checker image paths: ' + variant, async () => {
    const hero = 'src/images/hero.png'
    const origin = variant.startsWith('same-host') ? 'https://fixture.test' : ''
    const src = variant === 'after-quote' ? "https://cdn.test/it's" + path : origin + path
    const markdown = variant === 'markdown'
    await withSite(
      {
        [hero]: pixel,
        'src/images/other.png': pixel,
        'src/pages/uses.html': '<img src="/assets/images/hero.webp">',
        'src/pages/external.html': `<img src="https://cdn.test${path}">`,
        'src/pages/file.html': '<img src="/assets/files/..//files/icon.svg">',
        'src/files/icon.svg': '<svg></svg>',
        ...(markdown
          ? {
              'src/templates/post.html': '<article>{{body}}</article>',
              'src/components/Section.html': '<div>{{slot}}</div>',
              'content/posts/test.md': `---\ntitle: Test\ndescription: E\ndate: 2026-01-01\n---\n\n![x](${src})`,
            }
          : { 'src/pages/test.html': `<img src="${src}">` }),
      },
      async (site) => {
        const { dependencies } = await capture(site.dir)
        const use = dependencies.lookup(hero)
        expect(use.direct).toEqual(['/uses/'])
        await unlink(join(site.dir, 'src/pages/uses.html'))
        await site.build()
        await unlink(join(site.dir, hero))
        for (const dir of ['dist', '.snz']) await rm(join(site.dir, dir), { recursive: true, force: true })
        await expect(site.build()).rejects.toThrow('missing public asset ' + path)
        await expect(capture(site.dir)).rejects.toThrow('missing public asset ' + path)
        expect(dependencies.uncertainImages).toEqual([markdown ? '/insights/test/' : '/test/'])
        expect(use.effects).toContain('uncertain-images')
        expect(use.effects).toContain('full-build')
      },
    )
  })
}

const primary = '/assets/images/other.webp'
const embedded = primary + "?x='" + shortened
for (const [variant, src] of Object.entries({
  leading: '&#32;' + embedded,
  trailing: embedded + '&#32;',
  'same-host': '&#32;https://fixture.test' + primary + "#'" + shortened,
  'second-image': '&#32;' + primary + "?x='/assets/images/hero.webp",
  'encoded-primary': "&#32;/assets/images/oth%65r.webp?x='" + shortened,
  mixed: ' &Tab;' + primary + '?x=&#39;' + shortened + '&#x20; ',
})) {
  test('encoded whitespace keeps the browser image and checked references: ' + variant, async () => {
    const hero = 'src/images/hero.png'
    const other = 'src/images/other.png'
    await withSite(
      {
        [hero]: pixel,
        [other]: pixel,
        'src/pages/uses.html': '<img src="/assets/images/hero.webp">',
        'src/pages/test.html': `<img src="${src}">`,
      },
      async (site) => {
        await site.build()
        const before = await site.dist('test/index.html')
        const { dependencies } = await capture(site.dir)
        const use = dependencies.lookup(hero)
        expect(await site.dist('test/index.html')).toEqual(before)
        expect(dependencies.lookup(other).direct).toEqual(['/test/'])
        await unlink(join(site.dir, 'src/pages/uses.html'))
        await site.build()
        await unlink(join(site.dir, hero))
        for (const dir of ['dist', '.snz']) await rm(join(site.dir, dir), { recursive: true, force: true })
        const error = await site.build().catch(diagnostic)
        if (!error) throw new Error('Deleting hero.png should fail the build')
        const path = variant === 'second-image' ? '/assets/images/hero.webp' : shortened
        expect(error.message).toContain('missing public asset ' + path)
        expect(await capture(site.dir).catch(diagnostic)).toEqual(error)
        expect(use.direct).toEqual(['/uses/'])
        expect(dependencies.uncertainImages).toEqual(['/test/'])
        expect(use.effects).toContain('full-build')
      },
    )
  })
}

function servedImage(dir: string, src: string) {
  const url = new URL(decodeEntities(src), 'https://fixture.test')
  return findDistFile(join(dir, 'dist'), requestPath(new Request(url)))
}

for (const segment of ['', '(/../']) {
  const src = `&#32;/assets/images/${segment}h%65ro.webp`
  test('image deletion follows the served file for ' + src, async () => {
    const hero = 'src/images/hero.png'
    const alias = 'src/images/h%65ro.png'
    const served = '/assets/images/hero.webp'
    await withSite(
      {
        [hero]: pixel,
        [alias]: pixel,
        'src/pages/uses.html': `<img src="${served}">`,
        'src/pages/test.html': `<img src="${src}">`,
      },
      async (site) => {
        const { dependencies } = await capture(site.dir)
        const use = dependencies.lookup(hero)
        expect((await servedImage(site.dir, src))?.path).toBe(served)
        await unlink(join(site.dir, 'src/pages/uses.html'))
        await unlink(join(site.dir, alias))
        await site.build()
        await capture(site.dir)
        expect((await servedImage(site.dir, src))?.path).toBe(served)
        await site.write({ [alias]: pixel })
        await unlink(join(site.dir, hero))
        for (const dir of ['dist', '.snz']) await rm(join(site.dir, dir), { recursive: true, force: true })
        if (segment) {
          // The checker stops at the unmatched parenthesis. The browser still requests the image.
          await site.build()
          await capture(site.dir)
        } else {
          const error = await site.build().catch(diagnostic)
          if (!error) throw new Error('Deleting hero.png should fail the build')
          expect(error.message).toContain('missing public asset /assets/images/h%65ro.webp')
          expect(await capture(site.dir).catch(diagnostic)).toEqual(error)
        }
        expect(await servedImage(site.dir, src)).toBeNull()
        expect(use.direct).toEqual(['/test/', '/uses/'])
        expect(dependencies.lookup(alias).direct).toEqual([])
        expect(dependencies.uncertainImages).toEqual([])
      },
    )
  })
}

test('image paths resolve URL segments before a single server decode', async () => {
  const paths = {
    directory: ['/%61ssets/%69mages/hero.webp', 'hero'],
    separator: ['/assets%2Fimages%2Fhero.webp', 'hero'],
    dots: ['/assets/images/temp/%2e%2E/hero%2Ewebp', 'hero'],
    trailing: ['/%61ssets/images/hero.webp%2F', 'hero'],
    percent: ['/assets/images/h%2565ro.webp', 'h%65ro'],
    space: ['/assets/images/hero%20one.webp', 'hero one'],
    unicode: ['/assets/images/café.webp', 'café'],
    escaped: ['/assets/images/caf%C3%A9.webp', 'café'],
    malformed: ['/assets/images/h%65ro%zz.webp', 'h%65ro%zz'],
    ordinary: ['/assets/images/hero.webp?v=2#top', 'hero'],
  }
  const files: SiteFiles = {}
  for (const [slug, [src, name]] of Object.entries(paths)) {
    files['src/images/' + name + '.png'] = pixel
    files[`src/pages/${slug}.html`] = `<img src="${src}">`
  }
  await withSite(files, async (site) => {
    const { dependencies } = await capture(site.dir)
    for (const [slug, [src, name]] of Object.entries(paths)) {
      expect((await servedImage(site.dir, src))?.path).toBe('/assets/images/' + name + '.webp')
      expect(dependencies.lookup('src/images/' + name + '.png').direct).toContain('/' + slug + '/')
    }
    expect(dependencies.uncertainImages).toEqual([])
    const ambiguous = '/%61ssets//images/hero.webp'
    await site.write({ 'src/pages/ambiguous.html': `<img src="${ambiguous}">` })
    const next = (await capture(site.dir)).dependencies
    expect(await servedImage(site.dir, ambiguous)).not.toBeNull()
    expect(next.uncertainImages).toEqual(['/ambiguous/'])
    expect(next.lookup('src/images/hero.png').effects).toContain('full-build')
  })
})

test('ordinary image URLs stay precise beside unrelated punctuation fallbacks', async () => {
  const hero = 'src/images/hero.png'
  await withSite(
    {
      [hero]: pixel,
      'src/images/other.png': pixel,
      'src/pages/plain.html': `<img src=" ${embedded} ">`,
      'src/pages/encoded.html': `<img src="&#32;${primary}?v=2#top&#32;">`,
      'src/pages/once.html': `<img src="${embedded}&amp;#32;">`,
      'src/images/hero(1).png': pixel,
      'src/pages/copy.html': '<img src="/assets/images/hero(1).webp">',
      'src/pages/uses.html': '<img src="https://fixture.test/assets/images/hero.webp?v=2#top">',
      'src/pages/external.html': `<img src="https://cdn.test${shortened}">`,
      'src/pages/file.html': `<img src="/assets/files/icon.svg's"><img src="/assets/files/icon.svg).">`,
      'src/files/icon.svg': '<svg></svg>',
    },
    async (site) => {
      const shell = 'src/shell.html'
      await site.write({
        [shell]: (await Bun.file(join(site.dir, shell)).text()).replace('<main>', `<img src="&#32;${primary}"><main>`),
      })
      const { dependencies } = await capture(site.dir)
      expect(dependencies.uncertainImages).toEqual([])
      expect(dependencies.lookup('src/images/other.png')).toMatchObject({
        direct: ['/encoded/', '/once/', '/plain/'],
        shell: 'direct',
      })
      expect(dependencies.lookup('src/images/hero(1).png').direct).toEqual(['/copy/'])
      expect(dependencies.lookup(hero).direct).toEqual(['/uses/'])
      expect(dependencies.lookup(hero).effects).not.toContain('full-build')
    },
  )
})
