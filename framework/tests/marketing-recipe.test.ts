import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { serveRecipe } from '../docs/examples/forms/server'
import { withRecipe } from './browser/marketing-recipe'

test('one story edit updates the listing, story, SEO and discovery in a created site', async () => {
  await withRecipe(async (site, build) => {
    const output = (path: string) => Bun.file(join(site, 'dist', path)).text()
    async function check(title: string) {
      expect(await output('index.html')).toContain(`<a href="/night-train/">${title}</a>`)
      const story = await output('night-train/index.html')
      expect(story).toContain(`>${title}</h1>`)
      expect(story).toContain(`>${title}</title>`)
      expect(story).toContain(`property="og:title" content="${title}"`)
      for (const file of ['routes/night-train.md', 'routes/night-train.json', 'llms.txt']) {
        expect(await output(file)).toContain(title)
      }
    }
    await check('The night train to Malmö')
    const title = 'Dawn on the bridge'
    await Bun.write(join(site, 'src/data/story.json'), JSON.stringify({ title }))
    build()
    await check(title)
    expect(await output('sitemap.xml')).toContain('/night-train/')
    expect(await output('404.html')).toContain('Back home')
  })
}, 30000)

test('both forms publish their invitation without transient responses', async () => {
  await withRecipe(async (site) => {
    for (const [slug, heading] of [
      ['night-train', 'Get the next story'],
      ['booking', 'Book a reading'],
    ]) {
      for (const path of [
        slug + '/index.md',
        'routes/' + slug + '.md',
        'routes/' + slug + '.json',
        'llms-full.txt',
        'llms.txt',
      ]) {
        const discovery = await Bun.file(join(site, 'dist', path)).text()
        expect(discovery).toContain(path.endsWith('.json') || path === 'llms.txt' ? slug : heading)
        expect(discovery).not.toMatch(
          /Sending|Try again|could not confirm|check your details|signup confirmed|booking confirmed/i,
        )
      }
    }
  })
}, 30000)

test('the local rehearsal rejects malformed submissions and acknowledges only matching fields', async () => {
  const server = serveRecipe(import.meta.dir)
  try {
    const email = 'reader@example.test'
    const wrongType = await fetch(new URL('signup', server.url), { method: 'POST', body: 'email=' + email })
    expect(wrongType.status).toBe(415)
    for (const [path, body] of [
      ['signup', ''],
      ['signup', 'email=reader'],
      ['signup', 'email=other@example.test'],
      ['signup', 'email=' + email + '&email=' + email],
      ['signup', 'email=' + email + '&session=morning'],
      ['booking-request', 'email=' + email],
      ['booking-request', 'email=' + email + '&session=noon'],
      ['booking-request', 'email=' + email + '&session=morning&extra=1'],
    ]) {
      const response = await fetch(new URL(path, server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body),
      })
      expect(response.status).toBe(422)
      expect(await response.text()).toBe('')
    }
    for (const session of ['', 'morning', 'evening']) {
      const body = new URLSearchParams({ email })
      if (session) body.set('session', session)
      const response = await fetch(new URL(session ? 'booking-request' : 'signup', server.url), {
        method: 'POST',
        body,
      })
      expect(response.status).toBe(201)
      expect(await response.json()).toEqual({ confirmed: session ? 'booking' : 'signup' })
    }
  } finally {
    await server.stop(true)
  }
})
