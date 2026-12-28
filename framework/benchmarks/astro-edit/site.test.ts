import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { observe } from '../incremental/observe'
import { check, checkBuild, notice, original } from './site'

function html(title: string) {
  return `<main><section id="rooms"><h1 id="heading">${title}</h1><p>${original}</p><aside>${notice}</aside></section></main>`
}

test('a missing or duplicated last route invalidates the entire build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'routes-'))
  try {
    for (const [file, title] of [
      ['index', 'Guest house'],
      ['404', 'Missing room'],
      ['rooms/index', 'Rooms'],
    ]) {
      await Bun.write(join(root, 'dist', file + '.html'), html(title))
    }
    const last = join(root, 'dist/rooms/1/index.html')
    expect(() => checkBuild(root, 4)).toThrow()
    await Bun.write(last, html('Rooms'))
    expect(() => checkBuild(root, 4)).toThrow()
    await Bun.write(last, html('Room 1'))
    checkBuild(root, 4)
  } finally {
    rmSync(root, { recursive: true })
  }
})

test('stale paragraph or missing notice fails even with fresh text elsewhere', () => {
  const body = html('Rooms')
  check(body, 'rooms')
  expect(() => check(body + '<!-- New -->', 'rooms', 'New')).toThrow()
  expect(() => check(body.replace('<aside>' + notice + '</aside>', ''), 'rooms')).toThrow()
  expect(() => check(body, 'rooms', original, 'New')).toThrow()
})

test('frames require visible text in the viewport', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent(
      html('Rooms').replace('<p>', '<p hidden>').replace('<aside>', '<aside style="margin-top:200vh">'),
    )
    await page.evaluate(observe, undefined)
    await page.waitForFunction(() => window.editFrames.has('Rooms'))
    expect(await page.evaluate(() => Array.from(window.editFrames.keys()))).toEqual(['Rooms'])
    await page.locator('p').evaluate((p) => p.removeAttribute('hidden'))
    await page.waitForFunction((text) => window.editFrames.has(text), original)
  } finally {
    await browser.close()
  }
})
