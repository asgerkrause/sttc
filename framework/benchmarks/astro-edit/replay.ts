import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { appendFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { edit, observe } from '../incremental/observe'
import { compare, publicationCheck } from '../incremental/site'
import { startServer, type Diagnostic } from '../performance/process'
import { edits, original, site } from './site'

export async function verifyEdit<T>(actual: string, clean: string, save: (publish: () => void) => Promise<T>) {
  const check = publicationCheck(actual, clean)
  let checked = false
  const result = await save(() => {
    check()
    checked = true
  })
  assert.ok(checked, 'missing publication check')
  return { result, filesPerScan: compare(actual, clean) }
}

export async function replay(browser: Browser, dir: string, revision: string, dirty: boolean) {
  const repo = resolve(import.meta.dir, '../../..')
  const log = (row: Record<string, unknown>) => appendFile(join(dir, 'replay.jsonl'), JSON.stringify(row) + '\n')
  await log({
    revision,
    dirty,
    bun: Bun.version,
    chromium: browser.version(),
    timed: false,
    automationMs: 'Save start to Playwright detecting the matching frame',
    roundTripMs: 'Shortest of five browser clock calibration round trips',
    atReload: 'All files on receipt of the reload SSE, before fetching the new generation',
    afterFrame: 'All files after observing both the new generation and the visible animation frame',
    publishedMs: 'Synchronous save start to receipt of the reload SSE, before scanning',
    frameMs:
      'Same save start to the first matching visible animation callback, including possible interference from verification',
  })
  for (const size of [4, 1000]) {
    const root = await mkdtemp(join(dir, 'replay-'))
    const dev = join(root, 'dev')
    const page = await browser.newPage()
    let phase = 'ready'
    const diagnostics: Diagnostic[] = []
    try {
      const files = await site(dev, size, 'sttc')
      await page.addInitScript(observe)
      const server = await startServer(dev, repo, 'dev', diagnostics)
      try {
        await page.goto(server.url + '/rooms/')
        await page.waitForFunction((text) => window.editFrames.has(text), original)
        for (const [kind, path, next, previous] of edits(files)) {
          phase = kind
          const reference = join(root, phase)
          await cp(join(dev, 'src'), join(reference, 'src'), { recursive: true })
          const source = readFileSync(path, 'utf8')
          assert.equal(source.split(previous).length, 2)
          const edited = source.replace(previous, next)
          await writeFile(join(reference, relative(dev, path)), edited)
          const build = Bun.spawn([process.execPath, join(repo, 'framework/build/index.ts')], {
            cwd: reference,
            env: { ...process.env, SNZ_DEV: '1' },
            stdout: 'ignore',
            stderr: 'pipe',
          })
          const errors = await new Response(build.stderr).text()
          assert.equal(await build.exited, 0, errors)
          const { result, filesPerScan } = await verifyEdit(join(dev, 'dist'), join(reference, 'dist'), (publish) =>
            edit(page, path, edited, next, publish),
          )
          assert.equal(result.event, 'reload')
          await log({ size, phase, filesPerScan, ...result })
        }
      } finally {
        await server.stop()
      }
      await rm(root, { recursive: true })
    } catch (error) {
      await log({ size, phase, root, diagnostics, failure: String(error) })
      throw error
    } finally {
      await page.close()
    }
  }
}

if (import.meta.main) {
  const [, , dir, revision, dirty] = process.argv
  const browser = await chromium.launch()
  try {
    await replay(browser, dir, revision, dirty === 'true')
  } finally {
    await browser.close()
  }
}
