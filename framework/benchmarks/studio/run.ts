import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { chromium } from 'playwright-core'
import { version } from '../../../package.json'
import { dependencies } from '../marketing/sites/astro/package.json'
import { inspect } from './inspect'
import { after, before, prepare } from './site'

assert.deepEqual(Bun.argv.slice(2), ['--smoke'])
const root = mkdtempSync(join(tmpdir(), 'studio-'))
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
    const { dir, files, installMs, build } = prepare(root, stack)
    const phases = []
    for (const label of [before, after]) {
      const buildMs = build(label)
      const routes = await inspect(browser, dir, label)
      phases.push({ label, buildMs, routes })
    }
    runs.push({ stack, installMs, sourceBytes: files, phases })
  }
  const parity = runs.map((run) =>
    run.phases.flatMap((phase) =>
      phase.routes.map(({ path, width, boxes, pixels }) => ({ path, width, boxes, pixels })),
    ),
  )
  await Bun.write(
    join(root, 'report.json'),
    JSON.stringify({ versions, runs, matching: isDeepStrictEqual(parity[1], parity[0]) }, null, 2),
  )
  assert.deepEqual(parity[1], parity[0])
  console.log(
    'PASS: layout and screenshots match. Keyboard rejection, retry and one conversion passed. Copy, overflow, motion, missing focus outline and duplicate conversion faults rejected.',
  )
} finally {
  await browser.close()
}
