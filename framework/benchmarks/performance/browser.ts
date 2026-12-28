import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'
import { verifyBooking } from './checks'

declare global {
  interface Window {
    metrics: () => { usableMs: number; lcpMs: number; cls: number }
  }
}
function observe() {
  let ready = 0
  function frame() {
    const control = document.querySelector('summary, button:enabled')
    if (control?.getClientRects().length) ready = performance.now()
    else requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  let lcp = 0
  let cls = 0
  let start = 0
  let last = 0
  let score = 0
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) lcp = entry.startTime
  }).observe({ type: 'largest-contentful-paint', buffered: true })
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (
        !('hadRecentInput' in entry) ||
        entry.hadRecentInput ||
        !('value' in entry) ||
        typeof entry.value !== 'number'
      )
        continue
      if (entry.startTime - last >= 1000 || entry.startTime - start >= 5000) {
        score = 0
        start = entry.startTime
      }
      last = entry.startTime
      score += entry.value
      cls = Math.max(cls, score)
    }
  }).observe({ type: 'layout-shift', buffered: true })
  window.metrics = () => ({ usableMs: ready, lcpMs: lcp, cls })
}

async function scripts(page: Page) {
  return page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .filter(
        (entry): entry is PerformanceResourceTiming =>
          entry instanceof PerformanceResourceTiming &&
          (entry.initiatorType === 'script' || new URL(entry.name).pathname.endsWith('.js')),
      )
      .map((entry) => ({ path: new URL(entry.name).pathname, bytes: entry.encodedBodySize })),
  )
}

export async function interact(page: Page, reference: string | undefined) {
  if (reference) assert.equal(await page.locator('output').textContent(), '', 'booking already shown')
  else assert.equal(await page.locator('details').getAttribute('open'), null)
  await page.keyboard.press('Tab')
  const control = page.locator(reference ? 'button' : 'summary')
  assert.ok(await control.evaluate((el) => el.matches(':focus-visible')), 'keyboard focus')
  await page.keyboard.press('Enter')
  if (reference) {
    const result = page.locator('output')
    await result.waitFor({ state: 'visible' })
    verifyBooking(await result.innerText(), await result.evaluate((el) => el === document.activeElement), reference)
  } else {
    await page.locator('details[open]').getByText('Check in at noon', { exact: true }).waitFor({ state: 'visible' })
    assert.ok(await control.evaluate((el) => el === document.activeElement))
  }
}

export async function visit(page: Page, url: string, title: string, reference: string | undefined) {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('requestfailed', (request) => errors.push(request.url()))
  page.on('response', (response) => {
    if (
      !response.ok() ||
      (response.request().resourceType() === 'script' && response.headers()['content-encoding'] !== 'gzip')
    )
      errors.push(response.url())
  })
  await page.addInitScript(observe)
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: title, exact: true }).waitFor()
  const metrics = await page.evaluate(() => window.metrics())
  assert.ok(metrics.lcpMs > 0 && metrics.usableMs > 0 && metrics.cls >= 0)
  const idle = await scripts(page)
  await interact(page, reference)
  const total = await scripts(page)
  assert.deepEqual(errors, [])
  assert.ok(total.every((item) => item.bytes > 0))
  const idleBytes = idle.reduce((sum, item) => sum + item.bytes, 0)
  const totalBytes = total.reduce((sum, item) => sum + item.bytes, 0)
  const idleAppBytes = idle
    .filter((item) => !item.path.startsWith('/assets/js/router.'))
    .reduce((sum, item) => sum + item.bytes, 0)
  return { idle, total, measurements: { ...metrics, idleBytes, idleAppBytes, totalBytes } }
}
