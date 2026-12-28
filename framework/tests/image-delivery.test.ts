import { expect, spyOn, test } from 'bun:test'
import { resolveImageAttrs } from '../build/images'
import { withSite } from './site'

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
)
const plain = '<Image src="hero" alt="A &amp; B" />'
const preview = '<Image src="hero" alt="" preview="true" />'

test('only opted-in renders share a cached 10px preview without changing responsive output', async () => {
  await withSite(
    {
      'src/components/Image.html': await Bun.file('templates/default/src/components/Image.html').text(),
      'src/images/hero.png': await new Bun.Image(pixel).resize(1600, 800, { fit: 'fill' }).png().bytes(),
      'src/pages/index.html': '<h1>Home</h1>' + plain,
    },
    async (site) => {
      const encode = spyOn(Bun.Image.prototype, 'webp')
      try {
        await site.build()
        const original = await site.dist('index.html')
        expect(original).not.toContain('data:image')
        expect(encode).toHaveBeenCalledTimes(4)
        await site.write({ 'src/pages/index.html': '<h1>Home</h1>' + preview + plain + preview })
        await site.build()
        const html = await site.dist('index.html')
        const tags: string[] = html.match(/<img\b[^>]*>/g) ?? []
        expect(tags).toHaveLength(3)
        expect(tags[1]).toBe(original.match(/<img\b[^>]*>/)?.[0] ?? '')
        expect(tags[1]).toContain('alt="A &amp; B"')
        expect(tags[0]).toContain('alt="" width="1200" height="600"')
        expect(tags[0]).toContain('hero-640.webp 640w')
        expect(tags[0]).toBe(tags[2])
        const data = tags[0].match(/data:image\/webp;base64,([\w+/=]+)/)?.[1]
        expect(await new Bun.Image(Buffer.from(data ?? '', 'base64')).metadata()).toMatchObject({
          width: 10,
          height: 5,
        })
        expect(encode).toHaveBeenCalledTimes(5)
        await site.build()
        expect(await site.dist('index.html')).toBe(html)
        expect(encode).toHaveBeenCalledTimes(5)
        await site.write({ 'src/pages/index.html': '<h1>Home</h1>' + plain })
        await site.build()
        expect(await site.dist('index.html')).toBe(original)
        expect(encode).toHaveBeenCalledTimes(5)
      } finally {
        encode.mockRestore()
      }
    },
  )
})

test('forwarding a preview works without a literal image name or custom max', async () => {
  await withSite(
    {
      'src/components/Image.html': '<figure>{{imgMain}}</figure>',
      'src/components/Card.html': '<Image src="{{name}}" alt="" preview="{{show}}" />',
      'src/images/hero.png': await new Bun.Image(pixel).resize(40, 80, { fit: 'fill' }).png().bytes(),
      'src/pages/index.html': '<h1>Home</h1><Card name="hero" show="true" />',
    },
    async (site) => {
      await site.build()
      const html = await site.dist('index.html')
      expect(html).toContain('data:image/webp;base64,')
      await site.write({
        'src/images/hero.png': await new Bun.Image(pixel).resize(80, 40, { fit: 'fill' }).png().bytes(),
      })
      await site.build()
      const next = await site.dist('index.html')
      expect(next.match(/data:image[^)]+/)?.[0]).not.toBe(html.match(/data:image[^)]+/)?.[0])
      expect(next).toContain('width="80" height="40"')
    },
  )
})

test('size diagnostics identify the image and suggest a CSS length', () => {
  const render = (sizes: string) =>
    resolveImageAttrs({ hero: { width: 1200, height: 600 } }, { src: 'hero', alt: '', sizes })
  for (const sizes of ['50%', '640', '-1px', '(max-width: 640px) 100%, 640px'])
    expect(() => render(sizes)).toThrow(/hero.*sizes.*640px/)
  expect(render('calc(100vw - 2rem)').imgMain).toContain('sizes="calc(100vw - 2rem)"')
  expect(render('(max-width: 640px) 100vw, 640px').imgMain).toContain('sizes="(max-width: 640px) 100vw, 640px"')
})

test('transparent images never reveal a preview through the loaded pixels', async () => {
  const transparent = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=',
    'base64',
  )
  await withSite(
    {
      'src/components/Image.html': '<figure>{{imgMain}}</figure>',
      'src/images/hero.png': transparent,
      'src/pages/index.html': '<h1>Home</h1>' + preview,
    },
    async (site) => {
      await site.build()
      expect(await site.dist('index.html')).not.toContain('data:image')
    },
  )
})
