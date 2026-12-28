import { expect, spyOn, test } from 'bun:test'
import { crc32, inflateSync } from 'zlib'
import { createBuildContext } from '../build/build-context'
import { runChecks } from '../build/check'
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

test('profiled JPEG and PNG previews omit ICC data and replace stale previews and skips', async () => {
  const jpg = await new Bun.Image(pixel).resize(40, 20, { fit: 'fill' }).jpeg().buffer()
  // Synthetic sRGB profile from Little CMS cmsCreate_sRGBProfile, compressed for the PNG iCCP chunk.
  const compressed = Buffer.from(
    'eJyVkL9LAnEYxj+nhVGGQw0RDjdYNGhEQTSaDS4SYgZqLXreqeCP4+4kpDVoaRAaopashv6DWoPWgiAogojmxn4tIRdfFZTAoXd5Pzwvz8P3+4AjUlRK5kAQSmXLiIVDciKZkl1vuPHiZpaltGLqy9FohL7z/YAk9n1AZPG/GcmqpgLSELCo6IYFUhCIbFm64D1gXMmnsyA1AL+RSKZAuhF6ps2vgnNt/hRsxGMr4BCZcq6HMz2s5I0SOGYAX6lYVTrvET9xq+X1NWAS8GISI0wImQxVChSxCFCgDH18cy3fKhVkFCro1DAokCOPhR+ZKiYqMhoGKipFaqL3v32a2sJ8O90dgsEX2/6YAtc+NOu2/XNi281TcD7DVbnrrzRg6Quc9a7mOwbPDlxcd7XMAVzuwsSTnjbSLckJODQN3s9hNAljdzC80e6qc+fsEeLbELmFwyOY1sCz+QuIGGhI',
    'base64',
  )
  const profile = inflateSync(compressed)
  const data = Buffer.concat([Buffer.from('iCCPtest\0\0'), compressed])
  const chunk = Buffer.alloc(data.length + 8)
  chunk.writeUInt32BE(data.length - 4)
  data.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(data), data.length + 4)
  const app2 = Buffer.concat([Buffer.from([255, 226, 0, 0]), Buffer.from('ICC_PROFILE\0\x01\x01'), profile])
  app2.writeUInt16BE(app2.length - 2, 2)
  await withSite(
    {
      'src/components/Image.html': '<figure>{{imgMain}}</figure>',
      'src/images/card.png': Buffer.concat([pixel.subarray(0, 33), chunk, pixel.subarray(33)]),
      'src/images/hero.jpg': Buffer.concat([jpg.subarray(0, 2), app2, jpg.subarray(2)]),
      'src/pages/index.html': '<h1>Home</h1>' + plain,
    },
    async (site) => {
      await site.build()
      const master = Bun.file(site.dir + '/dist/assets/images/hero.webp')
      const original = await master.bytes()
      const variant = Bun.file(site.dir + '/dist/assets/images/hero-40.webp')
      const originalVariant = await variant.bytes()
      const cache = Bun.file(site.dir + '/node_modules/.cache/sttc/images/hero.json')
      const stale = await new Bun.Image(original).resize(10, 5).webp({ quality: 50 }).dataurl()
      const card = Bun.file(site.dir + '/node_modules/.cache/sttc/images/card.json')
      await Bun.write(cache, (await cache.text()).replace('{', '{"preview":"' + stale + '",'))
      await Bun.write(card, (await card.text()).replace('{', '{"preview":"",'))
      await site.write({ 'src/pages/index.html': '<h1>Home</h1>' + preview + preview.replace('hero', 'card') })
      await site.build()
      const html = await site.dist('index.html')
      const previews = [...html.matchAll(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/g)]
      expect(previews).toHaveLength(2)
      for (const match of previews) {
        const bytes = Buffer.from(match[1], 'base64')
        expect(bytes.length).toBeLessThan(256)
        expect(bytes.includes('ICCP')).toBe(false)
        expect((await new Bun.Image(bytes).metadata()).width).toBeLessThanOrEqual(10)
      }
      await site.build()
      expect(await master.bytes()).toEqual(original)
      expect(await variant.bytes()).toEqual(originalVariant)
      expect(await site.dist('index.html')).toBe(html)
    },
  )
})

test('invalid sizes warn only with srcset and preserve authored values', async () => {
  const sizes = [
    '100%',
    '640',
    '-1px',
    '(max-width: 640px) 100%, 640px',
    'calc(100vw - 2rem)',
    '(max-width: 640px) 100vw, 640px',
  ]
  await withSite(
    {
      'src/components/Image.html': '<figure>{{imgMain}}</figure>',
      'src/images/hero.png': await new Bun.Image(pixel).resize(400, 200, { fit: 'fill' }).png().bytes(),
      'src/pages/index.html':
        '<h1>Home</h1><Image src="hero" alt="" responsive="false" sizes="100%" />' +
        sizes.map((value) => `<Image src="hero" alt="" sizes="${value}" />`).join(''),
    },
    async (site) => {
      await site.build()
      expect(await site.dist('index.html')).toContain('hero.webp" sizes="100%"')
      const report = await runChecks({ context: createBuildContext({ rootDir: site.dir }) })
      expect(report.errors).toEqual([])
      const warnings = report.warnings.filter((w) => w.includes('sizes='))
      expect(warnings).toHaveLength(4)
      for (const value of sizes.slice(0, 4))
        expect(
          warnings.some((w) => w.includes('hero.webp') && w.includes(`sizes="${value}"`) && w.includes('640px')),
        ).toBe(true)
    },
  )
})
