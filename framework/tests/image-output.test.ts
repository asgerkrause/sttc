import { describe, expect, spyOn, test } from 'bun:test'
import { readdir, rename, rm, symlink } from 'fs/promises'
import { join } from 'path'
import { crc32, deflateSync } from 'zlib'
import { withSite, type Site, type SiteFiles } from './site'

const IMAGE = '<figure>{{imgMain}}</figure>'
const RED = [255, 0, 0]
const BLUE = [0, 0, 255]

/** A one-color PNG. */
function png(color: number[], width = 1000, height = 500) {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 2], 8)
  const row = Buffer.from([0, ...Array.from({ length: width }, () => color).flat()])
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Hash of every encoded image by its path under /assets/. */
async function images(site: Site) {
  const out: Record<string, string> = {}
  const assets = join(site.dir, 'dist', 'assets')
  for (const file of await readdir(assets, { recursive: true })) {
    if (/\.(webp|png)$/.test(file)) out[file] = Bun.hash(await Bun.file(join(assets, file)).bytes()).toString()
  }
  return out
}

async function longEdge(site: Site, file: string) {
  return (await new Bun.Image(await Bun.file(join(site.dir, 'dist', 'assets', 'images', file)).bytes()).metadata())
    .width
}

describe('image encode plan', () => {
  test('encodes the canonical size once and retains both WebP files on warm builds', async () => {
    await withSite({ 'src/images/hero.png': png(RED, 1600, 40) }, async (site) => {
      const encode = spyOn(Bun.Image.prototype, 'webp')
      try {
        await site.build()
        const cold = await images(site)
        expect(cold['images/hero-1200.webp']).toBeDefined()
        expect(cold['images/hero.webp']).toBe(cold['images/hero-1200.webp'])
        expect(encode).toHaveBeenCalledTimes(4)
        await site.build()
        expect(await images(site)).toEqual(cold)
        expect(encode).toHaveBeenCalledTimes(4)
      } finally {
        encode.mockRestore()
      }
    })
  })

  test('reads max and quality from pages, used components, and content templates', async () => {
    await withSite(
      {
        'src/images/hero.png': png(RED, 1700, 20),
        'src/images/card.png': png(RED, 1700, 20),
        'src/images/post.png': png(RED, 1700, 20),
        'src/components/Image.html': IMAGE,
        'src/components/Section.html': '<section id="{{id}}">{{slot}}</section>',
        'src/components/Card.html': '<div><Inner /></div>',
        'src/components/Inner.html': '<Image src="card" alt="Card" max="800" />',
        'src/components/Unused.html': '<div><Image src="hero" alt="Hero" max="1650" /></div>',
        'src/pages/index.html':
          '<h1>Home</h1><!-- <Image src="hero" alt="" max="1690" /> --><Image src="hero" alt="Hero" max="1600" quality="82" /><Card />',
        'src/templates/post.html': '<h1>{{title}}</h1><Image src="post" alt="Post" max="1500" />{{body}}',
        'content/posts/a.md': '---\ntitle: A\ndescription: First post.\ndate: 2026-01-01\n---\nText\n',
      },
      async (site) => {
        await site.build()
        expect(await longEdge(site, 'hero.webp')).toBe(1600)
        expect(await longEdge(site, 'card.webp')).toBe(800)
        expect(await longEdge(site, 'post.webp')).toBe(1500)
      },
    )
  })

  test('a render with default options counts as 1200 and 82 wherever it comes from', async () => {
    const small = '<Image src="hero" alt="" max="600" quality="70" />'
    const each = '<script type="application/json" data-snz>{"items":[{"name":"hero"}]}</script>'
    const uses = {
      forwarded: {
        'src/components/Card.html': '<div><Image src="{{img}}" alt="" /></div>',
        'src/pages/index.html': `<h1>Home</h1><Card img="hero" />${small}`,
      },
      'forwarded max left out': {
        'src/components/Card.html': '<div><Image src="hero" alt="" max="{{size}}" /></div>',
        'src/pages/index.html': `<h1>Home</h1><Card />${small}`,
      },
      each: {
        'src/pages/index.html': `${each}<h1>Home</h1>{#each items as item}<Image src="{{item.name}}" alt="" />{/each}${small}`,
      },
      block: {
        'src/pages/index.html': `<h1>Home</h1><Image src="hero" alt="" {#if missing}max="600"{/if} />${small}`,
      },
      markdown: {
        'src/components/Section.html': '<section id="{{id}}">{{slot}}</section>',
        'src/templates/post.html': `<h1>{{title}}</h1>${small}{{body}}`,
        'content/posts/a.md':
          '---\ntitle: A\ndescription: First post.\ndate: 2026-01-01\n---\n`<!--`\n\n<Image src="hero" alt="" />\n',
      },
    } satisfies Record<string, SiteFiles>
    const encoded = new Map<string, unknown>()
    for (const [name, files] of Object.entries({ none: {}, ...uses })) {
      const site = { 'src/images/hero.png': png(RED, 1700, 20), 'src/components/Image.html': IMAGE, ...files }
      await withSite(site, async (built) => {
        await built.build()
        encoded.set(name, await images(built))
      })
    }
    for (const name of Object.keys(uses)) expect(encoded.get(name), name).toEqual(encoded.get('none'))
  })

  test('only the images a forwarded src shows get the default options', async () => {
    const small = (name: string) => `<Image src="${name}" alt="" max="96" quality="60" />`
    await withSite(
      {
        'src/images/logo.png': png(RED, 1700, 20),
        'src/images/small-hero.png': png(RED, 1700, 20),
        'src/images/big-hero.png': png(RED, 1700, 20),
        'src/components/Image.html': IMAGE,
        'src/components/Unused.html':
          '<div><Image src="logo" alt="" /><Image src="small-hero" alt="" /><Image src="big-hero" alt="" /></div>',
        'src/components/Card.html': '<div title="{{label}}"><Image src="{{kind}}-hero" alt="" /></div>',
        'src/pages/index.html': `<h1 class="logo">logo</h1><Card kind="big" label="logo" />${small('logo')}${small('small-hero')}${small('big-hero')}`,
      },
      async (site) => {
        await site.build()
        expect(await longEdge(site, 'logo.webp')).toBe(96)
        expect(await longEdge(site, 'small-hero.webp')).toBe(96)
        expect(await longEdge(site, 'big-hero.webp')).toBe(1200)
        expect(await site.dist('index.html')).toContain('src="/assets/images/logo.webp" alt="" width="96"')
      },
    )
  })

  test('Markdown counts by what it renders, code samples left out and symlinks followed', async () => {
    const post = (body: string) => `---\ntitle: A\ndescription: First post.\ndate: 2026-01-01\n---\n${body}\n`
    const small = '<Image src="hero" alt="" max="600" quality="60" />'
    await withSite(
      {
        'src/images/hero.png': png(RED, 1700, 20),
        'src/components/Image.html': IMAGE,
        'src/components/Section.html': '<section id="{{id}}">{{slot}}</section>',
        'src/templates/post.html': '<h1>{{title}}</h1>{{body}}',
        'src/pages/index.html': `<h1>Home</h1>${small}`,
        'content/posts/a.md': post(`${small}\n\n\`\`\`html\n<Image src="hero" alt="" />\n\`\`\``),
      },
      async (site) => {
        await site.build()
        expect(await longEdge(site, 'hero.webp')).toBe(600)

        await site.write({ 'content/posts/a.md': post('<Image src="hero" alt="" />') })
        await rename(join(site.dir, 'content', 'posts'), join(site.dir, 'notes'))
        await symlink('../notes', join(site.dir, 'content', 'posts'))
        await site.build()
        expect(await longEdge(site, 'hero.webp')).toBe(1200)
      },
    )
  })

  test('reads max and quality from a symlinked template', async () => {
    await withSite(
      {
        'src/images/logo.png': png(RED, 1700, 20),
        'src/components/Image.html': IMAGE,
        'src/components/Section.html': '<section id="{{id}}">{{slot}}</section>',
        'shared/post.html': '<h1>{{title}}</h1><Image src="logo" alt="" max="96" />{{body}}',
        'src/templates/unused.html': '<h1>{{title}}</h1>',
        'content/posts/a.md': '---\ntitle: A\ndescription: First post.\ndate: 2026-01-01\n---\nText\n',
      },
      async (site) => {
        await symlink('../../shared/post.html', join(site.dir, 'src', 'templates', 'post.html'))
        await symlink('gone.html', join(site.dir, 'src', 'templates', 'dangling.html'))
        await site.build()
        expect(await longEdge(site, 'logo.webp')).toBe(96)
      },
    )
  })

  test('a commented-out tag neither counts nor fails', async () => {
    const real = '<Image src="hero" alt="Hero" max="800" />'
    const dead =
      '<!-- <Image /> <Image src="hero.jpg" /> <Image src="hero" max="big" /> <Image src="hero" alt="" max="1650" quality="95" /> <Image src="hero" alt="" /> -->'
    const files = {
      'src/images/hero.png': png(RED, 1700, 20),
      'src/components/Image.html': IMAGE,
      'src/components/Card.html': '<b>Card</b>',
      'src/pages/index.html': `<h1>Home</h1><Card />${real}`,
    }
    const shell = (comment: string) =>
      `<!doctype html>\n<html lang="en">\n<head>\n<script src="/router.js" type="module"></script>\n<script src="/assets/js/app.js" type="module"></script>\n</head>\n<body>${comment}<main></main></body>\n</html>\n`
    const variants: SiteFiles[] = [
      {},
      { 'src/shell.html': shell('<!-- <Image src="hero" max="800" alt="Hero" /> -->') },
      { 'src/shell.html': shell(dead) },
      { 'src/pages/index.html': `<h1>Home</h1>${dead}<Card />${real}` },
      { 'src/components/Card.html': `<b>Card</b>${dead}` },
    ]
    const encoded: unknown[] = []
    for (const extra of variants) {
      await withSite({ ...files, ...extra }, async (site) => {
        await site.build()
        expect(await longEdge(site, 'hero.webp')).toBe(800)
        encoded.push(await images(site))
      })
    }
    for (const other of encoded) expect(other).toEqual(encoded[0])
  })

  test('a forwarded value below the default is used when no written tag sets one', async () => {
    const small = '<h1>Home</h1><Card size="480" />'
    for (const files of [
      { 'src/pages/index.html': small },
      { 'src/pages/index.html': `${small}{#if missing}<Image src="hero" alt="x" max="1200" quality="82" />{/if}` },
    ]) {
      const card = '<div><Image src="hero" alt="Card" max="{{size}}" /></div>'
      const site = { 'src/images/hero.png': png(RED, 1700, 20), 'src/components/Image.html': IMAGE, ...files }
      const unused = { 'src/components/Unused.html': '<div><Image src="hero" alt="" /></div>' }
      await withSite({ ...site, ...unused, 'src/components/Card.html': card }, async (built) => {
        await built.build()
        expect(await longEdge(built, 'hero.webp')).toBe(480)
        expect(Object.keys(await images(built)).some((file) => file.includes('640'))).toBe(false)
      })
    }
  })

  test('still refuses a forwarded max', async () => {
    await withSite(
      {
        'src/images/hero.png': png(RED, 1700, 20),
        'src/components/Image.html': IMAGE,
        'src/components/Card.html': '<div><Image src="hero" alt="Card" max="{{size}}" /></div>',
        'src/pages/index.html': '<h1>Home</h1><Card size="800" />',
      },
      async (site) => {
        const error = await site.build().catch((err: unknown) => err)
        expect(String(error)).toContain('Image "hero" has dynamic max or quality')
      },
    )
  })
})

