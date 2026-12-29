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
      async function connect<T>(action: () => Promise<T>) {
        const [stream] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().resourceType() === 'eventsource' &&
              response.url().startsWith(dev.url + '/__snz/events?build='),
            { timeout: 5000 },
          ),
          action(),
        ])
        const current = await waitForBuild(url, 200)
        assert.equal(new URL(stream.url()).searchParams.get('build'), current.buildId)
        return current
      }
      const saveAndConnect = (text: string, visible = text) =>
        connect(async () => {
          await save(text)
          await page.getByText(visible, { exact: true }).waitFor({ timeout: 5000 })
        })
      await connect(() => page.goto(url))
      const origin = () => page.evaluate(() => performance.timeOrigin)
      const initial = await origin()
      const input = page.getByLabel('Draft')
      await input.fill('Keep this')
      await page.evaluate(() => {
        document.querySelector('input')?.setSelectionRange(2, 6, 'backward')
        scrollTo(0, 300)
      })
      await saveAndConnect('First &amp; second', 'First & second')
      assert.equal(await origin(), initial, 'a validated paragraph should patch')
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
      await saveAndConnect('Third version')
      assert.equal(await origin(), initial)
      assert.deepEqual(await page.evaluate(() => [getSelection()?.anchorOffset, getSelection()?.focusOffset]), [5, 1])
      // Keep the visible row anchored when earlier copy wraps onto more lines.
      const rowTop = () => page.locator('#row').evaluate((row) => row.getBoundingClientRect().top)
      await page.evaluate(() => {
        getSelection()?.removeAllRanges()
        scrollTo(0, 600)
      })
      const beforeWrap = await rowTop()
      const prior = await saveAndConnect('Longer paragraph ' + 'above the viewport '.repeat(24))
      assert.equal(await origin(), initial)
      assert.equal(await rowTop(), beforeWrap, 'a patch must preserve the reading position')
      // The response to a patch request must carry the advertised generation.
      // Only wrap this document's next patch fetch. Chromium must handle the reload without routing.
      const interceptPatch = (stale: string | null) =>
        page.evaluate((html) => {
          const tab: Window = window
          const fetch = tab.fetch
          sessionStorage.removeItem('patch')
          tab.fetch = async (input, init) => {
            if (input !== location.href || init?.cache !== 'no-store') return fetch(input, init)
            tab.fetch = fetch
            const response =
              html === null
                ? await fetch(input, init)
                : new Response(html, { headers: { 'Content-Type': 'text/html' } })
            sessionStorage.setItem('patch', await response.clone().text())
            if (html === null) await new Promise((resolve) => addEventListener('pagehide', resolve, { once: true }))
            return response
          }
        }, stale)
      await interceptPatch(prior.html)
      const current = await saveAndConnect('Stale response')
      assert.notEqual(current.buildId, prior.buildId)
      assert.notEqual(await origin(), initial)
      assert.equal(await page.evaluate(() => sessionStorage.getItem('patch')), prior.html)

      // Hold a valid response while a newer publication overtakes it.
      const previous = await origin()
      await interceptPatch(null)
      await save('Overtaken')
      await page.waitForFunction(() => sessionStorage.getItem('patch'), undefined, { timeout: 5000 })
      assert.equal(await page.evaluate(() => sessionStorage.getItem('patch')), (await waitForBuild(url, 200)).html)
      await page.getByText('Stale response').waitFor({ timeout: 5000 })
      await save('Latest')
      await page.getByText('Latest').waitFor({ timeout: 5000 })
      assert.notEqual(await origin(), previous)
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
