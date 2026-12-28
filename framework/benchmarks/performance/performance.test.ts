import { chromium } from 'playwright-core'
import { interact } from './browser'
import { expect, test } from 'bun:test'
test('keyboard checks reject missing booking, prefilled confirmation and blocked details', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(750)
    await page.setContent('<button>Book</button><output tabindex="-1"></output>')
    await expect(interact(page, 'B101')).rejects.toThrow()
    const details = '<details><summary>Arrival</summary><p>Check in at noon</p></details>'
    await page.setContent(details.replace('<summary>', '<summary onclick="return false">'))
    await expect(interact(page, undefined)).rejects.toThrow()
    await page.setContent(details)
    await interact(page, undefined)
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
