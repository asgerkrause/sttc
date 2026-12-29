import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, unlink } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { version } from '../../package.json'
import { withSite } from './site'

const root = join(import.meta.dir, '../..')
const install = await mkdtemp(join(tmpdir(), 'sttc-inspect-'))
const bin = join(install, 'node_modules/.bin/sttc')

beforeAll(async () => {
  await Bun.write(join(install, 'package.json'), '{"private":true}')
  const pack = Bun.spawnSync(['bun', 'pm', 'pack', '--destination', install, '--quiet'], { cwd: root })
  expect(pack.exitCode, pack.stderr.toString()).toBe(0)
  const add = Bun.spawnSync(['bun', 'add', join(install, 'byak-sttc-' + version + '.tgz')], { cwd: install })
  expect(add.exitCode, add.stderr.toString()).toBe(0)
})
afterAll(() => rm(install, { recursive: true, force: true }))

function run(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync([bin, ...args], { cwd, env: { ...process.env, SNZ_DEV: '1' }, timeout: 10000 })
  const stdout = proc.stdout.toString()
  if (proc.exitCode === 0) expect(stdout).not.toContain(cwd)
  expect(stdout).not.toContain('PRIVATE')
  return { code: proc.exitCode, stdout, stderr: proc.stderr.toString() }
}

function report(cwd: string, args: string[], code = 0) {
  const { stdout, stderr, code: actual } = run(cwd, ...args, '--json')
  expect(actual, args.join(' ') + stderr + stdout).toBe(code)
  expect(stdout).toMatch(/^[^\n]+\n$/)
  const value: unknown = JSON.parse(stdout)
  // Bun 1.4.4 replaces fields with asymmetric matchers. Keep the report intact for callers.
  expect(structuredClone(value)).toMatchObject({
    version: 1,
    command: args[0],
    outcome: code ? 'failure' : 'success',
    errors: code ? [{ hint: expect.any(String) }] : [],
    warnings: expect.any(Array),
  })

  if (code) {
    expect(value).not.toHaveProperty('routes')
    expect(value).not.toHaveProperty('impact')
  }
  return value
}

const badge = 'src/components/Badge.html'
const page = 'src/pages/work.html'
const data = 'src/data/values.json'
const image = 'src/images/hero.png'
const card = 'src/components/Card.html'

test('packed reports follow fresh checked output across dormant calls, edits, failed validation and recovery', async () => {
  await withSite(
    {
      [badge]: '<b>PRIVATE</b>',
      [card]: '<div>{#if show}<Badge />{/if}</div>',
      [page]: '<Card /><style>p{color:red}</style>',
      'src/pages/index.html': '<a href="/work/">Work</a>',
      'src/pages/work/detail.html': '<Card show />',
      'src/pages/near.html': '<!-- <Badge /> --><p>Near</p>',
      'dist/work/index.html': 'STALE',
    },
    async (site) => {
      const impact = () => report(site.dir, ['impact', badge])
      const first = impact()
      expect(first).toMatchObject({
        routes: [
          { path: '/work/', source: page, kind: 'static' },
          { path: '/work/detail/', source: 'src/pages/work/detail.html', kind: 'static' },
        ],
        impact: { file: badge, direct: ['/work/detail/'], potential: ['/work/'] },
      })
      expect(await site.dist('work/index.html')).not.toContain('STALE')
      const repeat = () => run(site.dir, 'impact', badge, '--json')
      expect(repeat()).toEqual(repeat())
      const owner = report(site.dir, ['inspect', '/work'])
      expect(owner).toEqual(report(site.dir, ['inspect', '/work/']))
      expect(owner).toMatchObject({
        routes: [{ path: '/work/', kind: 'static', source: page }],
        impact: { style: 'route', linkedFrom: ['/'], descendants: ['/work/detail/'] },
      })
      expect(run(site.dir, 'inspect').stdout).toContain(page)
      expect(run(site.dir, 'impact', badge).stdout).toContain('Possible: /work/')
      await site.write({ [page]: '<Card show />' })
      expect(impact()).toMatchObject({ impact: { direct: ['/work/', '/work/detail/'], potential: [] } })
      await site.write({ [page]: '<a href="/broken/">Broken</a>' })
      for (const args of [['inspect'], ['inspect', '/work/'], ['impact', badge]])
        expect(report(site.dir, args, 1)).toMatchObject({ errors: [{ code: 'BUILD_ERROR', file: page, line: 1 }] })
      expect(await site.dist('work/index.html')).toContain('PRIVATE')
      await site.write({ [page]: '<p>Fixed</p>', [card]: '<p>Fixed</p>' })
      expect(impact()).toMatchObject({
        impact: { direct: [], potential: [], effects: expect.arrayContaining(['full-build']) },
      })
      await unlink(join(site.dir, badge))
      expect(report(site.dir, ['impact', badge], 1)).toMatchObject({
        errors: [{ file: badge, message: expect.stringContaining('missing') }],
      })
      expect(report(site.dir, ['inspect', '/works/'], 1)).toMatchObject({
        errors: [{ hint: expect.stringContaining('sttc inspect') }],
      })
      expect(await site.dist('work/index.html')).toContain('Fixed')
    },
  )
}, 20000)

