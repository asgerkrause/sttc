import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { serveRecipe } from '../../docs/examples/forms/server'
import { inPage } from './behavior'
import { withRecipe } from './marketing-recipe'

async function masters(browser: Browser, site: string) {
  const page = await browser.newPage()
  try {
    for (const { name, width, height } of [
      { name: 'portrait', width: 900, height: 1200 },
      { name: 'landscape', width: 1920, height: 960 },
    ]) {
      const png = await page.evaluate(
        ([w, h]) => {
          const canvas = document.createElement('canvas')
          canvas.width = w
          canvas.height = h
          const ctx = canvas.getContext('2d')
          if (!ctx) throw new Error('Missing canvas context')
          ctx.fillStyle = '#ffc589'
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = '#fe5528'
          ctx.beginPath()
          ctx.arc(w / 2, h / 2, 300, 0, 2 * Math.PI)
          ctx.fill()
          ctx.fillStyle = '#163858'
          ctx.fillRect(0, h / 2, w, h / 2)
          return canvas.toDataURL()
        },
        [width, height],
      )
      await Bun.write(join(site, 'src/images', name + '.png'), Buffer.from(png.split(',')[1], 'base64'))
    }
  } finally {
    await page.close()
  }
}

async function crop(page: Page, width: number, density: number) {
  const img = page.getByRole('img', { name: 'Orange sun setting over the sea', exact: true })
  const mobile = width < 640
  const result = await img.evaluate(async (el) => {
    if (!(el instanceof HTMLImageElement)) throw new Error('Expected an image')
    await el.decode()
    const { width, height } = el.getBoundingClientRect()
    return {
      src: new URL(el.currentSrc).pathname,
      candidates: el.srcset,
      ratio: el.naturalWidth / el.naturalHeight,
      width,
      height,
      available: document.querySelector('main')?.clientWidth,
    }
  })
  const expected = mobile
    ? '/assets/images/portrait.webp'
    : result.candidates
        .split(', ')
        .find((candidate) => candidate.endsWith(density === 1 ? ' 1024w' : ' 1920w'))
        ?.split(' ')[0]
  assert.equal(result.src, expected, 'wrong picture crop')
  const ratio = mobile ? 3 / 4 : 2
  assert.ok(Math.abs(result.ratio - ratio) < 0.005)
  assert.equal(result.width, result.available)
  assert.ok(Math.abs(result.height - result.width / ratio) < 1)
  return result.src
}

export async function checkPicture(browser: Browser) {
  await withRecipe(async (site, build) => {
    const examples = join(site, 'node_modules/@byak/sttc/framework/docs/examples/picture')
    const route = join(site, 'src/pages/sunset.html')
    const source = await Bun.file(join(examples, 'sunset.html')).text()
    await Bun.write(join(site, 'src/components/Image.html'), Bun.file(join(examples, 'Image.html')))
    await masters(browser, site)
    await Bun.write(join(site, 'src/pages/plain.html'), '<Image src="landscape" alt="Sea" />')
    await Bun.write(route, source.replace('portrait.webp', 'landscape.webp'))
    build()
    const server = serveRecipe(site)
    const url = new URL('sunset/', server.url).href
    try {
      await inPage(
        browser,
        url,
        async (page) => {
          await page.goto(url)
          await assert.rejects(crop(page, 390, 1), /wrong picture crop/)
        },
        { viewport: { width: 390, height: 844 } },
      )
      await inPage(browser, url, async (page) => {
        await page.goto(new URL('/plain/', url).href)
        assert.equal(await page.locator('.img-w > img[alt="Sea"][srcset]').count(), 1)
      })
      await Bun.write(route, source)
      build()
      for (const deviceScaleFactor of [1, 2]) {
        for (const width of [390, 960]) {
          const viewport = { width, height: 844 }
          await inPage(
            browser,
            url,
            async (page) => {
              const requests: string[] = []
              page.on('request', (request) => {
                if (request.resourceType() === 'image') requests.push(new URL(request.url()).pathname)
              })
              await page.goto(url)
              assert.equal(
                await page
                  .locator('picture > source[width="900"][height="1200"] + img[width="1920"][height="960"][alt]')
                  .count(),
                1,
              )
              assert.equal(await page.getByRole('img').count(), 1)
              const src = await crop(page, width, deviceScaleFactor)
              assert.deepEqual(requests, [src])
              if (deviceScaleFactor === 1) {
                await page.screenshot({ path: `.snz/picture-${width}.png`, fullPage: true })
              }
              const next = width === 390 ? 960 : 390
              await page.setViewportSize({ ...viewport, width: next })
              await page.waitForFunction(
                (previous) =>
                  document.images[0].complete &&
                  document.images[0].currentSrc &&
                  !document.images[0].currentSrc.endsWith(previous),
                src,
              )
              await crop(page, next, deviceScaleFactor)
            },
            { viewport, deviceScaleFactor },
          )
        }
      }
    } finally {
      await server.stop(true)
    }
    const portrait = join(site, 'src/images/portrait.png')
    const bytes = await Bun.file(portrait).bytes()
    await rm(portrait)
    assert.throws(build, /missing public asset .*portrait\.webp/)
    await Bun.write(portrait, bytes)
    await rm(join(site, 'src/images/landscape.png'))
    assert.throws(build, /add an image master named landscape/)
    console.log('PASS packed picture crops, resize, wrong crop seed and missing masters')
  })
}
