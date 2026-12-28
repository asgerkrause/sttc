import { chromium } from 'playwright-core'
import { interact } from './browser'
import { expect, test } from 'bun:test'
import { validate, summarize, verifyBooking } from './checks'

const html = '<title>June</title><h1>June</h1>'
const markdown = '# June\n'
const metadata = { title: 'June' }

test('a fresh title cannot hide stale rendered copy or discovery output', () => {
  validate('June', html, markdown, markdown, metadata)
  expect(() => validate('June', '<title>June</title><h1>May</h1>', markdown, markdown, metadata)).toThrow()
  expect(() => validate('June', html, '# May', markdown, metadata)).toThrow()
  expect(() => validate('June', html, markdown, '# May', metadata)).toThrow()
  expect(() => validate('June', html, markdown, markdown, { title: 'May' })).toThrow()
})

test('booking requires the chosen reference and focus', () => {
  verifyBooking('Booked B101', true, 'B101')
  expect(() => verifyBooking('Booked B100', true, 'B101')).toThrow()
  expect(() => verifyBooking('Booked B101', false, 'B101')).toThrow()
})

test('median averages the middle pair and p95 uses nearest rank without dropping extremes', () => {
  expect(summarize(Array.from({ length: 30 }, (_, i) => 30 - i))).toEqual({ median: 15.5, p95: 29 })
})

test('a keyboard-accessible button without a booking handler fails', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(750)
    await page.setContent('<button>Book</button><output tabindex="-1">Booked B101</output>')
    await expect(interact(page, 'B101')).rejects.toThrow('booking already shown')
    await page.setContent(
      `<button onclick="const out = document.querySelector('output'); out.textContent = 'Booked B101'; out.focus()">Book</button><output tabindex="-1"></output>`,
    )
    await interact(page, 'B101')
  } finally {
    await browser.close()
  }
})
