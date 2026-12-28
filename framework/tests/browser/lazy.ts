import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { createBuildContext } from '../../build/build-context'
import { build } from '../../build/index'
import { inPage, mounts } from './behavior'
import { createFixture, startServer } from './fixture'

export async function checkLazy(browser: Browser) {
  const fixture = await createFixture()
  try {
    const { root, repo } = fixture
    const payload = Array.from({ length: 4096 }, (_, index) => Bun.hash(String(index)).toString(16)).join('')
    await Bun.write(
      join(root, 'src/lib/booking.ts'),
      `
      document.body.dataset.loads = String(Number(document.body.dataset.loads || 0) + 1)
      export const booking = "${payload}"
    `,
    )
    await Bun.write(
      join(root, 'src/app.ts'),
      `
      const button = document.querySelector('article button')
      let clicks = 0
      button.onclick = async () => {
        const { booking } = await import('./lib/booking')
        button.textContent = booking.length + ' ' + ++clicks
      }
    `,
    )
    await build({ context: createBuildContext({ rootDir: root }) })
    const preview = await startServer(root, repo, 'preview')
    try {
      await inPage(browser, preview.url, async (page) => {
        const requests: string[] = []
        page.on('request', (request) => {
          if (request.resourceType() === 'script') requests.push(new URL(request.url()).pathname)
        })
        const file = (path: string) => Bun.file(join(root, 'dist', path))
        const bytes = async (paths: string[]) => {
          let gzip = 0
          for (const path of paths) gzip += Bun.gzipSync(await file(path).bytes()).length
          return gzip
        }
        await mounts(page, preview.url, '/docs/')
        await page.waitForLoadState('networkidle')
        const cold = requests.slice()
        const app = cold.filter((path) => /^\/assets\/js\/app[.-]/.test(path))
        assert.equal(await page.locator('body').getAttribute('data-loads'), null)
        await page.getByRole('button', { name: 'Track' }).focus()
        const start = performance.now()
        await page.keyboard.press('Enter')
        await page.getByRole('button', { name: payload.length + ' 1' }).waitFor()
        const firstMs = performance.now() - start
        const first = requests.slice(cold.length)
        await page.keyboard.press('Enter')
        await page.getByRole('button', { name: payload.length + ' 2' }).waitFor()
        assert.equal(await page.locator('body').getAttribute('data-loads'), '1')
        assert.equal(requests.length, cold.length + first.length)
        console.log({
          appGzip: await bytes(app),
          coldGzip: await bytes(cold),
          firstGzip: await bytes(first),
          totalGzip: await bytes(requests),
          firstMs,
          requests,
        })
        assert.equal(app.length, 1)
        assert.equal(first.length, 1)
        assert.match(first[0], /^\/assets\/js\/app-chunk\.[a-f0-9]{8,}\.js$/)
        for (const path of cold) assert.ok(!(await file(path).text()).includes(payload))
        assert.ok((await file(first[0]).text()).includes(payload))
      })
    } finally {
      await preview.stop()
    }
  } finally {
    await fixture.remove()
  }
}

if (import.meta.main) {
  const browser = await chromium.launch()
  try {
    await checkLazy(browser)
  } finally {
    await browser.close()
  }
}

export async function checkImportOrder(browser: Browser) {
  const fixture = await createFixture()
  const { root, repo } = fixture
  const sdk = 'import "https://cdn.test/sdk.js"; import {value} from "./widget"; export {value}'
  const cases = {
    gallery: 'export const hero = () => import("./hero"); const load = () => import("./gallery")',
    external: 'const load = () => import("./map"); export const route = () => import("./route")',
    entry: 'export const value = "set"; const load = () => import("./app")',
    self: 'const load = async () => (await import("./self")).again()',
    cycle: 'const load = async () => (await import("./outer")).again()',
  }
  const results: Record<string, string | null> = {}
  try {
    for (const [name, code] of Object.entries({
      config: 'window.CFG = "set"',
      widget: 'export const value = window.CFG ?? "unset"',
      hero: 'import {value} from "./widget"; import "./config"; export {value}',
      gallery: 'import "./config"; import {value} from "./widget"; export {value}',
      map: sdk,
      route: sdk,
      self: 'export const value = "set"; export const again = () => import("./self")',
      outer: 'export const value = "set"; export {again} from "./middle"',
      middle: 'export {again} from "./inner"',
      inner: 'export const again = () => import("./outer")',
    }))
      await Bun.write(join(root, 'src', name + '.ts'), code)
    const preview = await startServer(root, repo, 'preview')
    try {
      for (const [name, code] of Object.entries(cases)) {
        await Bun.write(
          join(root, 'src/app.ts'),
          `
          ${code}
          const button = document.querySelector("article button")
          button.onclick = async () => {
            try { button.dataset.result = (await load()).value }
            catch(error) { button.dataset.result = String(error) }
          }
        `,
        )
        await build({ context: createBuildContext({ rootDir: root }) })
        await inPage(browser, preview.url, async (page) => {
          await page.route('https://cdn.test/sdk.js', (route) =>
            route.fulfill({
              contentType: 'text/javascript',
              headers: { 'Access-Control-Allow-Origin': '*' },
              body: 'window.CFG = "set"',
            }),
          )
          await mounts(page, preview.url, '/docs/')
          await page.getByRole('button', { name: 'Track' }).press('Enter')
          results[name] = await page.locator('article button[data-result]').getAttribute('data-result')
        })
      }
    } finally {
      await preview.stop()
    }
  } finally {
    await fixture.remove()
  }
  assert.deepEqual(results, { gallery: 'set', external: 'set', entry: 'set', self: 'set', cycle: 'set' })
}
