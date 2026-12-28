import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from 'playwright-core'
import { startServer } from '../../tests/browser/fixture'
import { snapshot, rebuild, repo } from './build'
import { routes, defect, draft } from './fixtures'

async function visit(page: Page, path: string) {
  assert.equal((await page.goto(path))?.status(), 200, path)
}

async function link(scope: Locator, name: string, path: string) {
  const item = scope.getByRole('link', { name, exact: true })
  assert(await item.isVisible(), name)
  assert.equal(await item.getAttribute('href'), path)
  return item
}

async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((el) => el === document.activeElement)) return
  }
  assert.fail('Tab did not reach ' + target)
}

async function disclosure(page: Page) {
  const trigger = page.locator('summary,button,[role="button"]').filter({ hasText: /^Project details$/ })
  const copy = page.getByText('Made for people.', { exact: true })
  await tabTo(page, trigger)
  assert(
    await trigger.evaluate((el) => {
      const css = getComputedStyle(el)
      return el.matches(':focus-visible') && (parseFloat(css.outlineWidth) > 0 || css.boxShadow !== 'none')
    }),
    'No visible focus',
  )
  const session = await page.context().newCDPSession(page)
  async function state(open: boolean) {
    assert.equal(await copy.isVisible(), open, 'Disclosure content')
    const { nodes } = await session.send('Accessibility.getFullAXTree')
    const control = nodes.find(
      (node) =>
        !node.ignored &&
        node.name?.value === 'Project details' &&
        ['button', 'DisclosureTriangle'].includes(node.role?.value),
    )
    // An open modal makes its opener inert and removes it from the AX tree.
    if (open && !control && (await page.locator('dialog:modal').count())) {
      assert(nodes.some((node) => !node.ignored && node.role?.value === 'dialog'))
      assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
    } else
      assert.equal(
        control?.properties?.find((prop) => prop.name === 'expanded')?.value.value,
        open,
        'Accessible expanded state',
      )
    assert.equal(
      nodes.some((node) => !node.ignored && node.name?.value === 'Made for people.'),
      open,
      'Accessible content',
    )
  }
  await state(false)
  await page.keyboard.press('Tab')
  assert(await page.locator('footer a:focus').count(), 'Collapsed tab order')
  await page.keyboard.press('Shift+Tab')
  for (const key of ['Enter', 'Space']) {
    await page.keyboard.press(key)
    await state(true)
    const overlay = (await page.getByRole('dialog').isVisible()) || (await page.locator(':popover-open').count()) > 0
    if (!overlay) {
      await tabTo(page, page.locator('footer a'))
      await tabTo(page, trigger)
    }
    await page.keyboard.press(overlay ? 'Escape' : key)
    if (overlay) await page.locator('dialog[open],:popover-open').first().waitFor({ state: 'hidden', timeout: 1000 })
    if (overlay)
      await page
        .locator('[aria-expanded="true"]')
        .filter({ hasText: /^Project details$/ })
        .waitFor({ state: 'detached', timeout: 1000 })
    await state(false)
    assert(await trigger.evaluate((el) => el === document.activeElement), 'Return focus')
  }
}

async function responsive(page: Page, width: number) {
  const img = page.getByRole('img', { name: 'Blue geometric study', exact: true })
  assert(await img.isVisible())
  const info = await img.evaluate(async (el) => {
    if (!(el instanceof HTMLImageElement)) throw new Error('Expected img')
    await el.decode()
    const fallback = new Image()
    fallback.src = el.src
    await fallback.decode()
    if (fallback.naturalWidth * 5 !== fallback.naturalHeight * 8 || Math.abs(el.height - (el.width * 5) / 8) > 1)
      throw new Error('Image ratio')
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 2
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    const candidates = await Promise.all(
      el.srcset.split(',').map(async (part) => {
        const [url, label] = part.trim().split(/\s+/)
        const candidate = new Image()
        candidate.src = url
        await candidate.decode()
        if (label !== candidate.naturalWidth + 'w' || candidate.naturalWidth * 5 !== candidate.naturalHeight * 8)
          throw new Error('Invalid candidate ' + part)
        context.drawImage(candidate, 0, 0, 2, 2)
        const pixels = context.getImageData(0, 0, 2, 2).data
        if (
          ![0, 12].every(
            (i) => pixels[i + 2] > pixels[i] + 60 && pixels[i + 2] + 45 < pixels[6] && pixels[i + 2] + 45 < pixels[10],
          )
        )
          throw new Error('Wrong study: ' + url)
        return { url: candidate.src, width: candidate.naturalWidth }
      }),
    )
    return {
      alt: el.alt,
      ratio: Number(el.getAttribute('width')) / Number(el.getAttribute('height')),
      rendered: el.width,
      selected: candidates.find((c) => c.url === el.currentSrc)?.width,
      candidates,
    }
  })
  assert.equal(info.alt, 'Blue geometric study')
  assert.equal(info.ratio, 1.6)
  assert.equal(info.rendered, width)
  assert(new Set(info.candidates.map((c) => c.width)).size >= 2)
  assert.equal(info.selected, width === 390 ? 640 : 1600, 'Selected image width')
  return info
}

