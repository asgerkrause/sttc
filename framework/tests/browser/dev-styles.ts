import assert from 'node:assert/strict'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Route } from 'playwright-core'
import { startServer } from './fixture'

function reloadReason(events: string[], from: string | null, current: string | null) {
  if (!events.length) return 'no reload event observed for this save'
  if (events.length > 1) return 'multiple reload events for this save'
  if (events[0] === '{}') return 'server requested a full reload'
  try {
    const event: unknown = JSON.parse(events[0])
    if (!event || typeof event !== 'object') return 'invalid reload event'
    if ('from' in event && event.from === from && 'build' in event && event.build === current) {
      if ('styles' in event) return 'client reloaded after a CSS patch event'
      if ('slug' in event) return 'client reloaded after a text patch event'
    }
  } catch {
    return 'malformed reload event'
  }
  return 'reload event did not match this save'
}

export async function checkDevStyles(browser: Browser, repo: string) {
  const dir = await mkdtemp(join(tmpdir(), 'sttc-styles-'))
  const root = join(dir, 'site')
  try {
    await Bun.$`${process.execPath} ${join(repo, 'framework/cli/sttc.ts')} create ${root}`.quiet()
    const src = join(root, 'src')
    const file = join(src, 'pages/guide/start.html')
    const markup =
      '<section id="intro" style="height:300vh;padding-top:260px"><h1>Guide</h1><p>First</p><input aria-label="Draft"></section>'
    await mkdir(join(src, 'pages/guide'))
    await writeFile(file, markup)
    await mkdir(join(src, 'files'), { recursive: true })
    const raw = join(src, 'files/.probe.txt')
    await writeFile(raw, 'one')
    const css = join(src, 'styles.css')
    const nested = join(src, 'styles/global.css')
    const original = await readFile(css, 'utf8')
    const header = join(src, 'components/Header.html')
    await writeFile(header, (await readFile(header, 'utf8')).replace('</style>', 'h1 {color:green}</style>'))
    await appendFile(
      css,
      '\n@layer snz.components { h1 {color:red} }\n@layer snz.pages.guide-start { input {color:red} }',
    )
    const edit = (n: number) => appendFile(css, '\np {color:rgb(' + n + ', 12, 34)}')
    const dev = await startServer(root, repo, 'dev')
    const page = await browser.newPage()
    try {
      const url = dev.url + '/guide/start/'
      // Empty reloads have no build IDs. Match the stream that received them to the pre-save document.
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Network.enable')
      const streams = new Map<string, string | null>()
      const reloads: string[] = []
      let generation: string | null = null
      cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
        if (request.url.startsWith(dev.url + '/__snz/events?'))
          streams.set(requestId, new URL(request.url).searchParams.get('build'))
      })
      cdp.on('Network.eventSourceMessageReceived', ({ requestId, eventName, data }) => {
        if (eventName === 'reload' && generation && streams.get(requestId) === generation) reloads.push(data)
      })
      const origin = () => page.evaluate(() => performance.timeOrigin)
      const build = () => page.locator('script[data-build]').getAttribute('data-build')
      const color = (selector: string) => page.locator(selector).evaluate((el) => getComputedStyle(el).color)
      const project = 'link[href^="/assets/css/styles."]'
      // The event stream can open before HMR fetches the initial HTML. Error pages skip that fetch.
      const waitForInitialHtml = () =>
        page.waitForFunction(
          () =>
            !document.documentElement.dataset.snzRoute ||
            performance
              .getEntriesByName(location.href, 'resource')
              .some((entry) => entry instanceof PerformanceResourceTiming && entry.initiatorType === 'fetch'),
        )
      async function change<T>(save: () => Promise<T>, patch: boolean) {
        const previous = await origin()
        const from = await build()
        generation = from
        reloads.length = 0
        const [stream] = await Promise.all([
          page.waitForResponse((response) => response.request().resourceType() === 'eventsource', { timeout: 10000 }),
          save(),
        ])
        await page.waitForLoadState()
        const current = await build()
        assert.notEqual(current, from)
        assert.equal(new URL(stream.url()).searchParams.get('build'), current)
        const patched = (await origin()) === previous
        const expected = patch ? 'expected a patch' : 'expected a reload'
        const detail = patch && !patched ? ', ' + reloadReason(reloads, from, current) : ''
        assert.equal(patched, patch, expected + detail)
        assert.equal(page.url(), url)
        if (!patch) await waitForInitialHtml()
      }
      await page.goto(url)
      await waitForInitialHtml()
      await page.getByLabel('Draft').fill('Still writing')
      await page.evaluate(() => {
        document.querySelector('input')?.setSelectionRange(2, 6, 'backward')
        scrollTo(0, 240)
      })
      const state = async () =>
        assert.deepEqual(
          await page.evaluate(() => {
            const input = document.activeElement
            return (
              input instanceof HTMLInputElement && [
                input.value,
                input.selectionStart,
                input.selectionEnd,
                input.selectionDirection,
                scrollY,
              ]
            )
          }),
          ['Still writing', 2, 6, 'backward', 240],
        )
      const times: number[] = []
      for (let n = 1; n <= 30; n++) {
        const start = performance.now()
        await change(() => edit(n), true)
        await page.waitForFunction(
          (value) => {
            const p = document.querySelector('p')
            return (
              p &&
              p.checkVisibility() &&
              p.getBoundingClientRect().top >= 0 &&
              p.getBoundingClientRect().bottom < innerHeight &&
              getComputedStyle(p).color === 'rgb(' + value + ', 12, 34)'
            )
          },
          n,
          { timeout: 5000 },
        )
        times.push(performance.now() - start)
        await state()
        assert.equal(await color('h1'), 'rgb(0, 128, 0)')
        assert.equal(await page.locator(project).count(), 1)
      }
      await change(async () => {
        const staged = join(root, '.start.next')
        await writeFile(staged, markup.replace('First', 'Second'))
        await rename(staged, file)
      }, true)
      assert.equal(await page.locator('p').textContent(), 'Second')
      await state()

      console.log(
        'PASS 30 starter CSS edits and following text patch, save through visible check (ms)',
        times.map(Math.round).join(', '),
      )

      await change(() => writeFile(file, markup + '<style>input {color:blue}</style>'), false)
      await change(() => appendFile(nested, '\np {background:yellow}'), true)
      assert.equal(await color('input'), 'rgb(0, 0, 255)')
      assert.equal(await color('h1'), 'rgb(0, 128, 0)')
      assert.deepEqual(
        await page.evaluate(() =>
          Array.from(document.styleSheets, (sheet) => sheet.href?.split('/css/')[1].split('.')[0]),
        ),
        ['styles', 'components', 'routes/guide-start', 'lenis'],
      )
      await change(() => writeFile(css, original), true)
      // Hold only the new sheet. A reload must be free to request the same URL again.
      for (const scenario of ['load', 'error', 'import', 'drift', 'attribute', 'overlap', 'timeout']) {
        const old = await page.locator(project).getAttribute('href')
        const previous = await color('p')
        const from = await build()
        const request = Promise.withResolvers<Route>()
        await page.route('**/assets/css/styles.*.css', (route) => request.resolve(route), { times: 1 })
        await page.evaluate((selector) => {
          sessionStorage.removeItem('active')
          addEventListener(
            'pagehide',
            () => {
              const links = document.querySelectorAll(selector)
              const sheet = links[0]
              if (links.length === 1 && sheet instanceof HTMLLinkElement && sheet.sheet && !sheet.media)
                sessionStorage.setItem('active', sheet.getAttribute('href') ?? '')
            },
            { once: true },
          )
        }, project)
        const n = previous === 'rgb(31, 12, 34)' ? 32 : 31
        await change(async () => {
          await edit(n)
          await page.locator(project + '[media="not all"]').waitFor({ state: 'attached', timeout: 5000 })
          const route = await request.promise
          assert.equal(await build(), from)
          assert.equal(await color('p'), previous)
          assert.equal(await page.locator(project).first().getAttribute('href'), old)
          if (scenario === 'timeout') return
          if (scenario === 'overlap') return edit(33)
          if (scenario === 'error') return route.fulfill({ status: 404, body: 'Missing' })
          if (scenario === 'import')
            return route.fulfill({ contentType: 'text/css', body: '@import url("/missing.css");p{color:red}' })
          if (scenario === 'drift') await page.evaluate(() => document.body.append('Unexpected'))
          if (scenario === 'attribute')
            await page
              .locator(project)
              .last()
              .evaluate((link) => link.setAttribute('title', 'changed'))
          await route.continue()
        }, scenario === 'load')
        if (scenario !== 'load')
          assert.equal(await page.evaluate(() => sessionStorage.getItem('active')), old, scenario)
        assert.equal(await color('p'), 'rgb(' + (scenario === 'overlap' ? 33 : n) + ', 12, 34)', scenario)
      }

      // Change the returned generation or markup independently of the real CSS edit.
      for (const fault of ['stale', 'markup']) {
        await page.evaluate((fault) => {
          const tab: Window = window
          const fetch = tab.fetch
          tab.fetch = async (input, init) => {
            const response = await fetch(input, init)
            if (input !== location.href) return response
            tab.fetch = fetch
            sessionStorage.setItem('intercepted', fault)
            const html = await response.text()
            return new Response(
              fault === 'stale'
                ? html.replace(/data-build="[^"]+"/, 'data-build="stale"')
                : html.replace('</main>', 'unexpected</main>'),
            )
          }
        }, fault)
        await change(() => edit(fault === 'stale' ? 34 : 50), false)
        assert.equal(await page.evaluate(() => sessionStorage.getItem('intercepted')), fault)
      }
      await page.evaluate(() => document.head.append(document.createElement('meta')))
      await change(() => edit(35), false)
      await appendFile(join(root, 'dist/assets/js/scroll.js'), '\n// drift')
      await change(() => edit(36), false)
      // Hidden files escape the source watcher but still ship as raw assets.
      await writeFile(raw, 'two')
      await change(() => edit(51), false)
      assert.equal(await (await fetch(dev.url + '/assets/files/.probe.txt')).text(), 'two')
      // Both files are CSS candidates, but Lenis ships separately under a stable name.
      await change(() => Promise.all([edit(37), appendFile(join(src, 'styles/lenis.css'), '\np{outline:0}')]), false)
      await change(() => Promise.all([edit(38), writeFile(file, markup.replace('First', 'Mixed'))]), false)
      assert.equal(await page.locator('p').textContent(), 'Mixed')
      await change(() => writeFile(css, '@import "./missing.css";'), false)
      await page
        .getByText(/Missing CSS import/)
        .first()
        .waitFor({ timeout: 5000 })
      await change(() => writeFile(css, original + '\np {color:purple}'), false)
      assert.equal(await color('p'), 'rgb(128, 0, 128)')
      await change(() => edit(39), true)
      // Exercise either side independently without changing the font preload links.
      await change(
        () => appendFile(css, '\n@layer probe { @font-face { font-family: Local; src: local("Arial") } }'),
        false,
      )
      await change(() => writeFile(css, original), false)

      // Swapping even an unchanged face can clamp the bottom offset during font fallback.
      const copy = 'Edit the page and keep the reader in the same place while styles change. '.repeat(14)
      const long = '<section id="intro"><h1>Long</h1>' + ('<p>' + copy + '</p>').repeat(14) + '</section>'
      const face =
        '\n@font-face{font-family:Probe;src:url("./styles/probe.woff") format("woff");font-display:swap}\np{font-family:Probe,sans-serif!important}'
      await change(
        () =>
          Promise.all([
            copyFile(join(repo, 'src/styles/mono.woff'), join(src, 'styles/probe.woff')),
            writeFile(file, long),
            writeFile(css, original + face),
          ]),
        false,
      )
      const bottom = () =>
        page.evaluate(async () => {
          const faces = await document.fonts.load('20px Probe')
          await document.fonts.ready
          return { faces: faces.length, y: scrollY, max: document.documentElement.scrollHeight - innerHeight }
        })
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight))
      const position = await bottom()
      assert.equal(position.faces, 1)
      assert.ok(position.y > 0)
      assert.equal(position.y, position.max)
      await change(() => edit(52), false)
      assert.deepEqual(await bottom(), position)
      await change(() => Promise.all([writeFile(file, markup), writeFile(css, original)]), false)
      await change(() => edit(53), true)
      await writeFile(raw, new Uint8Array(9 * 1024 * 1024))
      await change(() => edit(54), false)
      await change(() => edit(55), false)
      await writeFile(raw, 'small')
      await change(() => edit(56), false)
      await change(() => edit(57), true)
      console.log('PASS project font reload preserves bottom scroll and large assets skip CSS updates')
      await change(
        () => Promise.all([edit(40), appendFile(join(src, 'app/scroll.js'), '\nwindow.customScroll = true')]),
        false,
      )
      assert.equal(await page.evaluate(() => 'customScroll' in window), true)
      assert.equal(await color('p'), 'rgb(40, 12, 34)')
      console.log('PASS CSS cascade, held and failed sheets, overlap, drift, generation, mixed edits and repair')
    } finally {
      await page.close()
      await dev.stop()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
