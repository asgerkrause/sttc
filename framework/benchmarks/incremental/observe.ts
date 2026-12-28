import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import type { Page } from 'playwright-core'

declare global {
  interface Window {
    editFrames: Map<string, number>
  }
}

// Installed before navigation and again on every reload. Polling by Playwright
// can be several frames late, so retain the first matching frame in Chromium.
export function observe(selector = '#rooms > p, #rooms > h1, #rooms > aside') {
  window.editFrames = new Map()
  function frame() {
    for (const element of document.querySelectorAll<HTMLElement>(selector)) {
      const text = element.innerText
      if (window.editFrames.has(text)) continue
      const box = element.getBoundingClientRect()
      if (
        box.height &&
        box.width &&
        box.left < innerWidth &&
        box.right > 0 &&
        box.top < innerHeight &&
        box.bottom > 0 &&
        element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      ) {
        window.editFrames.set(text, performance.timeOrigin + performance.now())
      }
    }
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

// Map the browser epoch to Bun's monotonic clock using the shortest round trip.
async function calibrate(page: Page) {
  let roundTripMs = Infinity
  let offset = 0
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    const epoch = await page.evaluate(() => performance.timeOrigin + performance.now())
    const end = performance.now()
    if (end - start < roundTripMs) {
      roundTripMs = end - start
      offset = epoch - (start + end) / 2
    }
  }
  return { offset, roundTripMs }
}

async function* events(stream: ReadableStream<Uint8Array<ArrayBuffer>>) {
  let buffer = ''
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    while (buffer.includes('\n\n')) {
      const end = buffer.indexOf('\n\n')
      const event = buffer.slice(0, end).match(/^event: (.+)$/m)?.[1]
      buffer = buffer.slice(end + 2)
      yield event
    }
  }
  throw new Error('dev event stream closed')
}

export async function edit(
  page: Page,
  path: string,
  source: string,
  expected: string,
  onPublish?: () => void,
  intermediate?: string,
) {
  const url = page.url()
  const generation = async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) })
    assert.ok(response.ok)
    const html = await response.text()
    const id = html.match(/data-build="([^"]+)"/)?.[1]
    assert.ok(id, 'missing dev generation')
    return { id, html }
  }
  const before = await generation()
  assert.ok(!before.html.includes(expected), 'edit already served')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 30000)
  try {
    const response = await fetch(new URL('/__snz/events?build=' + before.id, url), { signal: controller.signal })
    assert.ok(response.ok && response.body)
    const stream = events(response.body)
    assert.equal((await stream.next()).value, 'hello', 'stale generation before save')
    const documentId = await page.evaluate(() => performance.timeOrigin)
    const { offset, roundTripMs } = await calibrate(page)
    const start = performance.now()
    if (intermediate) writeFileSync(path, intermediate)
    writeFileSync(path, source)
    async function publication() {
      const event = (await stream.next()).value
      const publishedMs = performance.now() - start
      assert.ok(event && event !== 'hello' && event !== 'build-error', 'unexpected dev event: ' + event)
      onPublish?.()
      const after = await generation()
      assert.notEqual(after.id, before.id, 'stale generation after save')
      assert.ok(after.html.includes(expected), 'stale served HTML')
      return { event, publishedMs, previousGeneration: before.id, generation: after.id }
    }
    async function frame() {
      const handle = await page.waitForFunction((text) => {
        const epoch = window.editFrames.get(text)
        return epoch && { epoch, origin: performance.timeOrigin }
      }, expected)
      const automationMs = performance.now() - start
      const result = await handle.jsonValue()
      assert.ok(result)
      const frameMs = result.epoch - offset - start
      assert.ok(frameMs > 0, 'frame predates save')
      return { frameMs, automationMs, roundTripMs, update: result.origin === documentId ? 'patch' : 'reload' }
    }
    const [published, visible] = await Promise.all([publication(), frame()])
    return { ...published, ...visible }
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}