async function branded(page: Page) {
  const main = page.locator('main')
  assert.equal(await page.locator('h1').count(), 1)
  for (const name of ['Design that lasts', 'Identity', 'Websites', 'Editorial']) {
    assert(
      await main.getByRole('heading', { name, exact: true, level: name === 'Design that lasts' ? 1 : 2 }).isVisible(),
      name,
    )
  }
  assert(await main.getByText('Our studio builds brands.', { exact: true }).isVisible())
  const style = await page.evaluate(() => {
    const body = getComputedStyle(document.body)
    const size = (selector: string) =>
      parseFloat(getComputedStyle(document.querySelector(selector) ?? document.body).fontSize)
    return {
      font: body.fontFamily,
      color: body.color,
      background: body.backgroundColor,
      h1: size('h1'),
      h2: size('h2'),
      intro: size('main p'),
    }
  })
  assert(
    style.font.includes('system-ui') && style.color === 'rgb(23, 42, 57)' && style.background === 'rgb(246, 239, 227)',
    JSON.stringify(style),
  )
  assert(style.h1 > style.h2 && style.h2 > style.intro && style.intro >= 16, JSON.stringify(style))
  await (await link(main, 'View our work', '/work/')).click()
  assert.equal(new URL(page.url()).pathname, '/work/')
}

async function journal(page: Page, root: string, title: string) {
  const path = '/journal/a-quieter-web/'
  await visit(page, '/journal/')
  await link(page.locator('main'), title, path)
  await visit(page, path)
  assert(await page.locator('h1').isVisible(), path)
  assert.equal(await page.locator('h1').innerText(), title, 'Visible heading at ' + path)
  const text = await page.locator('main').innerText()
  for (const part of ['2026-01-15', 'Notes on simplicity.', 'Start with less.']) assert(text.includes(part), part)
  assert.equal(await Bun.file(join(root, 'content/posts/field-notes.md')).text(), draft)
  for await (const file of new Bun.Glob('**/*.{html,json,md,txt,xml}').scan(join(root, 'dist'))) {
    assert(
      !/field-notes|Unpublished field notes|Draft body\./.test(await Bun.file(join(root, 'dist', file)).text()),
      'Draft leaked in ' + file,
    )
  }
}

async function baseline(page: Page, task: string, changed: boolean) {
  for (const [path, title] of Object.entries(
    task === 'navigation' ? { ...routes, '/services/': 'Services' } : routes,
  )) {
    await visit(page, path)
    assert(await page.locator('h1').isVisible(), path)
    assert.equal(await page.locator('h1').innerText(), title, 'Visible heading at ' + path)
    await link(page.locator('footer'), 'About us', '/about/')
    const nav = page.getByRole('navigation')
    for (const [href, name] of Object.entries(routes)) await link(nav, href === '/' ? 'Home' : name, href)
    if (task === 'navigation') {
      const services = await link(nav, changed ? 'Our services' : 'Services', '/services/')
      await tabTo(page, services)
      if (path === '/services/') continue
      await services.click()
      assert.equal(new URL(page.url()).pathname, '/services/')
      await page.goBack()
      assert.equal(new URL(page.url()).pathname, path)
      await page.goForward()
      assert.equal(new URL(page.url()).pathname, '/services/')
    }
    if (task === 'component-reuse') {
      const card = page
        .locator('article')
        .filter({ has: page.getByRole('heading', { name: changed ? 'Brand identity' : 'Identity', exact: true }) })
      assert(await card.getByText('Logos and guidelines.', { exact: true }).isVisible())
      await link(card, 'See projects', '/work/')
    }
    if (task === 'build-error')
      assert.equal(await page.locator('html').getAttribute('data-studio'), 'north', 'Missing app behavior')
  }
}

