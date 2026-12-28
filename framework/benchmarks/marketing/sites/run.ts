import assert from 'node:assert/strict'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { briefs, type Brief, type Phase } from '../briefs'

const sites = import.meta.dir
const root = resolve(sites, '../../../..')
const paths = ['/', '/offer/', '/stories/one/', '/contact/']

export function preview(dist: string) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method !== 'GET') return new Response(null, { status: 405 })
      if (path === '/old/') return new Response(null, { status: 308, headers: { location: '/offer/' } })
      const file = Bun.file(join(dist, path, path.endsWith('/') ? 'index.html' : ''))
      return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 })
    },
  })
}

async function command(cwd: string, log: string, cmd: string[]) {
  const start = performance.now()
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', SNZ_DEV: undefined },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  await Bun.write(log + '.stdout', stdout)
  await Bun.write(log + '.stderr', stderr)
  await Bun.write(log + '.json', JSON.stringify({ cmd, cwd, exit, ms: performance.now() - start }))
  assert.equal(exit, 0, log + ' failed')
  return stdout
}

async function digest(dir: string) {
  const hash = new Bun.CryptoHasher('sha256')
  for (const entry of (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort()) {
    const bytes = await readFile(join(dir, entry))
    hash.update(JSON.stringify([entry, bytes.length])).update(bytes)
  }
  return hash.digest('hex')
}

async function setup(dir: string, stack: string, name: string, brief: Brief) {
  await cp(join(sites, stack, 'src'), join(dir, 'src'), { recursive: true })
  const { before, after: _after, ...copy } = brief
  await Bun.write(join(dir, 'src/data/copy.json'), JSON.stringify({ ...copy, title: before }, null, 2) + '\n')
  const css =
    (await readFile(join(sites, 'shared/base.css'), 'utf8')) +
    (await readFile(join(sites, 'shared', name + '.css'), 'utf8'))
  const sttc = stack === 'sttc'
  const assets = join(dir, 'public/assets/files')
  if (!sttc) await mkdir(assets, { recursive: true })
  await cp(join(sites, 'shared/contact.js'), sttc ? join(dir, 'src/app.js') : join(assets, 'contact.js'))
  await Bun.write(sttc ? join(dir, 'src/styles.css') : join(assets, 'site.css'), css)
  if (sttc) {
    await Bun.write(
      join(dir, 'src/site.json'),
      JSON.stringify({
        name: brief.brand,
        url: 'https://example.invalid',
        description: brief.home,
        locale: 'en',
        scroll: 'native',
      }),
    )
  }
}

async function inspect(browser: Browser, origin: string, dir: string) {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      isMobile: width === 390,
      serviceWorkers: 'block',
    })
    page.setDefaultTimeout(3000)
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    let attempts = 0
    let events = 0
    await page.route(origin + '/lead', (route) =>
      route.fulfill(++attempts === 1 ? { status: 503 } : { json: { receipt: 'Confirmed' } }),
    )
    await page.route(origin + '/events', (route) => {
      events++
      return route.fulfill({ status: 204 })
    })
    const keys = []
    for (const path of paths) {
      await page.goto(origin + path)
      const image = join(dir, width + '-' + (path.split('/')[1] || 'home'))
      await page.screenshot({ path: image + '.png', fullPage: true })
      const contact = path === '/contact/'
      const expected =
        path === '/'
          ? ['/offer/', '/stories/one/', '/contact/']
          : contact
            ? ['/', 'INPUT', 'BUTTON']
            : ['/', '/contact/']
      for (const target of expected) {
        await page.keyboard.press('Tab')
        const focused = page.locator(':focus-visible')
        assert.equal(await focused.evaluate((el) => el.getAttribute('href') ?? el.tagName), target)
        assert.equal(await focused.evaluate((el) => getComputedStyle(el).outlineStyle), 'solid')
        keys.push([path, target])
        if (target === 'INPUT') await page.keyboard.type('visitor@example.invalid')
      }
      await page.screenshot({ path: image + '-focus.png', fullPage: true })
      await page.keyboard.press('Enter')
      if (contact) {
        await page.getByText('Try again').waitFor()
        await page.keyboard.press('Enter')
        await page.getByText('Confirmed').waitFor()
        const receipt = page.locator('output:focus-visible')
        assert.equal(await receipt.innerText(), 'Confirmed')
        assert.equal(await receipt.evaluate((el) => getComputedStyle(el).outlineStyle), 'solid')
        assert.ok(await page.getByRole('button', { name: 'Sent' }).isDisabled())
        keys.push([path, 'OUTPUT'])
        await page.screenshot({ path: image + '-success.png', fullPage: true })
        await page.keyboard.press('Enter')
        await page.evaluate(() => document.forms[0].requestSubmit())
        await page.waitForTimeout(500)
        assert.equal(attempts, 2)
        assert.equal(events, 1)
      } else await page.waitForURL(origin + '/contact/')
    }
    await Bun.write(join(dir, width + '-keyboard.json'), JSON.stringify(keys))
    await page.close()
  }
}

