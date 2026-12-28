import assert from 'node:assert/strict'

export function validate(
  title: string,
  html: string,
  markdown: string,
  alias: string,
  metadata: unknown,
  slot: number | undefined,
) {
  const control =
    slot === undefined
      ? '<details><summary>Arrival</summary><p>Check in at noon</p></details>'
      : `<button disabled data-room="${slot}">Book</button><output tabindex="-1"></output>`
  assert.ok(
    html.includes(
      `<section id="rooms"><h1 id="${title.toLowerCase().replaceAll(' ', '-')}">${title}</h1>${control}</section>`,
    ),
    'stale rooms controls',
  )
  assert.equal(
    markdown.trim(),
    '# ' + title + (slot === undefined ? '\n\n### Arrival\n\nCheck in at noon' : '\nBook'),
    'stale route Markdown',
  )
  assert.equal(alias, markdown, 'stale Markdown alias')
  assert.ok(metadata && typeof metadata === 'object')
  assert.partialDeepStrictEqual(metadata, {
    title,
    id: 'https://example.com/rooms/#webpage',
    path: '/rooms/',
    slug: 'rooms',
    canonical: 'https://example.com/rooms/',
    description: 'Synthetic guest house.',
    representations: { html: '/rooms/', markdown: '/rooms/index.md', metadata: '/routes/rooms.json' },
  })
}

export function verifyBooking(text: string, focused: boolean, reference: string) {
  assert.equal(text, 'Booked ' + reference)
  assert.ok(focused, 'confirmation did not receive focus')
}

export function summarize(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = (sorted.length - 1) / 2
  return {
    median: (sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  }
}
