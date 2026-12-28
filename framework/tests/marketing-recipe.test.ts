import { expect, test } from 'bun:test'
import { join } from 'node:path'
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
