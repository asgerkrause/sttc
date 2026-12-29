import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser } from 'playwright-core'
import { fixture } from '../../benchmarks/performance/fixture'
import { startServer } from './fixture'
import { checkDevStarter } from './dev-starter'

async function waitForBuild(url: string, status: number, previousId?: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const response = await fetch(url)
    const html = await response.text()
    const buildId = html.match(/<script src="\/__snz\/hmr\.js" data-build="([^"]+)"/)?.[1]
    if (response.status === status && buildId && buildId !== previousId) return { html, buildId }
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for a new dev build with status ${status}`)
}

export async function checkDevReconnect(browser: Browser, root: string, repo: string) {
  await checkLiveText(browser, repo)
  await checkDevStarter(browser, repo)
  const file = join(root, 'src/pages/docs.html')
  const original = await readFile(file, 'utf8')
  const dev = await startServer(root, repo, 'dev')
  try {
    const url = dev.url + '/docs/'
    const initial = await waitForBuild(url, 200)
    await writeFile(file, "<Missing title='broken' />")
    const stale = await waitForBuild(url, 500, initial.buildId)
    await writeFile(file, original)
    const repaired = await waitForBuild(url, 200, stale.buildId)

    const page = await browser.newPage()
    try {
      // Deliver the old document after the repair, so its HMR client must catch up on connection.
      await page.route(url, (route) => route.fulfill({ status: 500, contentType: 'text/html', body: stale.html }), {
        times: 1,
      })
      const buildIds: (string | null)[] = []
      const reconnected = page.waitForRequest(
        (request) => {
          const endpoint = new URL(request.url())
          if (endpoint.pathname !== '/__snz/events') return false
          buildIds.push(endpoint.searchParams.get('build'))
          return buildIds.length === 2
        },
        { timeout: 5000 },
      )
      const [response] = await Promise.all([page.goto(url, { waitUntil: 'commit' }), reconnected])
      assert.deepEqual(buildIds, [stale.buildId, repaired.buildId])
      assert.equal(response?.status(), 500)
      await page.getByRole('heading', { name: 'Docs', exact: true }).waitFor({ timeout: 5000 })

      const title = 'Saved docs'
      const edited = `<head><SEO title="${title}" /></head>\n${original.replace('<h1>Docs</h1>', `<h1>${title}</h1>`)}`
      const start = performance.now()
      await writeFile(file, edited)
      await page.getByRole('heading', { name: title, exact: true }).waitFor({ state: 'visible', timeout: 5000 })
      const saveMs = performance.now() - start
      assert.equal(page.url(), url)
      assert.ok((await readFile(join(root, 'dist/docs/index.md'), 'utf8')).includes(title))
      assert.equal((await Bun.file(join(root, 'dist/routes/docs.json')).json()).title, title)
      return saveMs
    } finally {
      await page.close()
    }
  } finally {
    await dev.stop()
    await writeFile(file, original)
  }
}

async function checkLiveText(browser: Browser, repo: string) {
  const root = await mkdtemp(join(tmpdir(), 'sttc-live-'))
  try {
    const rooms = await fixture(root, false, 0)
    await rooms.save('Rooms')
    const file = join(root, 'src/pages/docs.html')
    const save = (text: string, extra = '', row = 'Reading here') =>
      writeFile(
        file,
        `${extra}<section id="intro" style="height:300vh"><h1>Docs</h1><p>${text}</p><input aria-label="Draft"><p id="row" style="margin-top:600px">${row}</p></section>`,
      )
    await save('Original')
    const dev = await startServer(root, repo, 'dev')
    const page = await browser.newPage()
    try {
      const url = dev.url + '/docs/'
      await page.goto(url)
      const origin = () => page.evaluate(() => performance.timeOrigin)
      const initial = await origin()
      const input = page.getByLabel('Draft')
      await input.fill('Keep this')
      await page.evaluate(() => {
        document.querySelector('input')?.setSelectionRange(2, 6, 'backward')
        scrollTo(0, 300)
      })
      const reconnect = page.waitForRequest((request) => request.url().includes('/__snz/events?build='))
      await save('First &amp; second')
      await page.getByText('First & second', { exact: true }).waitFor({ timeout: 5000 })
      assert.equal(await origin(), initial, 'a validated paragraph should patch')
      const served = await waitForBuild(url, 200)
      assert.equal(new URL((await reconnect).url()).searchParams.get('build'), served.buildId)
      assert.deepEqual(
        await page.evaluate(() => {
          const field = document.activeElement
          return (
            field instanceof HTMLInputElement && [
              field.value,
              field.selectionStart,
              field.selectionEnd,
              field.selectionDirection,
              scrollY,
            ]
          )
        }),
        ['Keep this', 2, 6, 'backward', 300],
      )
      const fresh = await browser.newPage()
      try {
        await fresh.goto(url)
        assert.equal(await page.content(), await fresh.content())
      } finally {
        await fresh.close()
      }
      await page.evaluate(() => {
        const text = document.querySelector('p')?.firstChild
        if (text) getSelection()?.setBaseAndExtent(text, 5, text, 1)
      })
      await save('Third version')
      await page.getByText('Third version').waitFor({ timeout: 5000 })
      assert.equal(await origin(), initial)
      assert.deepEqual(await page.evaluate(() => [getSelection()?.anchorOffset, getSelection()?.focusOffset]), [5, 1])
      // Keep the visible row anchored when earlier copy wraps onto more lines.
      const rowTop = () => page.locator('#row').evaluate((row) => row.getBoundingClientRect().top)
      await page.evaluate(() => {
        getSelection()?.removeAllRanges()
        scrollTo(0, 600)
      })
      const beforeWrap = await rowTop()
      await save('Longer paragraph ' + 'above the viewport '.repeat(24))
      await page.getByText('Longer paragraph', { exact: false }).waitFor({ timeout: 5000 })
      assert.equal(await origin(), initial)
      assert.equal(await rowTop(), beforeWrap, 'a patch must preserve the reading position')
      // The response to a patch request must carry the advertised generation.
      const prior = await waitForBuild(url, 200)
      await page.route(url, (route) => route.fulfill({ contentType: 'text/html', body: prior.html }), { times: 1 })
      await save('Stale response')
      await page.getByText('Stale response').waitFor({ timeout: 5000 })
      assert.notEqual(await origin(), initial)

      // Hold a valid response while a newer publication overtakes it.
      const held = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const previous = await origin()
      await page.route(
        url,
        async (route) => {
          const response = await route.fetch()
          held.resolve()
          await release.promise
          await route.fulfill({ response }).catch(() => {})
        },
        { times: 1 },
      )
      try {
        await save('Overtaken')
        const timer = setTimeout(() => held.reject(new Error('missing patch request')), 5000)
        await held.promise.finally(() => clearTimeout(timer))
        await page.getByText('Stale response').waitFor({ timeout: 5000 })
        await save('Latest')
        await page.getByText('Latest').waitFor({ timeout: 5000 })
        assert.notEqual(await origin(), previous)
      } finally {
        release.resolve()
      }
      const latest = await origin()
      await page.evaluate(() => document.querySelector('p')?.append(' drift'))
      await save('After drift')
      await page.getByText('After drift').waitFor({ timeout: 5000 })
      assert.notEqual(await origin(), latest)
      await save('/__snz/hmr')
      await page.getByRole('heading', { name: /HMR client leaked/ }).waitFor({ timeout: 5000 })
      assert.ok((await readFile(join(root, 'dist/docs/index.html'), 'utf8')).includes('After drift'))
      await save('Recovered')
      await page.getByText('Recovered').waitFor({ timeout: 5000 })
      const recovered = await origin()
      await save('Two changes', '', 'Updated row')
      await page.getByText('Two changes').waitFor({ timeout: 5000 })
      assert.notEqual(await origin(), recovered, 'two changed text nodes require a reload')
      assert.equal(await page.locator('#row').textContent(), 'Updated row')
      for (const extra of [
        '<span data-snz-component="One Two">Mount</span>',
        '<script>document.title = "Mounted"</script>',
      ]) {
        await save('Before', extra)
        await page.getByText('Before', { exact: true }).waitFor({ timeout: 5000 })
        const before = await origin()
        await save('Unsafe', extra)
        await page.getByText('Unsafe', { exact: true }).waitFor({ timeout: 5000 })
        assert.notEqual(await origin(), before, extra)
      }
      console.log('PASS validated /docs/ text preserves input, selection, scroll and fresh DOM parity')
    } finally {
      await page.close()
      await dev.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
