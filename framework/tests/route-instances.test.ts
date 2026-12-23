import { expect, test } from 'bun:test'
import { withSite, type SiteFiles } from './site'

test('routes that compose at the same time keep their own structured data', async () => {
  const names = Array.from({ length: 12 }, (_, i) => `Question ${i}`)
  const files: SiteFiles = {
    'src/components/Faq.html': '<!--\n  @schema Question name=q\n  @attr q! Question.\n-->\n<p>{{q}}</p>',
    'src/components/Section.html': '<section id="{{id}}">{{slot}}</section>',
    'src/templates/post.html': '<article><h1>{{title}}</h1><Faq q="{{title}}" />{{body}}</article>',
  }
  for (const [i, name] of names.entries()) {
    files[`content/posts/p${i}.md`] = `---\ntitle: ${name}\ndescription: A post.\ndate: 2026-01-01\n---\nText.\n`
  }
  await withSite(files, async (site) => {
    await site.build()
    for (const [i, name] of names.entries()) {
      const html = await site.dist(`insights/p${i}/index.html`)
      expect(html.match(/\{"@type":"Question"[^}]*\}/g)).toEqual([`{"@type":"Question","name":"${name}"}`])
    }
  })
})
