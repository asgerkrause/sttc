import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { childPath, startServer, build, type Diagnostic } from '../benchmarks/performance/process'
import { expect, test } from 'bun:test'
import { validate, summarize, verifyBooking } from '../benchmarks/performance/checks'
test('booking requires the chosen reference and focus', () => {
  verifyBooking('Booked B101', true, 'B101')
  expect(() => verifyBooking('Booked B100', true, 'B101')).toThrow()
  expect(() => verifyBooking('Booked B101', false, 'B101')).toThrow()
})
test('median averages the middle pair and p95 uses nearest rank without dropping extremes', () => {
  expect(summarize(Array.from({ length: 30 }, (_, i) => 30 - i))).toEqual({ median: 15.5, p95: 29 })
})

const metadata = {
  title: 'June',
  id: 'https://example.com/rooms/#webpage',
  path: '/rooms/',
  slug: 'rooms',
  canonical: 'https://example.com/rooms/',
  description: 'Synthetic guest house.',
  representations: { html: '/rooms/', markdown: '/rooms/index.md', metadata: '/routes/rooms.json' },
}

for (const slot of [undefined, 131]) {
  test('fresh titles cannot mask stale rooms output for ' + (slot ?? 'details'), () => {
    const control = slot
      ? '<button disabled data-room="131">Book</button><output tabindex="-1"></output>'
      : '<details><summary>Arrival</summary><p>Check in at noon</p></details>'
    const html = '<section id="rooms"><h1 id="june">June</h1>' + control + '</section>'
    const markdown = slot ? '# June\nBook\n' : '# June\n\n### Arrival\n\nCheck in at noon\n'
    validate('June', html, markdown, markdown, metadata, slot)
    for (const stale of [
      html.replace('June', 'May'),
      html.replace(control, ''),
      html.replace(slot ? '131' : 'noon', '99'),
    ]) {
      expect(() => validate('June', stale, markdown, markdown, metadata, slot)).toThrow()
    }
    expect(() => validate('June', html, '# June', '# June', metadata, slot)).toThrow()
    expect(() => validate('June', html, markdown, '# June', metadata, slot)).toThrow()
    for (const stale of [{ title: 'May' }, { path: '/old/' }, { representations: {} }, { description: 'Old' }]) {
      expect(() => validate('June', html, markdown, markdown, { ...metadata, ...stale }, slot)).toThrow()
    }
  })
}

test('child PATH resolves the running Bun even when PATH has no Bun', () => {
  expect(Bun.which('bun', { PATH: childPath('/nonexistent') })).toBe(process.execPath)
})

test('retain child exit code and both streams on build, dev and preview failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sttc-perf-'))
  try {
    await mkdir(join(root, 'framework/cli'), { recursive: true })
    const modes: Diagnostic['mode'][] = ['build', 'dev', 'preview']
    for (const mode of modes) {
      const diagnostics: Diagnostic[] = []
      await writeFile(
        join(root, 'framework', mode === 'build' ? 'cli/sttc.ts' : mode + '.ts'),
        "console.log('out');console.error('err');process.exit(7)",
      )
      const result = mode === 'build' ? build(root, root, diagnostics) : startServer(root, root, mode, diagnostics)
      await expect(result).rejects.toThrow()
      expect(diagnostics).toEqual([{ mode, exitCode: 7, stdout: 'out\n', stderr: 'err\n' }])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