test('shell, styles, data, image uncertainty, generated owners and trusted loaders survive packaging', async () => {
  const loader = 'src/collections/cases.ts'
  const theme = 'src/styles/theme.css'
  await withSite(
    {
      [page]:
        '<script type="application/json" data-snz src="values.json"></script><p>{{label}}</p><img src="/assets/images/hero.webp" alt="">',
      [data]: '{"label":"PRIVATE"}',
      [image]: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        'base64',
      ),
      'src/pages/maybe.html': '{#if hidden}<img src="{{asset}}">{/if}',
      'src/styles.css': '@import "./styles/theme.css";',
      [theme]: 'p{color:red}',
      'src/components/Section.html': '<div>{{slot}}</div>',
      'content/collections.json':
        '[{"name":"cases","path":"content/cases","route":"cases/{slug}","template":"case.html","loader":true}]',
      [loader]: 'export default ()=>{console.log("PRIVATE",process.cwd());return {}}',
      'content/cases/one.yaml': 'title: PRIVATE',
      'src/templates/case.html': '<p>{{title}}</p>{{body}}',
    },
    async (site) => {
      const shell = 'src/shell.html'
      await site.write({
        [shell]: (await Bun.file(join(site.dir, shell)).text()).replace('<main>', '<Banner /><main>'),
        'src/components/Banner.html': '<header><Badge /></header>',
        [badge]: '<b>PRIVATE</b>',
      })
      const impact = (file: string) => report(site.dir, ['impact', file])
      expect(impact(badge)).toMatchObject({
        impact: { shell: 'direct', direct: [], effects: expect.arrayContaining(['full-build']) },
      })
      expect(impact('src/shell.html')).toMatchObject({ impact: { shell: 'direct', direct: [] } })
      expect(impact(theme)).toMatchObject({ impact: { style: 'global', global: true } })
      expect(impact(data)).toMatchObject({ impact: { direct: ['/work/'] } })
      expect(impact(image)).toMatchObject({
        impact: { direct: ['/work/'], effects: expect.arrayContaining(['uncertain-images', 'full-build']) },
        uncertainImages: ['/maybe/'],
      })
      expect(impact(loader)).toMatchObject({
        impact: { direct: ['/cases/one/'], effects: expect.arrayContaining(['opaque-loaders', 'full-build']) },
      })
      expect(run(site.dir, 'inspect', '/cases/one/').stdout).toContain('content/cases/one.yaml')
      expect(impact('src/app.ts')).toMatchObject({
        impact: { status: 'new-or-unknown', effects: expect.arrayContaining(['full-build']) },
      })
      await unlink(join(site.dir, 'content/collections.json'))
      await site.write({
        'content/posts/work.md':
          '---\ntitle: Work\ndescription: Example\ndate: 2026-01-01\ntags: [Art]\n---\n\nPRIVATE',
        'content/posts/draft.md':
          '---\ntitle: Draft\ndescription: Example\ndate: 2026-01-01\ndraft: true\n---\n\nPRIVATE',
        'src/templates/post.html': '<article>{{body}}</article>',
      })
      expect(report(site.dir, ['inspect'])).toMatchObject({
        routes: expect.arrayContaining([{ path: '/insights/work/', kind: 'content', source: 'content/posts/work.md' }]),
      })
      report(site.dir, ['inspect', '/insights/draft/'], 1)
      const generated = report(site.dir, ['inspect', '/tags/art/'])
      expect(generated).toMatchObject({
        routes: [{ path: '/tags/art/', kind: 'generated', source: 'generated:tag:art' }],
      })
      expect(generated).not.toHaveProperty('impact')
    },
  )
}, 20000)

