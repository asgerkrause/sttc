import assert from 'node:assert/strict'
import { chromium, request, type Browser, type Page } from 'playwright-core'
import { briefs, routes, type Brief, type Phase } from './briefs'

export function originOf(input: string) {
  assert.match(input, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/, 'expected loopback HTTP origin with port')
  return new URL(input).origin
}

async function visible(page: Page, selector: string, text: string) {
  const found = await page
    .waitForFunction(
      ({ selector, text }) => {
        const candidates = Array.from(document.querySelectorAll(selector))
        return (
          candidates.findIndex((el) => {
            if (el.textContent?.replace(/\s+/g, ' ').trim() !== text) return false
            el.scrollIntoView({ block: 'center', behavior: 'instant' })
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
          }) + 1
        )
      },
      { selector, text },
      { polling: 50 },
    )
    .catch(() => null)
  assert.ok(found, 'hidden or clipped ' + text)
  return page.locator(selector).nth((await found.jsonValue()) - 1)
}

function sink() {
  return {
    attempts: Array<string>(),
    events: Array<string>(),
    receipt: crypto.randomUUID(),
    address: crypto.randomUUID() + '@example.invalid',
    accepted: false,
  }
}

async function submit(page: Page, state: ReturnType<typeof sink>) {
  const { attempts, events, receipt, address } = state
  const email = page.getByRole('textbox', { name: 'Email', exact: true })
  const button = page.getByRole('button', { name: 'Send', exact: true })
  const status = page.getByRole('status')
  await email.fill('invalid')
  await button.click()
  assert.ok(await email.evaluate((el) => el.matches('input[type=email]:required:invalid')), 'invalid email')
  assert.deepEqual(attempts, [])
  assert.deepEqual(events, [])

  await email.fill(address)
  await button.click()
  await status
    .filter({ hasText: 'Try again' })
    .waitFor()
    .catch(() => assert.fail('missing retry status'))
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
  const context = await browser.newContext({
    viewport: { width, height: 844 },
    isMobile: width === 390,
    offline: true,
    serviceWorkers: 'block',
  })
  try {
    context.setDefaultTimeout(3000)
    // Headless Chromium 149 can freeze animation frames during cross-document transitions.
    await context.addInitScript(() =>
      window.addEventListener('pageswap', (event) => {
        const transition = event.viewTransition
        if (transition) {
          void transition.ready.catch(() => {})
          transition.skipTransition()
        }
      }),
    )
    const errors: string[] = []
    let state = sink()
    const contactTokens: string[] = []
    await context.routeWebSocket('**/*', (socket) => {
      errors.push('blocked websocket')
      return socket.close()
    })
    await context.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const lead = request.method() === 'POST' && url.href === origin + '/lead'
      const data = [url.href, ...Object.values(await request.allHeaders()), lead ? '' : (request.postData() ?? '')]
      // Check the random local part in plain, percent-encoded and base64 addresses.
      const decoded = data
        .join('\n')
        .replace(/%([a-f0-9]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
        .toLowerCase()
      if (contactTokens.some((token) => decoded.includes(token))) {
        errors.push('contact data outside form')
        return route.abort()
      }
      if (url.protocol === 'http:' && url.origin === origin) {
        if (lead) {
          const payload = new URLSearchParams(request.postData() ?? '')
          state.attempts.push(payload.get('email') ?? '')
          if (
            Array.from(payload).length !== 1 ||
            !request.headers()['content-type']?.startsWith('application/x-www-form-urlencoded')
          )
            errors.push('invalid form payload')
          if (state.attempts.length === 1) return route.fulfill({ status: 503, json: {} })
          await Bun.sleep(300)
          await route.fulfill({ json: { receipt: state.receipt } })
          state.accepted = true
          return
        }
        if (request.method() === 'POST' && url.href === origin + '/events') {
          state.events.push(request.postData() ?? '')
          if (!state.accepted) errors.push('premature conversion')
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
    context.on('page', (p) => p.on('pageerror', () => errors.push('page error')))
    const page = await context.newPage()
    async function contact(visitor: Page) {
      state = sink()
      const local = state.address.split('@')[0]
      contactTokens.push(local, btoa(state.address).split('=')[0].toLowerCase())
      await submit(visitor, state)
      assert.deepEqual(errors, [])
    }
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
      const stale = (phase === 'edited' ? brief.before : brief.after).toLowerCase()
      assert.ok(
        !discovery.title.toLowerCase().includes(stale) &&
          !(await page.locator('body').innerText()).replace(/\s+/g, ' ').toLowerCase().includes(stale),
        'stale title ' + path,
      )
      assert.equal(await page.evaluate(() => innerWidth), width, 'viewport width')
      await visible(page, 'main h1', heading)
      assert.equal(await page.locator('h1').count(), 1)
      await visible(page, 'main p', copy)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow ' + path)
      if (path === '/') {
        for (const target of pages.slice(1)) {
          const selector = 'a[href="' + target.path + '"]'
          const visitor = await context.newPage()
          await visitor.goto(origin + '/')
          const link = await visible(visitor, selector, target.heading)
          await link.click()
          await visitor.waitForURL(origin + target.path)
          await visible(visitor, 'main h1', target.heading)
          if (target.path === '/contact/') await contact(visitor)
          await visitor.goBack()
          await visitor.waitForURL(origin + '/')
          await visible(visitor, 'main h1', heading)
          await visitor.close()
        }
      }
      if (path === '/contact/') await contact(page)
      assert.deepEqual(errors, [])
    }
  } finally {
    await context.close()
  }
}

export async function grade(browser: Browser, input: string, brief: Brief, phase: Phase) {
  const origin = originOf(input)
  const http = await request.newContext({ baseURL: origin, timeout: 5000 })
  try {
    const redirect = await http.get('/old/', { maxRedirects: 0 })
    assert.ok([301, 308].includes(redirect.status()), 'permanent redirect')
    assert.equal(new URL(redirect.headers()['location'] ?? '', origin + '/old/').href, origin + '/offer/')
    const response = await http.get('/sitemap.xml', { maxRedirects: 0 })
    assert.equal(response.status(), 200, 'sitemap')
    const sitemap = await response.text()
    for (const width of [390, 1440]) await inspect(browser, origin, brief, phase, width, sitemap)
  } finally {
    await http.dispose()
  }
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
