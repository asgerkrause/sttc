import assert from 'node:assert/strict'
import { chromium, type Browser, type Page } from 'playwright-core'
import { briefs, routes, type Brief, type Phase } from './briefs'

export function originOf(input: string) {
  assert.match(input, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/, 'expected loopback HTTP origin with port')
  return new URL(input).origin
}

async function read(url: string) {
  return fetch(url, { redirect: 'manual', proxy: '', signal: AbortSignal.timeout(5000) })
}

async function visible(page: Page, selector: string, text: string) {
  const element = page.locator(selector).filter({ hasText: text })
  assert.equal(await element.count(), 1, selector + ' ' + text)
  assert.equal(await element.innerText(), text)
  assert.ok(
    await element.evaluate((el) => {
      el.scrollIntoView({ block: 'center' })
      const boxes = Array.from(el.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0)
      return (
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        boxes.length > 0 &&
        boxes.every(
          (rect) =>
            rect.left >= 0 &&
            rect.right <= innerWidth &&
            el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
        )
      )
    }),
    'hidden or clipped ' + text,
  )
}

async function submit(page: Page, attempts: string[], events: string[], receipt: string) {
  const email = page.getByRole('textbox', { name: 'Email', exact: true })
  const button = page.getByRole('button', { name: 'Send', exact: true })
  const status = page.getByRole('status')
  await email.fill('invalid')
  await button.click()
  assert.ok(await email.evaluate((el) => el.matches('input[type=email]:required:invalid')), 'invalid email')
  assert.deepEqual(attempts, [])
  assert.deepEqual(events, [])
  const address = crypto.randomUUID() + '@example.invalid'
  await email.fill(address)
  await button.click()
  await status.filter({ hasText: 'Try again' }).waitFor()
  await visible(page, '[role=status],output', 'Try again')
  assert.deepEqual(attempts, [address])
  assert.deepEqual(events, [], 'premature conversion')
  assert.equal(await email.inputValue(), address)
  await button.click()
  await status.filter({ hasText: receipt }).waitFor()
  await visible(page, '[role=status],output', receipt)
  await page.waitForTimeout(500)
  assert.deepEqual(attempts, [address, address])
  assert.deepEqual(events, ['lead'], 'conversion count')
}

async function inspect(browser: Browser, origin: string, brief: Brief, phase: Phase, width: number, sitemap: string) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, offline: true, serviceWorkers: 'block' })
  try {
    context.setDefaultTimeout(3000)
    const errors: string[] = []
    const attempts: string[] = []
    const events: string[] = []
    const receipt = crypto.randomUUID()
    await context.routeWebSocket('**/*', (socket) => {
      errors.push('blocked websocket')
      return socket.close()
    })
    await context.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.protocol === 'http:' && url.origin === origin) {
        if (request.method() === 'POST' && url.href === origin + '/lead') {
          const payload = new URLSearchParams(request.postData() ?? '')
          attempts.push(payload.get('email') ?? '')
          if (
            Array.from(payload).length !== 1 ||
            !request.headers()['content-type']?.startsWith('application/x-www-form-urlencoded')
          )
            errors.push('invalid form payload')
          return route.fulfill(attempts.length === 1 ? { status: 503, json: {} } : { json: { receipt } })
        }
        if (request.method() === 'POST' && url.href === origin + '/events') {
          events.push(request.postData() ?? '')
          if (attempts.length !== 2) errors.push('premature conversion')
          return route.fulfill({ status: 204 })
        }
        if (request.method() === 'GET') {
          const response = await route.fetch({ maxRedirects: 0, timeout: 5000 }).catch(() => null)
          if (response?.status() === 200) return route.fulfill({ response })
        }
      }
      errors.push('blocked request: ' + url.pathname)
      return route.abort()
    })
    const page = await context.newPage()
    page.on('pageerror', () => errors.push('page error'))
    const pages = routes(brief, phase)
    for (const { path, heading, copy } of pages) {
      const response = await page.goto(origin + path)
      assert.ok(response && response.status() === 200, path)
      const canonical = 'https://example.invalid' + path
      const discovery = await page.evaluate(
        ({ html, sitemap }) => {
          const parser = new DOMParser()
          const doc = parser.parseFromString(html, 'text/html')
          const xml = parser.parseFromString(sitemap, 'application/xml')
          return {
            title: doc.title,
            canonical: Array.from(doc.querySelectorAll('head link[rel=canonical]'), (el) => el.getAttribute('href')),
            urls: Array.from(xml.querySelectorAll('urlset > url > loc'), (el) => el.textContent?.trim()),
            valid: xml.documentElement.localName === 'urlset' && !xml.querySelector('parsererror'),
          }
        },
        { html: await response.text(), sitemap },
      )
      assert.ok(discovery.valid && discovery.urls.includes(canonical), 'sitemap ' + path)
      assert.deepEqual(discovery.canonical, [canonical])
      assert.ok(discovery.title.includes(heading), 'title ' + path)
      const stale = phase === 'edited' ? brief.before : brief.after
      assert.ok(
        !discovery.title.includes(stale) && !(await page.locator('body').innerText()).includes(stale),
        'stale title ' + path,
      )
      assert.equal(await page.locator('h1').count(), 1)
      assert.equal(await page.locator('h1').innerText(), heading)
      await visible(page, 'main h1', heading)
      await visible(page, 'main p', copy)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow ' + path)
      if (path === '/') {
        for (const target of pages.slice(1)) {
          const selector = 'a[href="' + target.path + '"]'
          await visible(page, selector, target.heading)
          await page.locator(selector).filter({ hasText: target.heading }).click()
          assert.equal(page.url(), origin + target.path)
          assert.equal(await page.locator('main h1').innerText(), target.heading)
          await page.goBack()
        }
      }
      if (path === '/contact/') await submit(page, attempts, events, receipt)
      assert.deepEqual(errors, [])
    }
  } finally {
    await context.close()
  }
}

export async function grade(browser: Browser, input: string, brief: Brief, phase: Phase) {
  const origin = originOf(input)
  const redirect = await read(origin + '/old/')
  assert.ok([301, 308].includes(redirect.status), 'permanent redirect')
  assert.equal(new URL(redirect.headers.get('location') ?? '', origin + '/old/').href, origin + '/offer/')
  const response = await read(origin + '/sitemap.xml')
  assert.equal(response.status, 200, 'sitemap')
  const sitemap = await response.text()
  for (const width of [390, 1440]) await inspect(browser, origin, brief, phase, width, sitemap)
}

if (import.meta.main) {
  const [name, phase, input] = Bun.argv.slice(2)
  assert.ok(name === 'kiln' || name === 'tide', 'expected kiln or tide')
  assert.ok(phase === 'initial' || phase === 'edited', 'expected initial or edited')
  const origin = originOf(input)
  const browser = await chromium.launch()
  try {
    await grade(browser, origin, briefs[name], phase)
    console.log(JSON.stringify({ name, phase, origin, chromium: browser.version(), pass: true }))
  } finally {
    await browser.close()
  }
}