test('malformed paths and linked files fail before building or executing a target', async () => {
  await withSite({ 'trap.ts': 'throw Error("PRIVATE")' }, async (site) => {
    for (const args of [
      ['impact'],
      ['impact', ''],
      ['impact', '../trap.ts'],
      ['impact', 'C:/trap.ts'],
      ['impact', 'C:trap.ts'],
      ['impact', 'src/../trap.ts'],
      ['impact', '/trap.ts'],
      ['impact', 'src//app.ts'],
      ['impact', 'src\\app.ts'],
      ['impact', 'src/./app.ts'],
      ['impact', '--json', page],
      ['impact', page, badge],
      ['inspect', 'work'],
      ['inspect', '/x//'],
      ['inspect', '/../'],
      ['inspect', '/%2e%2e/'],
      ['inspect', '/work?x'],
      ['inspect', '/a:b/#frag'],
      ['inspect', '/a%3Ab/'],
      ['inspect', '/a%20/'],
      ['inspect', '/ before/../'],
      ['inspect', '/a\t/'],
      ['inspect', '/\nbefore/'],
      ['inspect', '//a:b/'],
      ['inspect', '/', '/work/'],
      ['inspect', '--skip-build'],
      ['impact', '--allow-broken-links'],
    ])
      expect(report(site.dir, args, 1)).toMatchObject({ errors: [{ code: 'INVALID_ARGUMENT' }] })
    await symlink('src', join(site.dir, 'alias'))
    await symlink('trap.ts', join(site.dir, 'link'))
    for (const file of ['alias/site.json', 'link', 'src/pages']) report(site.dir, ['impact', file], 1)
    expect(await Bun.file(join(site.dir, 'dist/index.html')).exists()).toBe(false)
    expect(report(site.dir, ['impact', 'trap.ts'])).toMatchObject({ impact: { status: 'new-or-unknown' } })
  })
}, 20000)

test('packed route owners round-trip literal punctuation without URL decoding', async () => {
  const sale = 'content/posts/15%off.md'
  const colon = 'src/pages/a:b.html'
  const punctuation = 'content/posts/what?#.md'
  const windows = process.platform === 'win32'
  const post = (slug: string) =>
    '---\ntitle: ' + slug + '\nslug: ' + slug + '\ndescription: Example\ndate: 2026-01-01\n---\n\nPRIVATE'
  await withSite(
    {
      [sale]: post('sale'),
      'src/templates/post.html': '<article>{{body}}</article>',
      'src/components/Section.html': '<div>{{slot}}</div>',
    },
    async (site) => {
      if (!windows) await site.write({ [punctuation]: post('what'), [colon]: '<h1>Sale</h1>' })
      const listing = report(site.dir, ['inspect'])
      const cases = [['/insights/sale/', sale]]
      if (windows)
        expect(report(site.dir, ['impact', 'src/app.ts:stream'], 1)).toMatchObject({
          errors: [{ code: 'INVALID_ARGUMENT' }],
        })
      else cases.push(['/a:b/', colon], ['/insights/what/', punctuation])
      for (const [path, source] of cases) {
        const owner = { path, source, kind: source === colon ? 'static' : 'content' }
        expect(structuredClone(listing)).toMatchObject({ routes: expect.arrayContaining([owner]) })
        expect(report(site.dir, ['inspect', path])).toMatchObject({
          routes: [owner],
          impact: { file: source, status: 'known' },
        })
        expect(report(site.dir, ['impact', source])).toMatchObject({
          impact: { file: source, status: 'known', direct: expect.arrayContaining([path]) },
        })
      }
      report(site.dir, ['impact', 'content/posts/15%25off.md'], 1)
    },
  )
}, 20000)

test.each(['a ', ' before'])('packed inspection preserves spaces in route segment "%s"', async (segment) => {
  const source = 'src/pages/' + segment + '.html'
  const path = '/' + segment + '/'
  const owner = { path, source, kind: 'static' }
  await withSite(
    { [source]: '<h1>Space</h1>', ['src/pages/' + segment.trim() + '.html']: '<h1>Other</h1>' },
    async (site) => {
      expect(report(site.dir, ['inspect'])).toMatchObject({ routes: expect.arrayContaining([owner]) })
      for (const route of [path, path.slice(0, -1)])
        expect(report(site.dir, ['inspect', route])).toMatchObject({
          routes: [owner],
          impact: { file: source, status: 'known' },
        })
      expect(report(site.dir, ['impact', source])).toMatchObject({ impact: { direct: [path] } })
    },
  )
})
