import assert from 'node:assert/strict'
import { appendFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { cpus, loadavg } from 'node:os'
import { join, resolve } from 'node:path'
import { $ } from 'bun'
import { chromium, type Browser } from 'playwright-core'
import { summarize } from '../performance/checks'
import { build, startServer, type Diagnostic } from '../performance/process'
import { compare, rooms, site } from './site'
import { edit, observe } from './observe'

const baseline = '4b90e01c25ed2f0b6df65f6e249694566fe3920f'
const candidate = (await $`git rev-parse HEAD`.text()).trim()
const pairs = process.argv.includes('--smoke') ? 1 : 30
const parent = resolve(import.meta.dir, '../../../.snz/benchmarks')
await mkdir(parent, { recursive: true })
const dir = await mkdtemp(join(parent, 'incremental-'))
console.log(dir)
const log = (data: Record<string, unknown>) => appendFile(join(dir, 'raw.jsonl'), JSON.stringify(data) + '\n')
Bun.env.SNZ_DEV = '1'
Bun.env.SOURCE_DATE_EPOCH = '1704067200'
const samples = new Map<string, number[]>()
function record(key: string, value: number) {
  const values = samples.get(key) ?? []
  values.push(value)
  samples.set(key, values)
}

async function sample(browser: Browser, size: number, pair: number, side: string) {
  const repo = join(dir, side)
  const root = await mkdtemp(join(dir, 'site-'))
  const diagnostics: Diagnostic[] = []
  const id = { size, pair, side, root }
  let phase = 'cold'
  async function parity() {
    const clean = await mkdtemp(join(dir, 'clean-'))
    await cp(join(root, 'src'), join(clean, 'src'), { recursive: true })
    await build(clean, repo, diagnostics)
    const files = compare(join(root, 'dist'), join(clean, 'dist'))
    await rm(clean, { recursive: true })
    return files
  }
  function measure(metric: string, value: number) {
    record(`${size}/${phase}/${metric}/${side}`, value)
  }
  await log({ ...id, start: true, load: loadavg() })
  try {
    await site(root, size)
    const page = await browser.newPage()
    try {
      await page.addInitScript(observe)
      const start = performance.now()
      const dev = await startServer(root, repo, 'dev', diagnostics)
      try {
        const readyMs = performance.now() - start
        measure('readyMs', readyMs)
        await log({ ...id, phase, readyMs, files: await parity() })
        await page.goto(dev.url + '/rooms/')
        await page.waitForFunction(() => window.editFrames.has('Original'))
        const first = 'First ' + pair
        const warm = 'Warm ' + pair
        const title = 'Suites ' + pair
        const shared = 'Arrival ' + pair
        for (const [kind, path, source, text] of [
          ['first', 'pages/rooms.html', rooms('Rooms', first), first],
          ['warm', 'pages/rooms.html', rooms('Rooms', warm), warm],
          ['parent', 'pages/rooms.html', rooms(title, warm), title],
          ['shared', 'components/Notice.html', `<aside>${shared}</aside>`, shared],
        ]) {
          phase = kind
          const result = await edit(page, join(root, 'src', path), source, text)
          const files = await parity()
          await log({ ...id, phase, ...result, files })
          measure('publishedMs', result.publishedMs)
          measure('frameMs', result.frameMs)
          measure('automationMs', result.automationMs)
        }
      } finally {
        await dev.stop()
      }
    } finally {
      await page.close()
    }
    await rm(root, { recursive: true })
  } catch (error) {
    await log({ ...id, phase, diagnostics, failure: error instanceof Error ? error.stack : String(error) })
    throw error
  }
}

async function run(browser: Browser) {
  await log({
    baseline,
    candidate,
    pairs,
    bun: Bun.version,
    revision: Bun.revision,
    chromium: browser.version(),
    cpu: cpus()[0].model,
    cpus: cpus().length,
    platform: process.platform,
    arch: process.arch,
  })
  for (const [side, sha] of Object.entries({ baseline, candidate })) {
    const repo = join(dir, side)
    await mkdir(repo)
    await $`git archive ${sha} framework package.json templates/default | tar -x -C ${repo}`
  }
  for (const size of [4, 1000]) {
    for (let pair = 1; pair <= pairs; pair++) {
      for (const side of pair % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline'])
        await sample(browser, size, pair, side)
      console.log(size, 'pages, pair', pair)
    }
  }
  for (const [key, base] of samples) {
    if (!key.endsWith('/baseline')) continue
    const metric = key.slice(0, -'/baseline'.length)
    const head = samples.get(metric + '/candidate')
    assert.ok(head && head.length === pairs && base.length === pairs)
    const ratios = base.map((value, i) => value / head[i])
    const target = /^1000\/warm\/(frameMs|publishedMs)$/.test(metric)
    const summary = {
      metric,
      baseline: summarize(base),
      candidate: summarize(head),
      pairedSpeedup: summarize(ratios),
      misses10x: target ? ratios.filter((value) => value < 10).length : undefined,
    }
    await log(summary)
    console.log(JSON.stringify(summary))
  }
}

const browser = await chromium.launch()
try {
  await run(browser)
} finally {
  await browser.close()
}
