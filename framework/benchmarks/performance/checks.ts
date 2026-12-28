import assert from 'node:assert/strict'

export function validate(title: string, html: string, markdown: string, alias: string, metadata: unknown) {
  assert.ok(html.match(/<h1\b[^>]*>([^<]*)<\/h1>/)?.[1] === title, 'stale HTML')
  assert.ok(markdown.split('\n').includes('# ' + title), 'stale route Markdown')
  assert.equal(alias, markdown, 'stale Markdown alias')
  assert.ok(metadata && typeof metadata === 'object' && 'title' in metadata && metadata.title === title, 'stale JSON')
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
