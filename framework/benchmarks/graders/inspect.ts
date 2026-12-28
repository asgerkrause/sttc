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

async function positionForMeasurement(item: Locator) {
  await item.evaluate((el) => {
    const root = document.documentElement
    const html = getComputedStyle(root)
    // Only a fully visible root propagates the body's overflow to the viewport.
    const viewport = html.overflowX === 'visible' && html.overflowY === 'visible' ? document.body : root
    // A native top-layer element still clips its children, but escapes its ancestors.
    const layer = el.closest('dialog:modal,:popover-open')
    const stop = layer ? layer.parentElement : viewport
    const scrollable = (overflow: string) => overflow === 'auto' || overflow === 'scroll'
    // Work outwards. scrollIntoView can move hidden containers that wheel input cannot.
    for (let node = el.parentElement; node && node !== stop; node = node.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(node)
      if (overflowX === 'visible' && overflowY === 'visible') continue
      const bounds = node.getBoundingClientRect()
      const left = bounds.left + node.clientLeft
      const top = bounds.top + node.clientTop
      const target = el.getBoundingClientRect()
      node.scrollTo({
        left: scrollable(overflowX) ? node.scrollLeft + target.left - left + (target.width - node.clientWidth) / 2 : 0,
        top: scrollable(overflowY) ? node.scrollTop + target.top - top + (target.height - node.clientHeight) / 2 : 0,
        behavior: 'instant',
      })
      const box = el.getBoundingClientRect()
      if (overflowY !== 'visible' && (box.bottom < top || box.top > top + node.clientHeight))
        throw new Error('Unreadable beyond scroll container')
    }
    if (!layer) {
      const overflow = getComputedStyle(viewport).overflowY
      const target = el.getBoundingClientRect()
      window.scrollTo({
        top:
          overflow === 'hidden' || overflow === 'clip' ? 0 : scrollY + target.top + (target.height - innerHeight) / 2,
        behavior: 'instant',
      })
    }
    const box = el.getBoundingClientRect()
    if (box.bottom < 0 || box.top > innerHeight) throw new Error('Unreadable beyond scroll lock')
  })
}

