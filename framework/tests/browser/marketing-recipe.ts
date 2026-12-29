import assert from 'node:assert/strict'
import { inPage } from './behavior'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { serveRecipe } from '../../docs/examples/forms/server'

const repo = join(import.meta.dir, '../../..')

export async function withRecipe(check: (site: string, build: () => void) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'sttc-recipe-'))
  const site = join(root, 'site')
  function run(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, ...args], { cwd: root })
    if (!result.success) throw new Error(result.stdout.toString() + result.stderr.toString())
  }
  try {
    const archive = join(root, 'sttc.tgz')
    run('pm', 'pack', '--cwd', repo, '--filename', archive, '--quiet')
    await Bun.write(join(root, 'package.json'), '{}')
    run('add', archive)
    run(join(root, 'node_modules/@byak/sttc/framework/cli/sttc.ts'), 'create', 'site')
    run('add', '--cwd', site, archive)
    const pkg = join(site, 'node_modules/@byak/sttc')
    const guide = 'framework/docs/framework/marketing-recipe.md'
    const readme = await Bun.file(join(pkg, 'README.md')).text()
    if (!readme.includes(`](./${guide})`)) throw new Error('Missing recipe link')
    const markdown = await Bun.file(join(pkg, guide)).text()
    for (const [, path, source] of markdown.matchAll(/^`(src\/[\w/-]+\.(?:json|html))`\n\n```\w+\n([\s\S]*?)^```$/gm)) {
      await Bun.write(join(site, path), source)
    }
    await Bun.write(
      join(site, 'src/components/Signup.html'),
      Bun.file(join(pkg, 'framework/docs/examples/forms/Signup.html')),
    )
    const build = () => run('run', '--cwd', site, 'build')
    build()
    await check(site, build)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function checkForm(page: Page, url: URL, kind: string) {
  const booking = kind === 'booking'
  const endpoint = new URL(booking ? 'booking-request' : 'signup', url).href
  const key = (name: string) => page.keyboard.press(name)
  const resubmit = () => page.evaluate(() => document.forms[0].requestSubmit())
  const tracks = () => page.evaluate(() => window.browserProbe.tracks)
  const email = page.getByRole('textbox', { name: 'Email address (required)' })
  const session = page.getByRole('combobox', { name: 'Session (required)' })
  const button = page.getByRole('button')
  const status = page.getByRole('status')
  const posts: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST') posts.push(request.url())
  })
  await page.goto(new URL(booking ? 'booking/' : 'night-train/', url).href)
  assert.equal(await status.getAttribute('aria-live'), 'polite')
  for (let i = 0; i < 6 && !(await email.evaluate((input) => input.matches(':focus'))); i++) await key('Tab')
  for (const invalid of ['', 'reader']) {
    await page.keyboard.type(invalid)
    await key('Enter')
    assert.ok(await email.evaluate((input) => input.matches(':invalid:focus')))
    assert.equal(await status.textContent(), '')
  }
  await key('ControlOrMeta+a')
  await page.keyboard.type('other@example.test')
  if (booking) {
    await key('Enter')
    assert.ok(await session.evaluate((input) => input.matches(':invalid:focus')))
    await key('ArrowDown')
    assert.equal(await session.inputValue(), 'morning')
  }
  assert.deepEqual(posts, [])
  await key('Tab')
  assert.ok(await button.evaluate((el) => el.matches(':focus-visible')))
  const rejected = page.waitForResponse(endpoint)
  await key('Enter')
  assert.equal((await rejected).status(), 422)
  await status.filter({ hasText: 'Check your details' }).waitFor()
  assert.equal(await email.inputValue(), 'other@example.test')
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
  if (booking) await key('Shift+Tab')
  await key('Shift+Tab')
  await key('ControlOrMeta+a')
  await page.keyboard.type('reader@example.test')
  for (const code of [0, 202, 201]) {
    await page.route(
      endpoint,
      (route) =>
        code === 0
          ? route.abort('failed')
          : route.fulfill({
              status: code,
              json: { confirmed: code === 202 ? kind : 'wrong' },
            }),
      { times: 1 },
    )
    const failed = page.waitForRequest(endpoint)
    await key('Enter')
    await failed
    await status.filter({ hasText: 'Could not confirm' }).waitFor()
    assert.ok(await button.evaluate((el) => el.matches(':focus-visible')))
    assert.equal(await email.inputValue(), 'reader@example.test')
    if (booking) assert.equal(await session.inputValue(), 'morning')
    assert.deepEqual(await tracks(), [])
  }
  const release = Promise.withResolvers<void>()
  await page.route(
    endpoint,
    async (route) => {
      await release.promise
      await route.continue()
    },
    { times: 1 },
  )
  const receipt = page.waitForResponse(endpoint)
  try {
    await key('Enter')
    await status.filter({ hasText: 'Sending…' }).waitFor()
    assert.ok(await button.isDisabled())
    await key('Enter')
    await resubmit()
    assert.deepEqual(await tracks(), [])
  } finally {
    release.resolve()
  }
  const response = await receipt
  assert.equal(response.status(), 201)
  assert.deepEqual(
    response.request().postDataJSON(),
    booking ? { email: 'reader@example.test', session: 'morning' } : { email: 'reader@example.test' },
  )
  await status.filter({ hasText: kind + ' confirmed.' }).waitFor()
  assert.ok(await status.evaluate((el) => el.matches(':focus')))
  assert.ok(await button.isDisabled())
  assert.equal(await button.textContent(), kind === 'booking' ? 'Booked' : 'Subscribed')
  await key('Enter')
  await resubmit()
  assert.deepEqual(posts, Array(5).fill(endpoint))
  assert.deepEqual(await tracks(), [{ event: kind + '_confirmed', data: {} }])
}

export async function checkRecipe(browser: Browser) {
  await withRecipe(async (site) => {
    const server = serveRecipe(site)
    try {
      for (const kind of ['signup', 'booking']) {
        const booking = kind === 'booking'
        await inPage(
          browser,
          server.url.href,
          (page) => checkForm(page, server.url, kind),
          { viewport: { width: booking ? 320 : 1440, height: 900 } },
          /Failed to load resource: (net::ERR_FAILED|the server responded with a status of 422)/,
        )
        console.log(
          'PASS ' + kind + ' keyboard validation, rejection, network failure, retry, receipt and one conversion',
        )
      }
    } finally {
      await server.stop(true)
    }
  })
}

if (import.meta.main) {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch()
  try {
    await checkRecipe(browser)
  } finally {
    await browser.close()
  }
}