describe('image cache', () => {
  test('a failed build never leaves a stale image behind', async () => {
    const page = '<h1>Home</h1><Image src="hero" alt="Hero" />'
    await withSite(
      {
        'src/images/hero.png': png(RED),
        'src/images/og.png': png(RED, 1200, 630),
        'src/components/Image.html': IMAGE,
        'src/pages/index.html': page,
      },
      async (site) => {
        await site.build()
        const red = await images(site)
        await site.write({
          'src/images/hero.png': png(BLUE),
          'src/images/og.png': png(BLUE, 1200, 630),
          'src/pages/index.html': `${page}<a href="/gone/">Gone</a>`,
        })
        await expect(site.build()).rejects.toThrow()
        expect(await images(site)).toEqual(red)
        await site.write({ 'src/pages/index.html': page })
        await site.build()
        const repaired = await images(site)

        await rm(join(site.dir, 'dist'), { recursive: true })
        await rm(join(site.dir, 'node_modules'), { recursive: true })
        await site.build()
        expect(repaired).toEqual(await images(site))
        expect(Object.keys(repaired)).toHaveLength(6)
        for (const [file, hash] of Object.entries(repaired)) expect(hash).not.toBe(red[file])
      },
    )
  })

  test('a variant never takes the file name of another master', async () => {
    const page = '<h1>Home</h1><Image src="hero" alt="Hero" />'
    const blue = png(BLUE)
    await withSite(
      { 'src/images/hero.png': png(RED), 'src/components/Image.html': IMAGE, 'src/pages/index.html': page },
      async (site) => {
        await site.build()
        const alone = await images(site)
        expect(await site.dist('index.html')).toContain('/assets/images/hero-640.webp 640w')

        // The cached hero-640.webp of hero now belongs to a master.
        await site.write({
          'src/images/hero-640.png': blue,
          'src/pages/index.html': `${page}<Image src="hero-640" alt="Detail" />`,
        })
        await site.build()
        const both = await images(site)
        expect(await site.dist('index.html')).toContain('/assets/images/hero-640w.webp 640w')
        expect(both['images/hero-640w.webp']).toBe(alone['images/hero-640.webp'])
        expect(both['images/hero-640.webp']).not.toBe(alone['images/hero-640.webp'])
        expect(both['images/hero-640.webp']).toBe(both['images/hero-640-1000.webp'])
        await site.build()
        expect(await images(site)).toEqual(both)

        await rm(join(site.dir, 'src', 'images', 'hero-640.png'))
        await site.write({ 'src/pages/index.html': page })
        await site.build()
        expect(await images(site)).toEqual(alone)
      },
    )
  })
})

test('copies SVGs from subfolders of src/images and leaves no empty folder', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
  await withSite(
    {
      'src/images/icons/a.svg': svg,
      'src/images/photos/hero.png': png(RED, 20, 10),
      'src/pages/index.html': '<h1>Home</h1><img src="/assets/images/icons/a.svg" alt="">',
    },
    async (site) => {
      await site.build()
      await site.build()
      expect(await site.dist('assets/images/icons/a.svg')).toBe(svg)
      const entries = await readdir(join(site.dir, 'dist', 'assets', 'images'), { withFileTypes: true })
      expect(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)).toEqual(['icons'])
    },
  )
})
