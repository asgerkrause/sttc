import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, BrowserContextOptions } from 'playwright-core'
import { startServer } from './fixture'

export async function checkDevStarter(browser: Browser, repo: string) {
  for (const mode of ['default', 'reduced', 'native', 'static']) {
    const dir = await mkdtemp(join(tmpdir(), 'sttc-starter-'))
    const root = join(dir, 'site')
    try {
      await Bun.$`${process.execPath} ${join(repo, 'framework/cli/sttc.ts')} create ${root}`.quiet()
      const site = join(root, 'src/site.json')
      if (mode === 'native') await writeFile(site, (await readFile(site, 'utf8')).replace('"lenis"', '"native"'))
      if (mode === 'static')
        await writeFile(site, (await readFile(site, 'utf8')).replace('"lenis"', '"native", "runtime": "none"'))
      const home = join(root, 'src/pages/index.html')
      const original = await readFile(home, 'utf8')
      const paragraph = 'HTML-first. Bun-native. Framework-free.'
      const options = { reducedMotion: mode === 'reduced' ? 'reduce' : 'no-preference' } satisfies BrowserContextOptions

      async function session(file: string, route: string, source: string, custom?: 'script' | 'rules') {
        const dev = await startServer(root, repo, 'dev')
        const page = await browser.newPage(options)
        try {
          const url = dev.url + route
          const requests: string[] = []
          page.on('request', (request) => requests.push(request.url()))
          await page.goto(url)
          assert.equal(requests.filter((request) => request === url).length, custom === 'rules' ? 1 : 2)
          for (const [asset, expected] of [
            ['scroll.js', mode === 'default' || mode === 'reduced'],
            ['vendor/lenis.min.js', mode === 'default'],
          ] satisfies [string, boolean][]) {
            assert.equal(
              requests.filter((request) => request === dev.url + '/assets/js/' + asset).length,
              Number(expected),
            )
          }
          const origin = () => page.evaluate(() => performance.timeOrigin)
          const build = () => page.locator('script[data-build]').getAttribute('data-build')
          const initial = await origin()
          assert.equal(await page.evaluate(() => 'lenis' in window), mode === 'default')
          const deep = route !== '/'
          if (deep) {
            await page.getByLabel('Draft').fill('Still writing')
            await page.evaluate(() => {
              document.querySelector('input')?.setSelectionRange(2, 6, 'backward')
              scrollTo(0, 240)
            })
          }
          let text = paragraph
          async function edit(next: string, patch: boolean, html = source.replace(text, next)) {
            const previous = await origin()
            const from = await build()
            requests.length = 0
            source = html
            text = next
            const reconnect = page.waitForRequest((request) =>
              request.url().startsWith(dev.url + '/__snz/events?build='),
            )
            const staged = join(root, '.page.next')
            await writeFile(staged, source)
            await rename(staged, file)
            await page.getByText(next, { exact: true }).waitFor({ timeout: 5000 })
            const events = await reconnect
            const current = await build()
            assert.notEqual(current, from)
            assert.equal(new URL(events.url()).searchParams.get('build'), current)
            if (!patch) {
              assert.notEqual(await origin(), previous, next)
              await page.waitForLoadState()
              return
            }
            assert.equal(await origin(), initial, next)
            assert.deepEqual(requests, [url, events.url()])
            assert.equal(await page.locator('nav [aria-current="page"]').getAttribute('href'), route)
            if (deep) {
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
              await page.waitForFunction(() => !document.documentElement.classList.contains('lenis-scrolling'))
            }
            const fresh = await browser.newPage(options)
            try {
              await fresh.goto(url)
              assert.equal(await page.content(), await fresh.content())
            } finally {
              await fresh.close()
            }
          }
          if (custom === 'rules') return await edit('Customized rules', false)
          if (custom === 'script') {
            assert.equal(await page.evaluate(() => 'customScroll' in window), true)
            return await edit('Customized script', false)
          }
          await edit('First paragraph', true)
          await edit('Second paragraph', true)
          if (mode !== 'default') return
          if (!deep) {
            await edit('New heading', false, source.replace(/<h1>.*<\/h1>/, '<h1>New heading</h1>'))
            assert.equal(await page.locator('h1').getAttribute('id'), 'new-heading')
            return
          }
          await edit('Stable heading', true, source.replace('>Guide<', '>Stable heading<'))
          await page.mouse.wheel(0, 360)
          await page.waitForFunction(
            () => scrollY > 240 && !document.documentElement.classList.contains('lenis-scrolling'),
          )
          // Check both ends of the save, without changing the URL or intercepting the request.
          await page.evaluate(() => {
            const lenis = 'lenis' in window && window.lenis
            if (!lenis || typeof lenis !== 'object' || !('scrollTo' in lenis) || typeof lenis.scrollTo !== 'function')
              throw new Error('Missing Lenis')
            lenis.scrollTo(1500, { duration: 10, easing: (t: number) => t })
            window.addEventListener(
              'pagehide',
              () => {
                if (document.documentElement.classList.contains('lenis-smooth'))
                  sessionStorage.setItem('moving', location.href)
              },
              { once: true },
            )
          })
          await page.waitForFunction(() => document.documentElement.classList.contains('lenis-smooth'))
          assert.equal(page.url(), url)
          await edit('Smooth scroll', false)
          assert.equal(requests.filter((request) => request === url).length, 3)
          assert.equal(await page.evaluate(() => sessionStorage.getItem('moving')), url)
          assert.equal(page.url(), url)
          await page.getByRole('button', { name: 'Menu' }).click()
          assert.equal(await page.locator('button').getAttribute('aria-expanded'), 'true')
          await edit('Open disclosure', false)
          await page.evaluate(() => document.body.append(document.createElement('script')))
          await edit('Unexpected script', false)
          await page.evaluate(() => document.documentElement.classList.add('unexpected'))
          await edit('Extra class', false)
          await page.evaluate(() => document.querySelector('nav a')?.setAttribute('aria-current', 'page'))
          await edit('Wrong link', false)
          await edit('Changed structure', false, source.replace('>Wrong link<', '><strong>Changed structure</strong><'))
          await page.locator('#links a[aria-current]').evaluate((link) => link.removeAttribute('aria-current'))
          await edit('Removed current', false)
        } finally {
          await page.close()
          await dev.stop()
        }
      }
      await session(home, '/', original)
      const deep = join(root, 'src/pages/guide/start.html')
      await mkdir(join(root, 'src/pages/guide'))
      const current = mode === 'native' ? ' aria-current="page"' : ''
      const menu = mode === 'static' ? '' : '<button aria-controls="links" aria-expanded="false">Menu</button>'
      const source = `<section id="intro" style="height:300vh"><h1 id="guide">Guide</h1><p>${paragraph}</p>
        <input aria-label="Draft">${menu}
        <nav id="links"><a href="/guide/start/"${current}>Start</a><a href="/"${current}>Home</a></nav></section>`
      await writeFile(deep, source)
      await session(deep, '/guide/start/', source)
      if (mode === 'default') {
        for (const name of ['scroll.js', 'vendor/lenis.min.js']) {
          const script = join(root, 'src/app', name)
          const bytes = await readFile(script)
          await appendFile(script, '\nwindow.customScroll = true')
          await writeFile(home, original)
          await session(home, '/', original, 'script')
          await writeFile(script, bytes)
        }
        const shell = join(root, 'src/shell.html')
        await writeFile(shell, (await readFile(shell, 'utf8')).replace('"moderate"', '"conservative"'))
        await writeFile(home, original)
        await session(home, '/', original, 'rules')
      }
      console.log('PASS created starter text, requests, navigation and state on / and /guide/start/', mode)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
