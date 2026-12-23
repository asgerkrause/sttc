import assert from 'node:assert/strict'
import type { Browser, BrowserContextOptions, Page } from 'playwright-core'
import { externalImports } from './css-imports'

declare global {
  interface Window {
    browserProbe: { pages: string[]; tracks: unknown[]; id: string }
  }
}

export async function inPage(
  browser: Browser,
  url: string,
  run: (page: Page) => Promise<void>,
  options: BrowserContextOptions = {},
  expected?: RegExp,
) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    reducedMotion: 'reduce',
    ...options,
  })
  const errors: string[] = []
  context.on('weberror', (event) => errors.push(event.error().message))
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort(),
  )
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(4_000)
    page.on('console', (message) => {
      if (message.type() === 'error' && !expected?.test(message.text())) errors.push(message.text())
    })
    // Install after the initial about:blank document, which has no crypto.randomUUID.
    await page.addInitScript(() => {
      window.browserProbe = { pages: [], tracks: [], id: crypto.randomUUID() }
      document.addEventListener('snz:page', (event) => window.browserProbe.pages.push(event.detail.slug))
      document.addEventListener('snz:track', (event) => window.browserProbe.tracks.push(event.detail))
      document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('js'))
    })
    await run(page)
    assert.deepEqual(errors, [], 'browser console/uncaught errors')
  } finally {
    await context.close()
  }
}

export async function mounts(page: Page, url: string, path = '/') {
  await page.goto(url + path)
  await page.getByRole('button', { name: 'Track', exact: true }).waitFor()
  assert.equal(await page.locator('header').getAttribute('data-mounts'), '1', 'header mounts once')
  assert.equal(await page.locator('article').getAttribute('data-mounts'), '1', 'main mounts once')
  assert.deepEqual(
    await page.evaluate(() => window.browserProbe.pages),
    [path === '/' ? 'index' : 'docs'],
    'page event once',
  )
}

export async function disclosure(page: Page, url: string) {
  await mounts(page, url)
  const menu = page.getByRole('button', { name: 'Menu', exact: true })
  await menu.focus()
  await page.keyboard.press('Enter')
  assert.equal(await menu.getAttribute('aria-expanded'), 'true', 'keyboard opens disclosure')
  const link = page.getByRole('link', { name: 'Docs', exact: true })
  await link.focus()
  await page.keyboard.press('Escape')
  assert.equal(await menu.getAttribute('aria-expanded'), 'false', 'Escape closes disclosure')
  assert.equal(await menu.evaluate((el) => el === document.activeElement), true, 'Escape restores focus')
  await page.keyboard.press('Space')
  await page.getByRole('link', { name: 'Jump', exact: true }).click()
  assert.equal(await menu.getAttribute('aria-expanded'), 'false', 'anchor closes disclosure')
  await page.waitForFunction(() => location.hash === '#target' && scrollY > 0)
}

export async function reducedMotion(page: Page, url: string) {
  await mounts(page, url)
  assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true)
  assert.equal(await page.evaluate(() => 'lenis' in window), false, 'reduced motion excludes Lenis')
  assert.equal(
    await page.locator('script[src*="vendor/lenis"],link[href*="lenis.css"]').count(),
    0,
    'reduced motion loads no Lenis assets',
  )
  await page.getByRole('link', { name: 'Go to target' }).click()
  await page.waitForFunction(() => location.hash === '#target' && scrollY > 0)
}

async function disclosureFocus(page: Page) {
  for (const root of ['src', 'templates/default/src']) {
    const styles = new URL(`../../../${root}/styles/`, import.meta.url)
    const tokens = await Bun.file(new URL('tokens.css', styles)).text()
    const css = await Bun.file(new URL('crft.css', styles)).text()
    await page.setContent(`<!doctype html><style>${tokens}\n${css}</style>
      <details><summary>Contact</summary><a href="#visit">Book a visit</a></details>`)
    await page.keyboard.press('Tab')
    const summary = page.locator('summary')
    assert.ok(await summary.evaluate((el) => el.matches(':focus-visible')), root)
    const details = page.locator('details')
    assert.equal(
      await details.evaluate((el) => getComputedStyle(el).overflow),
      'visible',
      `${root} clips summary focus`,
    )
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    assert.ok(await page.locator('a').evaluate((el) => el.matches(':focus-visible')), root)
    assert.equal(
      await details.evaluate((el) => getComputedStyle(el, '::details-content').overflow),
      'visible',
      `${root} clips link focus`,
    )
  }
}