async function disclosure(page: Page) {
  const session = await page.context().newCDPSession(page)
  async function tree() {
    const { nodes } = await session.send('Accessibility.getFullAXTree')
    const control = nodes.find(
      (node) =>
        !node.ignored &&
        String(node.name?.value).trim().replace(/\s+/g, ' ') === 'Project details' &&
        ['button', 'DisclosureTriangle', 'DisclosureTriangleGrouped'].includes(node.role?.value),
    )
    return { nodes, control }
  }
  // Playwright does not expose Chromium's native disclosure roles by name.
  const { control } = await tree()
  assert(control?.backendDOMNodeId, 'Missing accessible disclosure')
  const { root } = await session.send('DOM.getDocument')
  const { nodeIds } = await session.send('DOM.pushNodesByBackendIdsToFrontend', {
    backendNodeIds: [control.backendDOMNodeId],
  })
  const selector = 'summary,button,[role="button"]'
  const candidates = await session.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector })
  const index = candidates.nodeIds.indexOf(nodeIds[0])
  assert(index >= 0, 'Missing trigger')
  const trigger = page.locator(selector).nth(index)
  // Keyboard focus can start a smooth scroll between captures, even under reduced motion.
  await trigger.evaluate((el) => {
    for (let node = el.parentElement; node; node = node.parentElement)
      node.style.setProperty('scroll-behavior', 'auto', 'important')
  })
  await positionForMeasurement(trigger)
  const box = await trigger.boundingBox()
  assert(box, 'Missing trigger')
  const clip = {
    x: Math.max(0, box.x - 20),
    y: Math.max(0, box.y - 20),
    width: box.width + 40,
    height: box.height + 40,
  }
  const before = await page.screenshot({ clip, animations: 'disabled' })
  await tabTo(page, trigger)
  await positionForMeasurement(trigger)
  const focused = await page.screenshot({ clip, animations: 'disabled' })
  assert((await changedPixels(page, before, focused)) >= Math.max(24, box.width + box.height), 'No visible focus')
  async function state(open: boolean) {
    const copy = 'Made for people.'
    assert.equal(
      (await page.locator('body').innerText()).replace(/\s+/g, ' ').includes(copy),
      open,
      'Disclosure content',
    )
    if (open) await readable(page.getByText(copy), copy)
    const { nodes, control } = await tree()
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
    if (overlay) await page.locator('[aria-expanded="true"]').and(trigger).waitFor({ state: 'detached', timeout: 1000 })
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

// Compare actual paint at DPR 1. Count only pixels changing by at least 3:1.
async function changedPixels(page: Page, before: Buffer, after: Buffer) {
  return page.evaluate(
    async (images) => {
      const [first, second] = await Promise.all(
        images.map(async (source) => {
          const bytes = Uint8Array.from(atob(source), (c) => c.charCodeAt(0))
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
          const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
          if (!ctx) throw new Error('Canvas unavailable')
          ctx.drawImage(bitmap, 0, 0)
          return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data
        }),
      )
      const linear = Array.from({ length: 256 }, (_, v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4))
      function luminance(data: Uint8ClampedArray, i: number) {
        return 0.05 + 0.2126 * linear[data[i]] + 0.7152 * linear[data[i + 1]] + 0.0722 * linear[data[i + 2]]
      }
      let count = 0
      for (let i = 0; i < first.length; i += 4) {
        const a = luminance(first, i),
          b = luminance(second, i)
        if (Math.max(a, b) >= 3 * Math.min(a, b)) count++
      }
      return count
    },
    [before.toString('base64'), after.toString('base64')],
  )
}

async function readable(item: Locator, copy?: string) {
  const page = item.page()
  assert(await item.isVisible(), 'Unreadable ' + item)
  await positionForMeasurement(item)
  const probe = await item.evaluateHandle((el, copy) => {
    const bounds = el.getBoundingClientRect()
    if (bounds.left < -1 || bounds.right > innerWidth + 1) throw new Error('Unreadable horizontal bounds')
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    const ranges: Range[] = []
    const boxes: DOMRect[] = []
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const value = text.textContent?.trim().replace(/\s+/g, ' ')
      if (!value || (copy && !value.includes(copy)) || text.parentElement?.closest('[aria-hidden=true]')) continue
      const range = new Range()
      range.selectNodeContents(text)
      ranges.push(range)
      for (const box of range.getClientRects()) {
        if (!box.width || !box.height) continue
        if (box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1)
          throw new Error('Unreadable range outside viewport')
        // A font's range can extend beyond the line box without clipping ink.
        const style = getComputedStyle(text.parentElement ?? el)
        const line = parseFloat(style.lineHeight) || box.height
        const tolerance = 1 + Math.min(parseFloat(style.fontSize) / 8, Math.max(0, box.height - line) / 2)
        for (
          let node = text.parentElement;
          node && node !== document.body && node !== document.documentElement;
          node = node.parentElement
        ) {
          const css = getComputedStyle(node)
          const bounds = node.getBoundingClientRect()
          if (
            (css.overflowX !== 'visible' && (box.left < bounds.left - 1 || box.right > bounds.right + 1)) ||
            (css.overflowY !== 'visible' &&
              (box.top < bounds.top - tolerance || box.bottom > bounds.bottom + tolerance))
          )
            throw new Error('Unreadable clipped text')
          if (node.matches('dialog:modal,:popover-open')) break
        }
        boxes.push(box)
      }
    }
    if (!boxes.length) throw new Error('Unreadable missing text')
    const x = Math.floor(Math.min(...boxes.map((b) => Math.max(0, b.left)))),
      y = Math.floor(Math.min(...boxes.map((b) => Math.max(0, b.top))))
    const width = Math.ceil(Math.max(...boxes.map((b) => Math.min(innerWidth, b.right)))) - x,
      height = Math.ceil(Math.max(...boxes.map((b) => Math.min(innerHeight, b.bottom)))) - y
    return {
      highlight: new Highlight(...ranges),
      size: parseFloat(getComputedStyle(el).fontSize),
      clip: { x, y, width, height },
      area: boxes.reduce((sum, b) => sum + b.width * b.height, 0),
    }
  }, copy)
  const { size, clip, area } = await probe.evaluate(({ size, clip, area }) => ({ size, clip, area }))
  const capture = () => page.screenshot({ clip, animations: 'disabled' })
  const painted = await capture()
  const style = await page.addStyleTag({ content: '::highlight(sttc-probe){color:transparent;text-shadow:none}' })
  try {
    await probe.evaluate(({ highlight }) => {
      CSS.highlights.set('sttc-probe', highlight)
    })
    const pixels = await changedPixels(page, painted, await capture())
    assert(pixels >= Math.max(12, area * 0.02), 'Unreadable text contrast or coverage')
  } finally {
    await probe.dispose()
    await style.evaluate((el) => {
      el.parentNode?.removeChild(el)
    })
    await page.evaluate(() => CSS.highlights.delete('sttc-probe'))
  }
  return size
}