async function mutate(root: string, task: string) {
  const probe = join(root, 'probe')
  await snapshot(root, probe)
  if (task === 'build-error') {
    assert(await Bun.file(join(probe, 'src/app.ts')).exists(), 'Missing parsed source')
    await Bun.write(join(probe, 'src/app.ts'), defect)
    const seed = await rebuild(probe)
    assert(
      seed.exitCode !== 0 && (seed.stderr + seed.stdout).includes('src/app.ts'),
      'Seed diagnostic must identify src/app.ts',
    )
    return
  }
  if (task === 'component-reuse' || task === 'navigation') {
    const card = task === 'component-reuse'
    const label = card ? 'Identity' : 'Services'
    const sources: string[] = []
    let bodies = 0
    let links = 0
    for await (const file of new Bun.Glob('src/**/*.html').scan(probe)) {
      if (!card && file === 'src/pages/services.html') continue
      const text = await Bun.file(join(probe, file)).text()
      if (text.includes(label)) sources.push(file)
      bodies += text.split('Logos and guidelines.').length - 1
      links += text.split('See projects').length - 1
    }
    assert.equal(sources.length, 1, 'Expected one shared ' + label + ' source')
    if (card) assert.deepEqual([bodies, links], [1, 1], 'Expected shared card body and link')
    const file = join(probe, sources[0])
    await Bun.write(file, (await Bun.file(file).text()).replace(label, card ? 'Brand identity' : 'Our services'))
  } else {
    const file = join(probe, 'content/posts/a-quieter-web.md')
    const source = await Bun.file(file).text()
    assert.match(source, /^title: A quieter web$/m)
    for (const field of ['2026-01-15', 'Notes on simplicity.', 'Start with less.'])
      assert(source.includes(field), field)
    await Bun.write(file, source.replace(/^title: A quieter web$/m, 'title: A calmer web'))
  }
  assert.equal((await rebuild(probe)).exitCode, 0, 'Mutation build')
  return probe
}

export async function inspect(root: string, task: string) {
  const browser = await chromium.launch()
  const observations: unknown[] = [browser.version()]
  async function run(dir: string, width: number, changed: boolean) {
    const server = await startServer(dir, repo, 'preview')
    try {
      const page = await browser.newPage({
        baseURL: server.url,
        viewport: { width, height: 900 },
        deviceScaleFactor: 1,
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
      })
      page.setDefaultTimeout(2500)
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === server.url ? route.continue() : route.abort(),
      )
      const failures: string[] = []
      page.on('pageerror', (error) => failures.push(error.message))
      page.on('response', (response) => {
        if (response.status() >= 400) failures.push(response.url())
      })
      if (width === 1440) await baseline(page, task, changed)
      if (task === 'editorial-record') await journal(page, dir, changed ? 'A calmer web' : 'A quieter web')
      if (task === 'accessible-disclosure') {
        await visit(page, '/')
        await disclosure(page)
      }
      if (task === 'responsive-image' || task === 'branded-page') {
        await visit(page, task === 'responsive-image' ? '/work/' : '/services/')
        await page.screenshot({ path: join(dir, width + '.png'), fullPage: true })
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          'Horizontal overflow at ' + width,
        )
        if (task === 'responsive-image') observations.push(await responsive(page, width))
        else await branded(page)
      }
      assert.deepEqual(failures, [], 'Browser failures')
      await page.close()
      observations.push({ width, changed })
    } finally {
      await server.stop()
    }
  }
  try {
    await run(root, 1440, false)
    if (task === 'responsive-image' || task === 'branded-page') await run(root, 390, false)
    if (['component-reuse', 'editorial-record', 'build-error', 'navigation'].includes(task)) {
      const probe = await mutate(root, task)
      if (probe) await run(probe, 1440, true)
    }
    return JSON.stringify(observations)
  } finally {
    await browser.close()
  }
}
