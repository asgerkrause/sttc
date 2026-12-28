import assert from 'node:assert/strict'
import { $ } from 'bun'
import { summarize } from '../performance/checks'

export const original = '4b90e01c25ed2f0b6df65f6e249694566fe3920f'
export const prior = '2287ebe57c5aaf49ab13b483e615504f31f031e8'

export async function resolveBaseline(input = original) {
  assert.match(input, /^[0-9a-f]{7,40}$/i, 'expected a commit hash')
  const sha = (await $`git rev-parse --verify ${input + '^{commit}'}`.quiet().text()).trim()
  assert.ok(sha.startsWith(input.toLowerCase()), 'expected a commit hash')
  return sha
}

export function verdict(samples: Map<string, number[]>, baseline: string, bun: string) {
  assert.equal(bun, '1.5.0', 'gate requires Bun 1.5.0')
  assert.ok(baseline === original || baseline === prior, 'unknown gate baseline')
  const failures: string[] = []
  function check(metric: string, speedup = false) {
    const values = (side: string) => {
      const data = samples.get(metric + '/' + side)
      assert.ok(
        data && data.length === 30 && data.every((n) => Number.isFinite(n) && n > 0),
        'need 30 pairs for ' + metric,
      )
      return data
    }
    const base = values('baseline')
    const head = values('candidate')
    if (speedup) {
      if (summarize(base.map((n, i) => n / head[i])).median < 10) failures.push(metric)
    } else if (summarize(head).median > 1.05 * summarize(base).median) failures.push(metric)
  }
  for (const size of [4, 1000]) {
    check(size + '/cold/readyMs')
    for (const phase of ['parent', 'shared']) {
      check(size + '/' + phase + '/publishedMs')
      check(size + '/' + phase + '/frameMs')
    }
  }
  if (baseline === original) {
    check('1000/warm/publishedMs', true)
    check('1000/warm/frameMs', true)
  }
  return failures
}
