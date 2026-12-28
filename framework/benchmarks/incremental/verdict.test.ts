import { expect, test } from 'bun:test'
import { original, prior, resolveBaseline, verdict } from './verdict'

test('only existing commit hashes resolve as baselines', async () => {
  expect(await resolveBaseline()).toBe(original)
  expect(await resolveBaseline('2287ebe')).toBe(prior)
  for (const invalid of ['', 'HEAD', '2287ebe~1', '--help', '0'.repeat(40)]) {
    await expect(resolveBaseline(invalid)).rejects.toThrow()
  }
})

const repeat = (n: number) => Array.from({ length: 30 }, () => n)
function passing() {
  const samples = new Map<string, number[]>()
  for (const size of [4, 1000]) {
    for (const key of [
      'cold/readyMs',
      'parent/publishedMs',
      'parent/frameMs',
      'shared/publishedMs',
      'shared/frameMs',
      'warm/publishedMs',
      'warm/frameMs',
    ]) {
      const metric = size + '/' + key
      samples.set(metric + '/baseline', repeat(100))
      samples.set(metric + '/candidate', repeat(metric.startsWith('1000/warm/') ? 10 : 105))
    }
  }
  return samples
}

test('both 10x paired medians apply only against the original baseline', () => {
  const samples = passing()
  expect(verdict(samples, original, '1.5.0')).toEqual([])
  for (const key of ['1000/warm/publishedMs', '1000/warm/frameMs']) {
    // Ratio of medians is 10, but 20 pairs miss.
    samples.set(key + '/baseline', repeat(90).fill(100, 10).fill(200, 20))
    samples.set(key + '/candidate', repeat(10).fill(11, 10, 20))
  }
  expect(verdict(samples, original, '1.5.0')).toEqual(['1000/warm/publishedMs', '1000/warm/frameMs'])
  expect(verdict(samples, prior, '1.5.0')).toEqual([])
})

test('both baselines guard each cold and broad edit median above 5% and reject incomplete pairs', () => {
  for (const baseline of [original, prior]) {
    const samples = passing()
    const failures = []
    for (const key of samples.keys()) {
      if (!key.endsWith('/candidate') || key.includes('/warm/')) continue
      samples.set(key, repeat(105.01))
      failures.push(key.slice(0, -'/candidate'.length))
    }
    expect(verdict(samples, baseline, '1.5.0')).toEqual(failures)
    expect(() => verdict(samples, baseline, '1.4.4')).toThrow()
    samples.set('4/cold/readyMs/candidate', [1])
    expect(() => verdict(samples, baseline, '1.5.0')).toThrow('30 pairs')
  }
})
