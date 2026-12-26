import { expect, test } from 'bun:test'

test('merge gate self-test: this must fail', () => {
  expect('red').toBe('green')
})
