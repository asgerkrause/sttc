import assert from 'node:assert/strict'
import { inPage } from './behavior'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './fixture'

const repo = join(import.meta.dir, '../../..')

export async function withRecipe(check: (site: string, build: () => void) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'sttc-recipe-'))
  const site = join(root, 'site')
  function run(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, ...args], { cwd: root })
    if (!result.success) throw new Error(result.stdout.toString() + result.stderr.toString())
  }
  try {
    run(join(repo, 'framework/cli/sttc.ts'), 'create', 'site')
    run('install', '--cwd', site)
    const pkg = join(site, 'node_modules/@byak/sttc')
    const guide = 'framework/docs/framework/marketing-recipe.md'
    const readme = await Bun.file(join(pkg, 'README.md')).text()
    if (!readme.includes(`](./${guide})`)) throw new Error('Missing recipe link')
    const markdown = await Bun.file(join(pkg, guide)).text()
    for (const [, path, source] of markdown.matchAll(/^`(src\/[\w/-]+\.(?:json|html))`\n\n```\w+\n([\s\S]*?)^```$/gm)) {
      await Bun.write(join(site, path), source)
    }
    const build = () => run('run', '--cwd', site, 'build')
    build()
    await check(site, build)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { chromium } = await import('playwright-core')
  await withRecipe(async (site) => {
    const preview = await startServer(site, repo, 'preview')
    try {
      const browser = await chromium.launch()
      try {
        await inPage(browser, preview.url, async (page) => {
          await page.goto(preview.url + '/night-train/')
          const email = page.getByRole('textbox', { name: 'Email address (required)' })
          const button = page.getByRole('button')
          const status = page.getByRole('status')
          const tracks = () => page.evaluate(() => window.browserProbe.tracks)
          for (const invalid of ['', 'reader']) {
            await email.fill(invalid)
            await button.click()
            assert.ok(await email.evaluate((input) => input.matches(':invalid:focus')))
            assert.equal(await status.textContent(), '')
          }
          await email.fill('reader@example.test')
          await email.press('Enter')
          await status.filter({ hasText: 'Could not sign up' }).waitFor()
          assert.equal(await email.inputValue(), 'reader@example.test')
          assert.deepEqual(await tracks(), [])
          assert.equal(await button.textContent(), 'Try again')
          const schemes: Array<'light' | 'dark'> = ['light', 'dark']
          for (const colorScheme of schemes) {
            await page.emulateMedia({ colorScheme })
            const visible = await button.evaluate((element) => {
              const style = getComputedStyle(element)
              return (
                element.matches(':focus-visible') &&
                style.outlineStyle !== 'none' &&
                style.outlineColor !== getComputedStyle(document.body).backgroundColor
              )
            })
            assert.ok(visible, colorScheme + ' retry focus ring')
          }
          await page.keyboard.press('Enter')
          await status.filter({ hasText: 'Demo signup confirmed' }).waitFor()
          assert.ok(await button.isDisabled())
          await email.press('Enter')
          assert.deepEqual(await tracks(), [{ event: 'signup_confirmed', data: {} }])
        })
        console.log('PASS signup validation, failure, retry, receipt and one conversion')
      } finally {
        await browser.close()
      }
    } finally {
      await preview.stop()
    }
  })
}
