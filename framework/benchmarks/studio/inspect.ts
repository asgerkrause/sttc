import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { preview } from '../marketing/sites/run'
import { pages } from './site'

async function motion(page: Page, reduced: boolean) {
  const transforms = await page.evaluate(() => {
    const image = document.images[0]
    return document.getAnimations().map((animation) => {
      animation.pause()
      animation.currentTime = 0
      const start = getComputedStyle(image).transform
      animation.finish()
      return [start, getComputedStyle(image).transform]
    })
  })
  assert.equal(transforms.length, reduced ? 0 : 1, 'motion preference')
  if (!reduced) assert.notEqual(transforms[0][0], transforms[0][1], 'static artwork')
  assert.ok(
    await page.evaluate(() => {
      const transform = getComputedStyle(document.images[0]).transform
      return transform === 'none' || new DOMMatrixReadOnly(transform).isIdentity
    }),
    'final artwork transform',
  )
}

async function layout(page: Page, width: number) {
  const boxes = await page.evaluate(() =>
    Array.from(document.querySelectorAll('nav a,img,h1,p,label,input,button'), (el) => {
      const { x, y, right, bottom } = el.getBoundingClientRect()
      return { x, y, right, bottom, visible: el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) }
    }),
  )
  assert.equal(boxes.length, 8)
  for (const box of boxes)
    assert.ok(
      box.visible && box.x >= 0 && box.right <= width && box.right > box.x && box.bottom > box.y,
      'visible layout',
    )
  const [, , image, heading] = boxes
  assert.ok(width === 390 ? image.bottom <= heading.y : image.x >= heading.right, 'responsive layout')
  return boxes
}

async function conversions(page: Page, expected: number) {
  const count = await page.evaluate(() => Number(document.body.dataset.bookings ?? 0))
  assert.equal(count, expected, 'booking conversions')
  return count
}

async function keyboardFocus(page: Page, selector: string) {
  const target = page.locator(selector + ':focus-visible')
  assert.equal(await target.count(), 1, 'keyboard focus on ' + selector)
  const outline = await target.evaluate((el) => {
    const style = getComputedStyle(el)
    return [style.outlineStyle, style.outlineWidth, style.outlineColor]
  })
  assert.deepEqual(outline, ['solid', '3px', 'rgb(119, 57, 218)'], 'focus outline on ' + selector)
}

async function book(page: Page, origin: string) {
  const requests: [string, string | null][] = []
  const retry = Promise.withResolvers<void>()
  await page.route(origin + '/booking', async (route) => {
    const request = route.request()
    requests.push([request.method(), request.postData()])
    if (requests.length > 1) await retry.promise
    await route.fulfill({ status: requests.length === 1 ? 503 : 204 })
  })
  for (const selector of ['a[href="/"]', 'a[href="/orbit/"]', 'input', 'button']) {
    await page.keyboard.press('Tab')
    await keyboardFocus(page, selector)
    if (selector === 'input') await page.keyboard.type('visitor@example.invalid')
  }
  await page.keyboard.press('Enter')
  await page.getByText('Could not book. Try again.', { exact: true }).waitFor()
  await keyboardFocus(page, 'button')
  await conversions(page, 0)
  const pending = page.waitForRequest(origin + '/booking')
  await page.keyboard.press('Enter')
  await pending
  try {
    await page.evaluate(() => document.forms[0].requestSubmit())
    await conversions(page, 0)
  } finally {
    retry.resolve()
  }
  await page.getByText('Call booked.', { exact: true }).waitFor()
  await keyboardFocus(page, 'output')
  assert.ok(await page.getByRole('button', { name: 'Book a call' }).isDisabled())
  await page.keyboard.press('Enter')
  await page.evaluate(() => document.forms[0].requestSubmit())
  await page.waitForTimeout(100)
  const post = ['POST', 'email=visitor%40example.invalid']
  assert.deepEqual(requests, [post, post])
  return { posts: requests.length, conversions: await conversions(page, 1) }
}

export async function inspect(browser: Browser, dir: string, label: string) {
  const server = preview(join(dir, 'dist'))
  const origin = server.url.origin
  const results = []
  try {
    for (const width of [390, 1440])
      for (const { path, file, title, copy } of pages) {
        const page = await browser.newPage({
          viewport: { width, height: 844 },
          isMobile: width === 390,
          serviceWorkers: 'block',
          reducedMotion: 'no-preference',
        })
        page.setDefaultTimeout(4000)
        const errors: string[] = []
        page.on('pageerror', (err) => errors.push(err.message))
        page.on('response', (response) => {
          if (!response.ok() && response.url() !== origin + '/booking') errors.push(response.url())
        })
        await page.route('**/*', (route) => {
          const request = route.request()
          if (new URL(request.url()).origin === origin && request.method() === 'GET') return route.continue()
          errors.push(request.url())
          return route.abort()
        })
        await page.addInitScript(() =>
          window.addEventListener('studio:booked', () => {
            document.body.dataset.bookings = String(Number(document.body.dataset.bookings ?? 0) + 1)
          }),
        )
        const response = await page.goto(origin + path)
        assert.equal(response?.status(), 200)
        await page.evaluate(() => document.images[0].decode())
        await motion(page, false)
        const normal = await page.screenshot({
          path: join(dir, `${label}-${width}-${file}-normal.png`),
          fullPage: true,
        })
        const boxes = await layout(page, width)
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await motion(page, true)
        const expected = `Phase Fold ${label} ${title} ${copy} Email for a 20-minute studio call Book a call`
        const content = async () =>
          assert.equal((await page.locator('body').innerText()).replace(/\s+/g, ' ').trim(), expected, 'visible copy')
        await content()
        assert.deepEqual(await layout(page, width), boxes)
        const inventory = await page.evaluate(() =>
          performance
            .getEntries()
            .filter((entry) => entry instanceof PerformanceResourceTiming)
            .map((entry) => ({
              path: new URL(entry.name).pathname,
              bodyBytes: entry.encodedBodySize,
              transferBytes: entry.transferSize,
            })),
        )
        const png = await page.screenshot({ path: join(dir, `${label}-${width}-${file}.png`), fullPage: true })
        const booking = await book(page, origin)
        results.push({
          path,
          width,
          boxes,
          inventory,
          booking,
          pixels: [Bun.SHA256.hash(normal, 'hex'), Bun.SHA256.hash(png, 'hex')],
        })
        assert.deepEqual(errors, [])
        if (width === 390 && path === '/') {
          await page.addStyleTag({ content: ':focus-visible { outline: none }' })
          await assert.rejects(keyboardFocus(page, 'output'), /focus outline on output/)
          await page.evaluate(() => window.dispatchEvent(new Event('studio:booked')))
          await assert.rejects(conversions(page, 1), /booking conversions/)
          await page.addStyleTag({ content: 'img {animation: arrive 2s both}' })
          await assert.rejects(motion(page, true), /motion preference/)
          await page.addStyleTag({ content: 'img {width:200vw}' })
          await assert.rejects(layout(page, width), /visible layout/)
          await page.reload()
          await content()
          await page.locator('p').evaluate((el) => el.remove())
          await assert.rejects(content(), /visible copy/)
        }
        await page.close()
      }
    return results
  } finally {
    server.stop(true)
  }
}
