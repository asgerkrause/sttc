import { appendFile, mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { cpus, loadavg } from 'node:os'
import { $ } from 'bun'
import { chromium, type Browser } from 'playwright-core'
import { build, startServer, type Diagnostic } from './process'
import { fixture } from './fixture'
import { summarize } from './checks'
import { visit } from './browser'

const baseline = 'a962001c5f419ba253972e13c70d029a7a8696a0'
const candidate = (await $`git rev-parse HEAD`.text()).trim()
const parent = resolve(import.meta.dir, '../../../.snz/benchmarks')
await mkdir(parent, { recursive: true })
const dir = await mkdtemp(join(parent, 'performance-'))
console.log(dir)
const log = (data: Record<string, unknown>) => appendFile(join(dir, 'raw.jsonl'), JSON.stringify(data) + '\n')
delete Bun.env.SNZ_DEV
let active: { pair: number; kind: string; side: string; diagnostics: Diagnostic[] } | undefined

async function sample(browser: Browser, repo: string, interactive: boolean, pair: number, diagnostics: Diagnostic[]) {
  const root = await mkdtemp(join(dir, 'site-'))
  const { save, reference, check } = await fixture(root, interactive, pair)
  const title = 'Rooms ' + pair
  await save(title)
  const clean = await build(root, repo, diagnostics)
  await check(title)
  const edited = 'Edited rooms ' + pair
  await save(edited)
  const edit = await build(root, repo, diagnostics)
  await check(edited)
  const preview = await startServer(root, repo, 'preview', diagnostics)
  const page = await browser.newPage().catch(async (error) => {
    await preview.stop()
    throw error
  })
  page.setDefaultTimeout(5000)
  try {
    const visitor = await visit(page, preview.url + '/rooms/', edited, interactive ? reference : undefined)
    const dev = await startServer(root, repo, 'dev', diagnostics)
    try {
      await page.goto(dev.url + '/rooms/')
      await page.getByRole('heading', { name: edited, exact: true }).waitFor()
      const saved = 'Saved rooms ' + pair
      const start = performance.now()
      await save(saved)
      await page.waitForFunction((expected) => {
        const heading = document.querySelector('h1')
        return (
          heading?.innerText === expected &&
          heading.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
          heading.getBoundingClientRect().height > 0
        )
      }, saved)
      const visibleMs = performance.now() - start
      await check(saved)
      return {
        ...visitor,
        measurements: {
          ...visitor.measurements,
          cleanMs: clean.wall,
          editMs: edit.wall,
          editBuildMs: edit.internal,
          visibleMs,
        },
      }
    } finally {
      await dev.stop()
    }
  } finally {
    try {
      await page.close()
    } finally {
      await preview.stop()
    }
  }
}

async function run(browser: Browser) {
  await log({
    baseline,
    candidate,
    bun: Bun.version,
    revision: Bun.revision,
    chromium: browser.version(),
    load: loadavg(),
    cpus: cpus().length,
    executable: process.execPath,
    cpu: cpus()[0].model,
    platform: process.platform,
    arch: process.arch,
  })
  for (const [name, sha] of Object.entries({ baseline, candidate })) {
    const repo = join(dir, name)
    await mkdir(repo)
    await $`git archive ${sha} framework package.json templates/default | tar -x -C ${repo}`
  }
  const groups = new Map<string, Record<string, number[]>>()
  for (let pair = 1; pair <= 30; pair++) {
    for (const kind of ['static', 'interactive']) {
      for (const side of pair % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline']) {
        const id = { pair, kind, side }
        await log({ start: id, load: loadavg() })
        active = { ...id, diagnostics: [] }
        const result = await sample(browser, join(dir, side), kind === 'interactive', pair, active.diagnostics)
        await log({ ...id, ...result })
        const key = kind + '-' + side
        const group: Record<string, number[]> = groups.get(key) ?? {}
        for (const [metric, value] of Object.entries(result.measurements)) (group[metric] ??= []).push(value)
        groups.set(key, group)
        active = undefined
      }
    }
    console.log('pair', pair)
  }
  for (const [key, group] of groups) {
    const stats = Object.fromEntries(Object.entries(group).map(([metric, values]) => [metric, summarize(values)]))
    await log({ key, stats })
    console.log(key, stats)
  }
}

try {
  const browser = await chromium.launch()
  try {
    await run(browser)
  } finally {
    await browser.close()
  }
} catch (error) {
  await log({ ...active, failure: error instanceof Error ? error.stack : String(error) })
  throw error
}
