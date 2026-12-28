import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { edit, observe } from './observe'
import { compare, publicationCheck } from './site'

test('a same-document patch needs a fresh generation and complete output at publication', async () => {
  const browser = await chromium.launch()
  const root = mkdtempSync(join(tmpdir(), 'sttc-publication-'))
  const source = join(root, 'source')
  const dist = join(root, 'dist')
  const clean = join(root, 'clean')
  const aggregate = join(dist, 'llms-full.txt')
  for (const path of [dist, clean]) {
    mkdirSync(join(path, 'rooms/1'), { recursive: true })
    for (const file of ['llms-full.txt', 'rooms/index.html', 'rooms/1/index.html'])
      writeFileSync(join(path, file), 'new')
  }
  writeFileSync(source, 'original')
  const current = () => readFileSync(source, 'utf8')
  let generation = 'original'
  let repair: Promise<void> = Promise.resolve()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === '/__snz/events') {
        const before = current()
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue('event: hello\ndata: {}\n\n')
              while (current() === before && !req.signal.aborted) await Bun.sleep(5)
              if (req.signal.aborted) return
              if (current() !== 'stale') generation = current()
              if (current() === 'delayed') {
                writeFileSync(aggregate, 'old')
                repair = Bun.sleep(150).then(() => writeFileSync(aggregate, 'new'))
              }
              controller.enqueue('event: patch\ndata: {}\n\n')
              controller.close()
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        )
      }
      if (new URL(req.url).pathname === '/patch' && current() === 'delayed') {
        await Bun.sleep(250)
      }
      return new Response(`<main id="rooms" data-build="${generation}"><p>${current()}</p></main>`, {
        headers: { 'Content-Type': 'text/html' },
      })
    },
  })
  try {
    const page = await browser.newPage()
    await page.addInitScript(observe)
    await page.goto(server.url.href)
    await page.evaluate(() => {
      setInterval(async () => {
        const html = await (await fetch('/patch')).text()
        const text = new DOMParser().parseFromString(html, 'text/html').querySelector('p')?.textContent
        const p = document.querySelector('p')
        if (p && text && p.textContent !== text) p.textContent = text
      }, 25)
    })
    const save = (value: string) => edit(page, source, value, value, publicationCheck(dist, clean))
    expect((await save('fresh')).update).toBe('patch')
    await expect(save('stale')).rejects.toThrow('stale generation after save')
    await page.waitForFunction(() => window.editFrames.has('stale'))
    await expect(save('delayed')).rejects.toThrow('stale output: llms-full.txt')
    await repair
    await page.waitForFunction(() => window.editFrames.has('delayed'))
    expect(compare(dist, clean)).toBe(3)
  } finally {
    await browser.close()
    await server.stop(true)
    await repair
    rmSync(root, { recursive: true, force: true })
  }
}, 15000)

test('only visible starter paragraph text in the viewport records a frame', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent(
      '<section id="hero"><div><p style="opacity:0">Hidden</p><p>Wrong paragraph</p></div></section>',
    )
    await page.evaluate(observe, '#hero > div > p:first-child')
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(await page.evaluate(() => window.editFrames.size)).toBe(0)
    await page
      .locator('p')
      .first()
      .evaluate((p) => p.removeAttribute('style'))
    await page.waitForFunction(() => window.editFrames.has('Hidden'))
    expect(await page.evaluate(() => window.editFrames.has('Wrong paragraph'))).toBe(false)
  } finally {
    await browser.close()
  }
}, 15000)
