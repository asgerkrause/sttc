import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { version } from '../../../package.json'
import { snapshot } from '../graders/build'
import { dependencies } from '../marketing/sites/astro/package.json'
import { check, inspect, inventory, outputs } from './inspect'
import { build, edit, install, posts, prepare, revised, target } from './site'

assert.deepEqual(Bun.argv.slice(2), ['--smoke'])
assert.equal(posts.length, 1000)
const root = mkdtempSync(join(tmpdir(), 'articles-'))
console.log(root)
const browser = await chromium.launch()
try {
  const versions = {
    revision: Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: import.meta.dir })
      .stdout.toString()
      .trim(),
    bun: Bun.version,
    chromium: browser.version(),
    sttc: version,
    astro: dependencies.astro,
  }
  const runs = []
  for (const stack of ['astro', 'sttc'] as const) {
    const dir = join(root, stack)
    const dist = join(dir, 'dist')
    const source = prepare(dir, stack)
    const installMs = install(dir, stack)
    const fullMs = build(dir, stack)
    check(dist, false)
    const initial = { tree: inventory(dist), pages: await inspect(browser, dir, false) }
    const stale = Object.values(outputs).map((path) => ({
      file: join(dist, path),
      bytes: readFileSync(join(dist, path)),
    }))
    edit(dir)
    const rebuildMs = build(dir, stack)
    check(dist, true)
    const edited = { tree: inventory(dist), pages: await inspect(browser, dir, true) }
    const messages = [target.path + ' title', 'index links', 'feed items']
    for (const [i, { file, bytes }] of stale.entries()) {
      const current = readFileSync(file)
      writeFileSync(file, bytes)
      try {
        assert.throws(
          () => check(dist, true),
          (error) => error instanceof assert.AssertionError && error.message.startsWith(messages[i]),
        )
      } finally {
        writeFileSync(file, current)
      }
    }
    const clean = join(root, stack + '-clean')
    await snapshot(dir, clean)
    install(clean, stack)
    const freshMs = build(clean, stack)
    check(join(clean, 'dist'), true)
    const fresh = inventory(join(clean, 'dist'))
    assert.deepEqual(fresh, edited.tree, stack + ' fresh output')
    runs.push({
      stack,
      source,
      installMs,
      fullMs,
      rebuildMs,
      freshMs,
      initial,
      edited,
      fresh,
      rejected: Object.keys(outputs),
    })
  }
  const report = {
    versions,
    articles: posts.length,
    edit: { slug: target.slug, from: target.title, to: revised },
    runs,
    gaps: ['launch checks', 'fresh STTC install', 'agent effort', 'timing trials'],
  }
  await Bun.write(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log('PASS: article, index and feed, mobile and desktop navigation, stale controls and clean rebuilds')
} finally {
  await browser.close()
}
