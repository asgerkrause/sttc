import { expect, test } from 'bun:test'
import { briefs, routes } from '../benchmarks/marketing/briefs'
import { originOf } from '../benchmarks/marketing/grade'

test('marketing grader accepts only an explicit IPv4 loopback HTTP origin', () => {
  expect(originOf('http://127.0.0.1:8123/')).toBe('http://127.0.0.1:8123')
  for (const host of [
    'localhost:80',
    '127.0.0.1:80@other.invalid',
    '127.0.0.1:3000/path',
    '127.0.0.1:0',
    '127.0.0.1:65536',
    'example.invalid:80',
    '[::1]:80',
  ]) {
    expect(() => originOf('http://' + host)).toThrow()
  }
})

test('each brief changes only the story heading shared with the home listing', () => {
  for (const brief of Object.values(briefs)) {
    const initial = routes(brief, 'initial')
    expect(initial.map((page) => page.path)).toEqual(['/', '/offer/', '/stories/one/', '/contact/'])
    expect(initial[2].heading).toBe(brief.before)
    expect(brief.after).not.toBe(brief.before)
    initial[2].heading = brief.after
    expect(routes(brief, 'edited')).toEqual(initial)
  }
})