async function calibrate(browser: Browser, dir: string, stack: string, name: string, phase: Phase) {
  const cwd = join(dir, phase)
  const dist = join(cwd, 'dist')
  const build = stack === 'astro' ? '../../node_modules/astro/bin/astro.mjs' : join(root, 'framework/cli/sttc.ts')
  await command(cwd, join(cwd, 'build'), [process.execPath, build, 'build'])
  const server = preview(dist)
  try {
    const origin = server.url.origin
    const stdout = await command(root, join(cwd, 'grade'), [
      process.execPath,
      join(sites, '../grade.ts'),
      name,
      phase,
      origin,
    ])
    const result = JSON.parse(stdout)
    assert.deepEqual(result, { name, phase, origin, chromium: browser.version(), pass: true })
    await inspect(browser, origin, cwd)
    const evidence = { stack, ...result, sha256: await digest(dist) }
    await Bun.write(join(cwd, 'result.json'), JSON.stringify(evidence))
    console.log(JSON.stringify(evidence))
  } finally {
    server.stop(true)
  }
}

export function audit(dir: string, brief: Brief) {
  const copy = 'src/data/copy.json'
  const oldLine = '  "title": "' + brief.before + '"'
  const newLine = '  "title": "' + brief.after + '"'
  let line = 0
  function compare(path: string) {
    const before = join(dir, 'before', path)
    const after = join(dir, 'after', path)
    const stat = lstatSync(before)
    assert.equal(lstatSync(after).mode, stat.mode, path)
    if (stat.isDirectory()) {
      const names = readdirSync(before).sort()
      assert.deepEqual(readdirSync(after).sort(), names, path)
      for (const name of names) compare(join(path, name))
      return
    }
    assert.ok(stat.isFile(), path)
    let expected = readFileSync(before)
    if (path === copy) {
      const lines = expected.toString().split('\n')
      const index = lines.indexOf(oldLine)
      assert.ok(index >= 0 && index === lines.lastIndexOf(oldLine))
      assert.ok(Buffer.from(lines.join('\n')).equals(expected))
      line = index + 1
      lines[index] = newLine
      expected = Buffer.from(lines.join('\n'))
    }
    assert.ok(readFileSync(after).equals(expected), path)
  }
  compare('')
  assert.ok(line > 0, 'missing title source')
  return [
    '--- before/' + copy,
    '+++ after/' + copy,
    '@@ -' + line + ' +' + line + ' @@',
    '-' + oldLine,
    '+' + newLine,
    '',
  ].join('\n')
}

if (import.meta.main) {
  const scratch = await mkdtemp(join(tmpdir(), 'marketing-'))
  console.log(scratch)
  const revision = await command(root, join(scratch, 'revision'), ['git', 'rev-parse', 'HEAD'])
  await Bun.write(
    join(scratch, 'run.json'),
    JSON.stringify({ revision: revision.trim(), bun: Bun.version, command: Bun.argv }),
  )
  const browser = await chromium.launch()
  try {
    for (const stack of ['astro', 'sttc']) {
      const base = join(scratch, stack)
      await mkdir(base)
      if (stack === 'astro') {
        for (const file of ['package.json', 'bun.lock']) await cp(join(sites, stack, file), join(base, file))
        await command(base, join(base, 'install'), [process.execPath, 'install', '--frozen-lockfile'])
      }
      for (const [name, brief] of Object.entries(briefs)) {
        const dir = join(base, name)
        const source = join(dir, 'before')
        await setup(source, stack, name, brief)
        await cp(source, join(dir, 'initial'), { recursive: true })
        await calibrate(browser, dir, stack, name, 'initial')
        const edited = join(dir, 'after')
        await cp(source, edited, { recursive: true })
        const file = join(edited, 'src/data/copy.json')
        const initial = await readFile(file, 'utf8')
        assert.equal(initial.split(brief.before).length, 2)
        await Bun.write(file, initial.replace(brief.before, brief.after))
        await Bun.write(join(dir, 'title.diff'), audit(dir, brief))
        await cp(edited, join(dir, 'edited'), { recursive: true })
        await calibrate(browser, dir, stack, name, 'edited')
      }
    }
  } finally {
    await browser.close()
  }
}
