import assert from 'node:assert/strict'
import { appendFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { cpus, loadavg } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { $ } from 'bun'
import { chromium, type Browser } from 'playwright-core'
import { summarize } from '../performance/checks'
import { build, childPath, startServer, type Diagnostic } from '../performance/process'
import { compare, publicationCheck, rooms, site } from './site'
import { edit, observe } from './observe'
import { original, prior, resolveBaseline, verdict } from './verdict'

const { values: options } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    smoke: { type: 'boolean' },
    starter: { type: 'boolean' },
    baseline: { type: 'string' },
    gate: { type: 'boolean' },
    'expect-update': { type: 'string' },
  },
})
const starter = options.starter
const expectedUpdate = options['expect-update']
assert.ok(
  expectedUpdate === undefined || (starter && (expectedUpdate === 'patch' || expectedUpdate === 'reload')),
  'use --starter --expect-update patch|reload',
)
const baseline = await resolveBaseline(options.baseline)
if (options.gate) {
  assert.ok(!options.smoke && !starter, 'gate requires full 4 and 1000 page runs')
  assert.ok(
    Bun.version === '1.5.0' && (baseline === original || baseline === prior),
    'gate requires Bun 1.5.0 and 4b90e01 or 2287ebe',
  )
}
const childBun = (await $`bun --version`.env({ ...Bun.env, PATH: childPath() }).text()).trim()
assert.equal(childBun, Bun.version)
const candidate = (await $`git rev-parse HEAD`.text()).trim()
const pairs = options.smoke ? 1 : 30
const parent = resolve(import.meta.dir, '../../../.snz/benchmarks')
await mkdir(parent, { recursive: true })
const dir = await mkdtemp(join(parent, 'incremental-'))
console.log(dir)
const log = (data: Record<string, unknown>) =>
  appendFile(
    join(dir, 'raw.jsonl'),
    JSON.stringify(data)
      .replaceAll(dir + '/', '')
      .replaceAll(resolve(import.meta.dir, '../../..') + '/', '') + '\n',
  )
Bun.env.SNZ_DEV = '1'
Bun.env.SOURCE_DATE_EPOCH = '1704067200'
const updates = new Map<string, string[]>()
const samples = new Map<string, number[]>()
function record(key: string, value: number) {
  const values = samples.get(key) ?? []
  values.push(value)
  samples.set(key, values)
}

const paragraph = 'HTML-first. Bun-native. Framework-free.'

async function changes(root: string, pair: number) {
  const first = 'First ' + pair
  const warm = 'Warm ' + pair
  if (starter) {
    const path = 'pages/index.html'
    const home = await Bun.file(join(root, 'src', path)).text()
    const originalParagraph = '<p>' + paragraph + '</p>'
    assert.equal(home.split(originalParagraph).length, 2)
    const saves = [
      ['first', first],
      ['warm', warm],
    ]
    if (pair === 0) saves.push(['rapid', 'Final save'])
    return saves.map(([kind, text]) => [kind, path, home.replace(originalParagraph, '<p>' + text + '</p>'), text])
  }
  const title = 'Suites ' + pair
  const shared = 'Arrival ' + pair
  return [
    ['first', 'pages/rooms.html', rooms('Rooms', first), first],
    ['warm', 'pages/rooms.html', rooms('Rooms', warm), warm],
    ['parent', 'pages/rooms.html', rooms(title, warm), title],
    ['shared', 'components/Notice.html', '<aside>' + shared + '</aside>', shared],
  ]
}

