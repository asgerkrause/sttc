import { expect, test } from 'bun:test'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createBuildContext } from '../build/build-context'
import { checkPageEdit, runChecks } from '../build/check'
import { withSite } from './site'

test('each standalone scan reports changed pages, raw HTML and JSON in diagnostic order', async () => {
  await withSite({}, async (site) => {
    await site.build()
    const context = createBuildContext({ rootDir: site.dir })
    const check = async () =>
      (await runChecks({ context })).errors.map(
        (error) => error.replaceAll(context.distDir, 'dist').replaceAll('\\', '/').split('\n')[0],
      )
    expect(await check()).toEqual([])
    await site.write({
      'dist/index.html': (await site.dist('index.html')) + '<a href="/gone/">Gone</a>',
      'dist/z.html': '{{last}}',
      'dist/assets/files/index.html': '<p>Raw</p>\n{{first}}',
      'dist/assets/files/data.json': '{"file":"/assets/files/gone.pdf"}',
      'dist/routes/index.json': '{',
    })
    await unlink(join(context.distDir, 'index.md'))
    expect(await check()).toEqual([
      'dist/assets/files/index.html:2: unresolved template placeholder "{{first}}"',
      'dist/z.html:1: unresolved template placeholder "{{last}}"',
      'dist/assets/files/data.json: missing public asset /assets/files/gone.pdf',
      'dist/index.html: broken link /index.md',
      'dist/index.html: broken route /gone/',
      'routes/index.json: invalid JSON object',
      'dist/index.html: route / missing route representation /index.md',
      'dist/index.html: route / same-path Markdown alias differs from routes Markdown',
    ])
  })
})

test('entity-encoded discovery metadata still invalidates a page edit', () => {
  for (const meta of [
    'name="descr&#105;ption" content="Changed"',
    'property="article:modifi&#101;d_time" content="2026-01-02"',
    'name="rob&#111;ts" content="noindex"',
  ]) {
    expect(
      checkPageEdit('index.html', '<head></head>', `<head><meta ${meta}></head>`, 'https://fixture.test'),
    ).toBeUndefined()
  }
})