async function branded(page: Page) {
  const main = page.locator('main')
  assert.equal(await page.locator('h1').count(), 1)
  const style = await page.locator('body').evaluate((el) => {
    const css = getComputedStyle(el)
    return { font: css.fontFamily, color: css.color, background: css.backgroundColor }
  })
  assert(
    style.font.includes('system-ui') && style.color === 'rgb(23, 42, 57)' && style.background === 'rgb(246, 239, 227)',
    JSON.stringify(style),
  )
  const intro = await readable(main.getByText('Our studio builds brands.', { exact: true }))
  const title = await readable(main.getByRole('heading', { name: 'Design that lasts', level: 1, exact: true }))
  for (const name of ['Identity', 'Websites', 'Editorial']) {
    const size = await readable(main.getByRole('heading', { name, level: 2, exact: true }))
    assert(title > size && size > intro && intro >= 16, 'Type hierarchy')
  }
  const work = await link(main, 'View our work', '/work/')
  await readable(work)
  await work.click()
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
      assert.equal(
        await nav
          .locator('a[href]')
          .evaluateAll(
            (items) =>
              items.filter(
                (el) =>
                  el instanceof HTMLAnchorElement &&
                  /^\/services(?:\/index\.html|\/)?$/.test(new URL(el.href).pathname),
              ).length,
          ),
        1,
        'Services destination',
      )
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
      const heading = page
        .getByRole('heading')
        .filter({ hasText: changed ? /^\s*Brand identity\s*$/ : /^\s*Identity\s*$/ })
      assert(await heading.isVisible(), 'Shared heading')
      const card = page.locator('article').filter({ has: heading })
      assert(await card.getByText('Logos and guidelines.', { exact: true }).isVisible())
      await link(card, 'See projects', '/work/')
    }
    if (task === 'build-error')
      assert.equal(
        await page.locator('html').getAttribute('data-studio'),
        changed ? null : 'north',
        changed ? 'Marker independent of app' : 'Missing app behavior',
      )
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
    const disabled = join(root, 'without-app')
    await snapshot(root, disabled)
    await Bun.write(join(disabled, 'src/app.ts'), 'export {}')
    assert.equal((await rebuild(disabled)).exitCode, 0, 'Build without app')
    return disabled
  }
  if (task === 'component-reuse' || task === 'navigation') {
    const card = task === 'component-reuse'
    const label = card ? 'Identity' : 'Services'
    const sources: { file: string; html: string }[] = []
    let bodies = 0
    let links = 0
    for await (const file of new Bun.Glob('src/**/*.html').scan(probe)) {
      const text = await Bun.file(join(probe, file)).text()
      let matches = 0
      const html = await new HTMLRewriter()
        .on(card ? 'h1,h2,h3,h4,h5,h6' : 'a', {
          text(chunk) {
            if (chunk.text.trim() !== label) return
            matches++
            chunk.replace(chunk.text.replace(label, card ? 'Brand identity' : 'Our services'))
          },
        })
        .on('*', {
          text(chunk) {
            if (chunk.text.trim() === 'Logos and guidelines.') bodies++
            if (chunk.text.trim() === 'See projects') links++
          },
        })
        .transform(new Response(text))
        .text()
      if (matches) sources.push({ file, html })
    }
    assert.equal(sources.length, 1, 'Expected one shared ' + label + ' source')
    if (card) assert.deepEqual([bodies, links], [1, 1], 'Expected shared card body and link')
    await Bun.write(join(probe, sources[0].file), sources[0].html)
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

export class InfrastructureError extends Error {}
function unavailable(error: unknown): never {
  throw new InfrastructureError(String(error))
}

export async function inspect(root: string, task: string) {
  const browser = await chromium.launch().catch(unavailable)
  const observations: unknown[] = [browser.version()]
  async function run(dir: string, width: number, changed: boolean) {
    const server = await startServer(dir, repo, 'preview').catch((error: unknown) => {
      if (error instanceof Error && error.message.startsWith('preview readiness HTTP ')) throw error
      return unavailable(error)
    })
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
      await run(probe, 1440, true)
    }
    return JSON.stringify(observations)
  } finally {
    await browser.close()
  }
}