async function sample(browser: Browser, size: number | 'starter', pair: number, side: string) {
  const repo = join(dir, side)
  const root = await mkdtemp(join(dir, 'site-'))
  const diagnostics: Diagnostic[] = []
  const preflight = pair === 0
  const id = { size, pair, side, root: basename(root), preflight }
  let phase = 'cold'
  let pending: { readyMs: number } | Awaited<ReturnType<typeof edit>> | undefined
  async function reference(change?: { path: string; source: string }) {
    const clean = await mkdtemp(join(dir, 'clean-'))
    await cp(join(root, 'src'), join(clean, 'src'), { recursive: true })
    if (change) await writeFile(join(clean, 'src', change.path), change.source)
    await build(clean, repo, diagnostics)
    return clean
  }
  async function parity(clean: string) {
    const files = compare(join(root, 'dist'), join(clean, 'dist'))
    await rm(clean, { recursive: true })
    return files
  }
  function measure(metric: string, value: number) {
    record(`${size}/${phase}/${metric}/${side}`, value)
  }
  await log({ ...id, start: true, load: loadavg() })
  try {
    if (size === 'starter') await cp(join(repo, 'created'), root, { recursive: true })
    else await site(root, size)
    const page = await browser.newPage()
    try {
      if (starter) await page.addInitScript(observe, '#hero > div > p:first-child')
      else await page.addInitScript(observe)
      const start = performance.now()
      const dev = await startServer(root, repo, 'dev', diagnostics)
      try {
        const readyMs = performance.now() - start
        if (!preflight) pending = { readyMs }
        if (!preflight) measure('readyMs', readyMs)
        await log({ ...id, phase, readyMs: preflight ? undefined : readyMs, files: await parity(await reference()) })
        pending = undefined
        await page.goto(dev.url + (starter ? '/' : '/rooms/'))
        const originalText = starter ? paragraph : 'Original'
        await page.waitForFunction((text) => window.editFrames.has(text), originalText)
        const edits = await changes(root, pair)
        for (const [kind, path, source, text] of edits) {
          phase = kind
          const clean = await reference({ path, source })
          const check = preflight ? publicationCheck(join(root, 'dist'), join(clean, 'dist'), starter) : undefined
          const result = await edit(
            page,
            join(root, 'src', path),
            source,
            text,
            check,
            kind === 'rapid' ? source.replace(text, 'Intermediate save') : undefined,
          )
          pending = result
          const files = await parity(clean)
          if (preflight) await log({ ...id, phase, atPublication: true, update: result.update, files })
          else await log({ ...id, phase, ...result, files })
          pending = undefined
          if (side === 'candidate' && expectedUpdate) assert.equal(result.update, expectedUpdate, phase + ' update')
          if (preflight) continue
          const key = size + '/' + phase + '/' + side
          const list = updates.get(key) ?? []
          list.push(result.update)
          updates.set(key, list)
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
    await log({ ...id, phase, ...pending, diagnostics, failure: error instanceof Error ? error.stack : String(error) })
    throw error
  }
}

async function run(browser: Browser) {
  await log({
    baseline,
    candidate,
    pairs,
    bun: Bun.version,
    childBun,
    starter: Boolean(starter),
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
    if (starter)
      await $`${process.execPath} ${join(repo, 'framework/cli/sttc.ts')} create ${join(repo, 'created')}`.quiet()
  }
  if (starter) {
    const src = join(dir, 'candidate/created/src')
    const identicalFiles = compare(src, join(dir, 'baseline/created/src'))
    const scroll = (await Bun.file(join(src, 'site.json')).json()).scroll
    assert.equal(scroll, 'lenis')
    await log({ identicalFiles, scroll })
  }
  const sizes: (number | 'starter')[] = starter ? ['starter'] : [4, 1000]
  for (const size of sizes) {
    for (const side of ['baseline', 'candidate']) await sample(browser, size, 0, side)
    for (let pair = 1; pair <= pairs; pair++) {
      for (const side of pair % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline'])
        await sample(browser, size, pair, side)
      console.log(size, 'pages, pair', pair)
    }
  }
  for (const [key, list] of updates) {
    const patches = list.filter((update) => update === 'patch').length
    const counts = { updates: key, patches, reloads: list.length - patches }
    await log(counts)
    console.log(JSON.stringify(counts))
  }
  for (const [key, base] of samples) {
    if (!key.endsWith('/baseline')) continue
    const metric = key.slice(0, -'/baseline'.length)
    const head = samples.get(metric + '/candidate')
    assert.ok(head && head.length === pairs && base.length === pairs)
    const ratios = base.map((value, i) => value / head[i])
    const target = baseline === original && /^1000\/warm\/(frameMs|publishedMs)$/.test(metric)
    const summary = {
      metric,
      baseline: summarize(base),
      candidate: summarize(head),
      pairedSpeedup: { ...summarize(ratios), p5: ratios.toSorted((a, b) => a - b)[Math.ceil(0.05 * pairs) - 1] },
      misses10x: target ? ratios.filter((value) => value < 10).length : undefined,
    }
    await log(summary)
    console.log(JSON.stringify(summary))
  }
  if (options.gate) {
    const failures = verdict(samples, baseline, Bun.version)
    await log({ baseline, failures })
    assert.deepEqual(failures, [], 'performance gate failed: ' + failures.join(', '))
    console.log('Performance gate passed against', baseline)
  }
}

const browser = await chromium.launch()
try {
  await run(browser)
} finally {
  await browser.close()
}
