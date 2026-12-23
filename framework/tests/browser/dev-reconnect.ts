import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser } from 'playwright-core'
import { startServer } from './fixture'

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
