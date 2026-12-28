import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { cpus } from 'node:os'
import { $ } from 'bun'
import { chromium, type Browser } from 'playwright-core'
import { startServer } from '../../tests/browser/fixture'
import { check, fixture } from './fixture'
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

async function build(root: string, repo: string, title: string) {
  const start = performance.now()
  const result = await $`${process.execPath} ${join(repo, 'framework/cli/sttc.ts')} build`.cwd(root).quiet()
  const wall = performance.now() - start
  const internal = Number(result.text().match(/built \d+ routes in (\d+)ms/)?.[1])
  assert.ok(Number.isFinite(internal), result.text())
  await check(root, title)
  return { wall, internal }
}

async function sample(browser: Browser, repo: string, interactive: boolean, pair: number) {
  const root = await mkdtemp(join(dir, 'site-'))
  const { save, reference } = await fixture(root, interactive, pair)
  const title = 'Rooms ' + pair
  await save(title)
  const clean = await build(root, repo, title)
  const edited = 'Edited rooms ' + pair
  await save(edited)
  const edit = await build(root, repo, edited)
  const preview = await startServer(root, repo, 'preview')
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  try {
    const visitor = await visit(page, preview.url + '/rooms/', edited, interactive ? reference : undefined)
    const dev = await startServer(root, repo, 'dev')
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
      await check(root, saved)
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
    await page.close()
    await preview.stop()
  }
}

async function run(browser: Browser) {
  await log({
    baseline,
    candidate,
    bun: Bun.version,
    revision: Bun.revision,
    chromium: browser.version(),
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
        await log({ start: id })
        const result = await sample(browser, join(dir, side), kind === 'interactive', pair)
        await log({ ...id, ...result })
        const key = kind + '-' + side
        const group: Record<string, number[]> = groups.get(key) ?? {}
        for (const [metric, value] of Object.entries(result.measurements)) (group[metric] ??= []).push(value)
        groups.set(key, group)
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
  await log({ failure: error instanceof Error ? error.stack : String(error) })
  throw error
}
