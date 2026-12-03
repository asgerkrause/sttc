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
    await writeFile(file, "<Missing title='broken' />")
    const stale = await waitForBuild(url, 500)
    await writeFile(file, original)
    await waitForBuild(url, 200, stale.buildId)

    const page = await browser.newPage()
    try {
      // Deliver the old document after the repair, so its HMR client must catch up on connection.
      await page.route(url, (route) => route.fulfill({ status: 500, contentType: 'text/html', body: stale.html }), {
        times: 1,
      })
      const response = await page.goto(url, { waitUntil: 'commit' })
      assert.equal(response?.status(), 500)
      await page.getByRole('heading', { name: 'Docs', exact: true }).waitFor({ timeout: 5000 })
    } finally {
      await page.close()
    }
  } finally {
    await dev.stop()
    await writeFile(file, original)
  }
}