export function cases(browser: Browser, url: string) {
  return [
    [
      'mounts, page and track events',
      () =>
        inPage(browser, url, async (page) => {
          await mounts(page, url)
          await page.getByRole('button', { name: 'Track', exact: true }).click()
          await page.evaluate(() => window.snz.track('API', { value: 7 }))
          assert.deepEqual(await page.evaluate(() => window.browserProbe.tracks), [
            { event: 'Probe', data: { location: 'main' } },
            { event: 'API', data: { value: 7 } },
          ])
          assert.deepEqual(await page.evaluate(() => window.browserProbe.pages), ['index'])
        }),
    ],
    [
      'two scripted components on one root both mount once',
      () =>
        inPage(browser, url, async (page) => {
          await page.goto(url + '/shared/')
          await page.waitForFunction(() => window.browserProbe.pages.length > 0)
          const roots = await page.locator('p').evaluateAll((els) => els.map((el) => ({ ...el.dataset })))
          assert.deepEqual(roots, [
            { snzComponent: 'Inner Outer', inner: '1', outer: '1' },
            { snzComponent: 'Inner', inner: '1' },
          ])
        }),
    ],
    [
      'every mount function runs once per root',
      () =>
        inPage(
          browser,
          url,
          async (page) => {
            await mounts(page, url, '/docs/')
            const calls = await page.evaluate(() => {
              const log: string[] = []
              const shared = document.createElement('p')
              shared.setAttribute('data-snz-component', 'One Two')
              document.body.append(shared)
              const again = (el: Element) => void log.push(`again ${el.tagName}`)
              window.snz.registerComponent('Probe', again)
              window.snz.registerComponent('Probe', again)
              window.snz.registerComponent('Two', () => void log.push('two'))
              window.snz.registerComponent('One', () => {
                log.push('one')
                throw new Error('mount failure stays with its own function')
              })
              window.snz.registerComponent('One', () => void log.push('one more'))
              return log
            })
            assert.deepEqual(calls, ['again ARTICLE', 'two', 'one', 'one more'])
            assert.equal(await page.locator('article').getAttribute('data-mounts'), '1', 'lifecycle script ran once')
          },
          {},
          /mount failure stays/,
        ),
    ],
    [
      'late visibility subscribers get their first state',
      () =>
        inPage(browser, url, async (page) => {
          await mounts(page, url)
          const calls = await page.evaluate(async () => {
            const log: string[] = []
            const until = async (...entries: string[]) => {
              const deadline = performance.now() + 4_000
              while (performance.now() < deadline && !entries.every((entry) => log.includes(entry)))
                await new Promise(requestAnimationFrame)
            }
            const box = document.createElement('p')
            box.textContent = 'Box'
            box.style.cssText = 'position:fixed;top:0;height:20px'
            document.body.append(box)
            const watch = (name: string) => ({
              enter: () => void log.push(`${name} enter`),
              exit: () => void log.push(`${name} exit`),
              change: () => void log.push(`${name} change`),
            })
            window.snz.onVisible(box, watch('first'))
            await until('first enter')
            const stop = window.snz.onVisible(box, watch('second'))
            await until('second enter')
            window.snz.onActive(box, watch('active'))
            await until('active enter')
            stop()
            box.style.display = 'none'
            await until('first exit', 'active exit')
            return log
          })
          assert.deepEqual(calls, [
            'first change',
            'first enter',
            'second change',
            'second enter',
            'active change',
            'active enter',
            'first change',
            'first exit',
            'active change',
            'active exit',
          ])
        }),
    ],
    [
      'a visibility subscription made in a callback gets one first state',
      () =>
        inPage(browser, url, async (page) => {
          await mounts(page, url)
          const log = await page.evaluate(async () => {
            const nested: boolean[] = []
            const late: boolean[] = []
            const active: boolean[] = []
            const box = document.createElement('p')
            box.textContent = 'Box'
            document.body.prepend(box)
            const stop = window.snz.onVisible(box, {
              enter: () => void window.snz.onVisible(box, { change: ({ visible }) => void nested.push(visible) }),
            })
            await new Promise((resolve) => setTimeout(resolve, 300))
            // Each one starts with the last known state, then gets the change once.
            window.snz.onVisible(box, { change: ({ visible }) => void late.push(visible) })
            window.snz.onActive(box, { change: ({ active: now }) => void active.push(now) })
            // Only the first call counts, also when there are more calls than subscriptions.
            for (let i = 0; i < 5; i++) stop()
            // A tab switch before the first state arrives reports nothing by itself.
            Object.defineProperty(document, 'hidden', { value: true, configurable: true })
            document.dispatchEvent(new Event('visibilitychange'))
            Reflect.deleteProperty(document, 'hidden')
            await new Promise((resolve) => setTimeout(resolve, 100))
            box.style.display = 'none'
            await new Promise((resolve) => setTimeout(resolve, 300))
            return { nested, late, active }
          })
          assert.deepEqual(log, { nested: [true, false], late: [true, false], active: [true, false] })
        }),
    ],
    [
      'page handlers registered by a page handler run once',
      () =>
        inPage(browser, url, async (page) => {
          await page.addInitScript(() => {
            document.addEventListener('DOMContentLoaded', () => {
              const log = (name: string) => () => void window.browserProbe.tracks.push(name)
              const { onPage } = window.snz
              onPage('*', () => {
                onPage('*', log('nested all'))
                onPage('docs', log('nested docs'))
                onPage('index', log('other page'))
                off()
              })
              onPage('docs', () => onPage('*', log('nested from slug')))
              const off = onPage('docs', log('removed'))
            })
          })
          await mounts(page, url, '/docs/')
          assert.deepEqual(await page.evaluate(() => window.browserProbe.tracks), [
            'nested all',
            'nested docs',
            'nested from slug',
          ])
        }),
    ],
    ['moved external imports keep the order of layers', () => externalImports(browser)],
    [
      'native disclosure focus stays visible without JavaScript',
      () => inPage(browser, url, disclosureFocus, { javaScriptEnabled: false }),
    ],
    ['keyboard disclosure, Escape focus and anchor', () => inPage(browser, url, (page) => disclosure(page, url))],
    [
      'native navigation and direct directory assets',
      () =>
        inPage(browser, url, async (page) => {
          const apps: string[] = []
          page.on('request', (request) => {
            if (/^\/assets\/js\/app\.[a-f0-9]+\.js$/.test(new URL(request.url()).pathname)) apps.push(request.url())
          })
          await mounts(page, url, '/docs/')
          assert.equal(apps.length, 1, 'one app request for the component scripts')
          assert.equal(await page.locator('#intro').evaluate((el) => getComputedStyle(el).minHeight), '1080px')
          const id = await page.evaluate(() => window.browserProbe.id)
          await page.getByRole('link', { name: 'Home', exact: true }).click()
          await page.waitForURL(url + '/')
          await page.waitForLoadState('load')
          assert.notEqual(await page.evaluate(() => window.browserProbe.id), id, 'navigation creates a document')
          assert.equal(await page.locator('header').getAttribute('data-mounts'), '1')
          assert.deepEqual(await page.evaluate(() => window.browserProbe.pages), ['index'])
          await page.getByRole('link', { name: 'Read docs' }).click()
          await page.waitForURL(url + '/docs/')
          await page.waitForLoadState('load')
          assert.deepEqual(await page.evaluate(() => window.browserProbe.pages), ['docs'])
        }),
    ],
    [
      'missing route serves site 404',
      () =>
        inPage(
          browser,
          url,
          async (page) => {
            assert.equal((await page.goto(url + '/missing-page/'))?.status(), 404)
            await page.getByRole('heading', { name: 'Fixture not found' }).waitFor()
          },
          {},
          /404 \(Not Found\)/,
        ),
    ],
    [
      'no-JS content and native links',
      () =>
        inPage(
          browser,
          url,
          async (page) => {
            await page.goto(url + '/')
            await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
            await page.getByRole('link', { name: 'Docs', exact: true }).click()
            await page.waitForURL(url + '/docs/')
            await page.getByRole('heading', { name: 'Docs', exact: true }).waitFor()
            await page.getByRole('link', { name: 'Go to target' }).click()
            await page.waitForFunction(() => location.hash === '#target' && scrollY > 0)
          },
          { javaScriptEnabled: false },
        ),
    ],
    ['reduced motion retains native scrolling with JS', () => inPage(browser, url, (page) => reducedMotion(page, url))],
    [
      'normal motion activates real Lenis',
      () =>
        inPage(
          browser,
          url,
          async (page) => {
            await mounts(page, url)
            await page.waitForFunction(() => 'lenis' in window && document.documentElement.classList.contains('lenis'))
          },
          { reducedMotion: 'no-preference' },
        ),
    ],
  ] satisfies [string, () => Promise<void>][]
}
