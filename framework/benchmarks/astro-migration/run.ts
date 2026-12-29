import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { migrateAstro } from '../../build/astro-migration'
import { preview } from '../marketing/sites/run'

const scratch = mkdtempSync(join(tmpdir(), 'astro-parity-'))
console.log(scratch)
const astro = join(scratch, 'astro')
const sttc = join(scratch, 'sttc')
const paths = ['/', '/work/tides/']

function run(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', SNZ_DEV: undefined },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  assert.equal(proc.exitCode, 0, args.join(' '))
}

function snapshot(page: Page) {
  return page.evaluate(() => ({
    path: location.pathname,
    title: document.title,
    headings: Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'), (h) => [h.tagName, h.textContent]),
    links: Array.from(document.links, (a) => [a.getAttribute('href'), a.innerText]),
    text: document.body.innerText.replace(/\s+/g, ' ').trim(),
  }))
}

async function inspect(browser: Browser, root: string) {
  const dist = join(root, 'dist')
  const routes = readdirSync(dist, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.html'))
    .map((file) => '/' + file.replace(/index\.html$/, ''))
    .sort()
  assert.deepEqual(
    routes,
    root === astro
      ? ['/', '/archive/', '/links/', '/work/tides/', '/wrapped/']
      : ['/', '/404.html', '/404/', '/work/tides/'].sort(),
  )
  const server = preview(dist)
  const page = await browser.newPage()
  try {
    const result = []
    for (const path of paths) {
      const response = await page.goto(server.url.origin + path)
      assert.equal(response?.status(), 200)
      const original = await snapshot(page)
      result.push(original)
      if (root === sttc && path === '/') {
        for (const seed of ['path', 'title', 'headings', 'links', 'text']) {
          await page.evaluate((key) => {
            if (key === 'path') history.replaceState(null, '', '/drift/')
            if (key === 'title') document.title = 'Drift'
            if (key === 'headings') document.querySelector('h1')?.replaceWith('Field Notes')
            if (key === 'links') document.links[0].href = '/drift/'
            if (key === 'text') document.querySelector('p')?.remove()
          }, seed)
          const changed = await snapshot(page)
          assert.throws(() => assert.deepEqual(changed, original), assert.AssertionError, seed)
          await page.goto(server.url.origin)
        }
      }
    }
    return result
  } finally {
    server.stop(true)
    await page.close()
  }
}

// Only this checked-in example ever runs through Astro.
for (const file of [
  'src/pages/index.astro',
  'src/pages/archive.astro',
  'src/pages/links.astro',
  'src/pages/wrapped.astro',
  'src/pages/work/tides.astro',
]) {
  cpSync(join(import.meta.dir, 'fixture', file), join(astro, file))
}
const files = await migrateAstro(astro, { target: sttc, write: true })
assert.deepEqual(
  files.filter((f) => !f.reason).map((f) => f.route),
  paths,
)
assert.deepEqual(
  files.filter((f) => f.reason).map((f) => f.path),
  ['src/pages/archive.astro', 'src/pages/links.astro', 'src/pages/wrapped.astro'],
)
for (const name of ['package.json', 'bun.lock'])
  cpSync(join(import.meta.dir, '../marketing/sites/astro', name), join(scratch, name))
run(scratch, 'install', '--frozen-lockfile')
run(astro, '../node_modules/astro/bin/astro.mjs', 'build')
run(sttc, join(import.meta.dir, '../../cli/sttc.ts'), 'build')

const browser = await chromium.launch()
try {
  const expected = await inspect(browser, astro)
  const actual = await inspect(browser, sttc)
  assert.deepEqual(actual, expected)
  console.log(JSON.stringify({ files, actual, seedsRejected: 5 }))
} finally {
  await browser.close()
}
