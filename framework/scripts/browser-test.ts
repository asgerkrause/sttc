import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { checkPicture } from '../tests/browser/picture'
import { checkRecipe } from '../tests/browser/marketing-recipe'
import { checkDevReconnect } from '../tests/browser/dev-reconnect'
import { checkImportOrder, checkLazy } from '../tests/browser/lazy'
import { checkSeeds } from '../tests/browser/seeds'
import { cases } from '../tests/browser/behavior'
import { createFixture, startServer } from '../tests/browser/fixture'

assert.ok(process.versions.bun, 'Browser gate must execute in Bun')
console.log(`Browser gate: Bun ${Bun.version}, executable ${process.execPath}`)
const fixture = await createFixture()
try {
  const preview = await startServer(fixture.root, fixture.repo, 'preview')
  try {
    const browser = await chromium.launch()
    console.log(`Chromium ${browser.version()}; one sequential worker, no retries`)
    try {
      const failures: string[] = []
      for (const [name, run] of cases(browser, preview.url)) {
        try {
          await run()
          console.log(`PASS ${name}`)
        } catch (error) {
          failures.push(name)
          console.error(`FAIL ${name}`, error)
        }
      }
      await checkImportOrder(browser)
      console.log('PASS lazy activation preserves shared setup order and cyclic imports')
      await checkLazy(browser)
      console.log('PASS lazy module loads once on first activation and stays out of the cold page')
      if (process.argv.includes('--seeds')) {
        await checkSeeds(browser, preview.url, fixture.root)
        await checkRecipe(browser)
        await checkPicture(browser)
      }
      const saveMs = await checkDevReconnect(browser, fixture.root, fixture.repo)
      console.log('PASS stale dev error page reloads after repair')
      console.log(`PASS /docs/ updated after one save in ${Math.round(saveMs)}ms with matching Markdown and JSON`)
      assert.deepEqual(failures, [], 'browser gate failures')
    } finally {
      await browser.close()
    }
  } finally {
    await preview.stop()
  }
} finally {
  await fixture.remove()
}
