import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmod, mkdtemp, readdir, rm, symlink } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { version } from '../../package.json'

const root = join(import.meta.dir, '../..')
const install = await mkdtemp(join(tmpdir(), 'sttc-verify-'))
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
  const proc = Bun.spawnSync([bin, ...args], {
    cwd,
    timeout: 10000,
    env: { PATH: process.env.PATH, SNZ_DEV: args[0] === 'verify' ? '1' : '' },
  })
  const stdout = proc.stdout.toString()
  const stderr = proc.stderr.toString()
  if (args[0] === 'verify') {
    expect(stdout + stderr).not.toContain('PRIVATE')
    expect(stdout + stderr).not.toContain(install)
    if (!args.includes('--help')) expect(stdout + stderr).not.toContain('dist.__next-')
    if (args.includes('--json')) expect(stderr).toBe('')
  }
  return { code: proc.exitCode, stdout, stderr }
}

function verify(cwd: string, code: number, json = true) {
  const result = run(cwd, 'verify', '--launch', ...(json ? ['--json'] : []))
  expect(result.code, result.stdout + result.stderr).toBe(code)
  if (json) {
    expect(result.stdout).toMatch(/^[^\n]+\n$/)
    const value: unknown = JSON.parse(result.stdout)
    expect(value).toMatchObject({
      version: 1,
      command: 'verify',
      outcome: code ? 'failure' : 'success',
      errors: code
        ? expect.arrayContaining([expect.objectContaining({ message: expect.any(String), hint: expect.any(String) })])
        : [],
      warnings: expect.any(Array),
    })
  }
  return result.stdout + result.stderr
}

async function starter() {
  const cwd = await mkdtemp(join(install, 'project-'))
  expect(run(install, 'create', cwd).code).toBe(0)
  return cwd
}

const site = {
  name: 'Field Notes',
  url: 'https://notes.test',
  image: '/assets/og.webp',
  description: 'Field Notes publishes observations from the coast of Denmark.',
}
const home =
  '<head><SEO title="Field Notes" description="Field notes from the Danish coast and the islands of the North Sea." /></head><h1>Field Notes</h1>'
async function ready() {
  const cwd = await starter()
  const og = join(cwd, 'src/images/og.png')
  await Bun.write(og, await new Bun.Image(og).resize(1200, 630, { fit: 'fill' }).png().bytes())
  await Bun.write(join(cwd, 'src/site.json'), JSON.stringify(site))
  await Bun.write(join(cwd, 'src/pages/index.html'), home)
  await Bun.write(
    join(cwd, 'src/pages/work/tides.html'),
    '<head><SEO title="Tides" description="Six studies of the changing shoreline at high and low tide." /></head><h1>Tides</h1>',
  )
  return cwd
}

test('installed verify rejects unsupported arguments before writes and help wins', async () => {
  const cwd = await mkdtemp(join(install, 'empty-'))
  const guide = run(cwd, 'verify', '--json', '--fix', '--help')
  expect(guide.code).toBe(0)
  expect(guide.stdout).toContain('sttc verify --launch [--json]')
  expect(guide.stdout).toContain('publishes')
  for (const flags of [
    [],
    ...[
      '--launch',
      '--json',
      '--fix',
      '--skip-build',
      '--allow-broken-links',
      '--profile',
      '--performance',
      '--discovery',
      '--',
      'PRIVATE',
    ].map((flag) => ['--launch', flag]),
  ]) {
    const result = run(cwd, 'verify', '--json', ...flags)
    expect(result.code).toBe(1)
    expect(result.stdout).toMatch(/^[^\n]+\n$/)
    const usage: unknown = JSON.parse(result.stdout)
    expect(usage).toMatchObject({
      version: 1,
      command: 'verify',
      outcome: 'failure',
      errors: [{ code: 'INVALID_ARGUMENT', hint: expect.stringContaining('--help') }],
      warnings: [],
    })
  }
  expect(await readdir(cwd)).toEqual([])
})

test('packed starter fails launch, skill sync restores both guides and preserves edits', async () => {
  const cwd = await starter()
  const output = verify(cwd, 1)
  for (const label of ['site.url', 'OG master', 'placeholder', 'src/site.json', 'src/pages/index.html'])
    expect(output).toContain(label)
  expect(output).not.toContain('"discovery"')
  expect(run(cwd, 'check', '--launch', '--json').code).toBe(1)
  const sync = (...flags: string[]) => run(cwd, 'skills', 'sync', ...flags)
  expect(sync('--check').code).toBe(0)
  for (const name of ['snz-launch', 'snz-marketing']) {
    const path = join(cwd, '.agents/skills', name, 'SKILL.md')
    const original = await Bun.file(path).text()
    expect(original).toContain('sttc verify --launch --json')
    await rm(path)
    expect(sync('--check').code).toBe(1)
    expect(sync().code).toBe(0)
    expect(sync('--check').code).toBe(0)
    expect(await Bun.file(path).text()).toBe(original)
  }
  const custom = join(cwd, '.agents/skills/snz-launch/SKILL.md')
  await Bun.write(custom, 'Owned locally')
  expect(sync().code).toBe(2)
  expect(await Bun.file(custom).text()).toBe('Owned locally')
})

test('launch parity, failed stage rollback, recovery and an audit-only fault after publication', async () => {
  const cwd = await ready()
  const source = join(cwd, 'src/pages/index.html')
  const last = Bun.file(join(cwd, 'dist/index.html'))
  const check = () => run(cwd, 'check', '--launch', '--json').code
  expect(check()).toBe(0)
  const clean: unknown = JSON.parse(verify(cwd, 0))
  expect(clean).toMatchObject({ published: true, discovery: { routes: 3, posts: 0 } })
  const previous = await last.text()
  await Bun.write(
    source,
    home.replace('Field Notes', 'Tides') +
      '<img src="/assets/og.webp"><a href="/PRIVATE/"></a><p>http://localhost/PRIVATE</p>',
  )
  const bad = verify(cwd, 1)
  for (const label of [
    'duplicate page title',
    'image missing alt',
    'link has no accessible name',
    'broken route',
    'private URL',
    'dist/index.html',
  ])
    expect(bad).toContain(label)
  expect(bad).toContain('"published":false')
  expect(bad).toContain('src/pages/index.html')
  expect(bad).not.toContain('"discovery"')
  expect(await last.text()).toBe(previous)
  expect(await Bun.file(join(cwd, 'dist/__build-error.html')).exists()).toBe(false)
  expect(check()).toBe(1)
  await Bun.write(source, home)
  expect(verify(cwd, 0, false)).toContain('3 routes')
  expect(await Bun.file(join(cwd, 'dist/__build-error.html')).exists()).toBe(false)
  await Bun.write(source, home.replace('</head>', '<meta property="og:title" content="PRIVATE"></head>'))
  expect(check()).toBe(0)
  await Bun.write(source, (await Bun.file(source).text()) + '<p>New edition</p>')
  const audited: unknown = JSON.parse(verify(cwd, 1))
  expect(audited).toMatchObject({
    published: true,
    discovery: { routes: 3, posts: 0 },
    errors: expect.arrayContaining([
      expect.objectContaining({ file: 'dist/index.html', route: '/', message: expect.stringContaining('og:title') }),
    ]),
  })
  expect(await last.text()).toContain('New edition')
  expect(verify(cwd, 1, false)).toContain('published')
})

test('findings stay separate, actionable and identical across roots in both formats', async () => {
  const results = []
  for (let i = 0; i < 2; i++) {
    const cwd = await ready()
    await Bun.write(
      join(cwd, 'src/site.json'),
      JSON.stringify({
        ...site,
        author: { name: 'PRIVATE', url: '/PRIVATE/' },
        product: { path: '/PRIVATE/', name: 'PRIVATE', description: 'PRIVATE' },
      }),
    )
    const page = join(cwd, 'src/pages/index.html')
    await Bun.write(page, home + '<p id="PRIVATE"></p><p id="PRIVATE"></p>')
    const warnings = verify(cwd, 0)
    const text = verify(cwd, 0, false)
    for (const label of ['duplicate id', 'author.url', 'product.path']) {
      expect(text).toContain(label)
      expect(warnings).toContain(label)
    }
    const value: unknown = JSON.parse(warnings)
    expect(value).toMatchObject({
      warnings: expect.arrayContaining(
        ['duplicate id', 'author.url', 'product.path'].map((label) =>
          expect.objectContaining({
            code: 'WARNING',
            file: expect.any(String),
            hint: expect.any(String),
            message: expect.stringContaining(label),
          }),
        ),
      ),
    })
    await Bun.write(page, home + '<img src="PRIVATE"><a href="/PRIVATE/"></a>')
    const bad = verify(cwd, 1)
    const human = verify(cwd, 1, false)
    expect(human).toContain('image missing alt')
    expect(human).toContain('dist/index.html:')
    results.push({ warnings, text, bad, human })
  }
  expect(results[0]).toEqual(results[1])
})

async function collectionSite() {
  const cwd = await ready()
  const write = (path: string, value: string) => Bun.write(join(cwd, path), value)
  await write(
    'content/collections.json',
    '[{"name":"cases","path":"content/cases","route":"cases/{slug}","template":"case.html","loader":true}]',
  )
  await write('content/cases/one.yaml', 'title: Coast')
  await write('content/cases/draft.yaml', 'title: PRIVATE\ndraft: true')
  await write(
    'src/templates/case.html',
    '<head><SEO title="{{title}}" description="The coast from the air at noon, photographed on the longest day." /></head><h1>{{title}}</h1>{{body}}',
  )
  await write('performance.json', '{PRIVATE')
  const loader = (code: string) =>
    write(
      'src/collections/cases.ts',
      `
    import {appendFileSync,writeSync,readdirSync,existsSync} from "fs"
    export default () => {
      if(process.env.SNZ_DEV) throw Error("PRIVATE")
      appendFileSync("calls","x")
      console.log("PRIVATE")
      console.error("PRIVATE")
      writeSync(1,"PRIVATE")
      writeSync(2,"PRIVATE")
      process.send?.("PRIVATE")
      ${code}
    }`,
    )
  await loader('return {}')
  return { cwd, write, loader }
}

test('production loaders run only ordinary launch passes, isolated from both streams and result IPC', async () => {
  const { cwd, write, loader } = await collectionSite()
  expect(run(cwd, 'check', '--launch', '--json').code).toBe(0)
  const calls = Bun.file(join(cwd, 'calls'))
  expect(await calls.text()).toBe('xx')
  for (const json of [true, false]) {
    await write('calls', '')
    expect(verify(cwd, 0, json)).toContain(json ? '"routes":4' : '4 routes')
    expect(await calls.text()).toBe('xx')
    expect(await Bun.file(join(cwd, 'dist/cases/draft/index.html')).exists()).toBe(false)
  }
  await write(
    'src/templates/post.html',
    '<head><SEO title="{{title}}" description="{{description}}" /></head><h1>{{title}}</h1>{{body}}',
  )
  await write(
    'content/posts/news.md',
    '---\ntitle: News\ndescription: A new edition of the coastal survey is available this spring.\ndate: 2026-03-01\n---\nNews.',
  )
  expect(verify(cwd, 0)).toContain('"posts":1')
  // The second ordinary launch loader pass sees the finished stage. Seed only its feed bytes.
  await loader(`for(const dir of readdirSync(".")) {
    if (dir.startsWith("dist.__next-") && existsSync(dir + "/feed.json")) appendFileSync(dir + "/feed.json","PRIVATE")
  }
  return {}`)
  expect(run(cwd, 'check', '--launch', '--json').code).toBe(0)
  const feed: unknown = JSON.parse(verify(cwd, 1))
  expect(feed).toMatchObject({
    published: true,
    discovery: { posts: 1 },
    errors: [{ file: 'dist/feed.json', route: '/' }],
  })
  await loader('throw Error("PRIVATE")')
  for (const json of [true, false]) expect(verify(cwd, 1, json)).toContain('content/cases/one.yaml')
  await loader(
    'process.send?.({sttcResult:JSON.stringify({version:1,command:"verify",outcome:"success",errors:[],warnings:[],discovery:{routes:1,posts:0},secret:"PRIVATE"}),discoveryText:"PRIVATE"});process.exit(0)',
  )
  for (const json of [true, false]) expect(verify(cwd, 1, json)).toContain('worker failed')
  await write('src/collections/cases.ts', 'export default () => { const PRIVATE = ; }')
  for (const json of [true, false]) expect(verify(cwd, 1, json)).toContain('src/collections/cases.ts')
  await write('src/site.json', '{"name":PRIVATE}')
  for (const json of [true, false]) expect(verify(cwd, 1, json)).toContain('src/site.json')
}, 20000)

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'lock cleanup failure preserves the publication status, findings and warnings',
  async () => {
    for (const json of [true, false]) {
      for (const fault of ['stage', 'audit', 'none']) {
        const { cwd, write, loader } = await collectionSite()
        verify(cwd, 0)
        const lock = join(cwd, '.snz/build.lock')
        await loader(`if (readdirSync('.').some(dir => dir.startsWith('dist.__next-') && existsSync(dir + '/index.html')))
          process.getBuiltinModule('fs').chmodSync('.snz/build.lock', 0o555)
        return {}`)
        const page =
          fault === 'audit' ? home.replace('</head>', '<meta property="og:title" content="PRIVATE"></head>') : home
        await write(
          'src/pages/index.html',
          page +
            '<p id="PRIVATE">Revision</p><p id="PRIVATE"></p>' +
            (fault === 'stage' ? '<a href="/PRIVATE/">Missing</a>' : ''),
        )
        try {
          const output = verify(cwd, 1, json)
          expect(output).toContain('lock cleanup failed')
          expect(output).toContain('.snz/build.lock')
          expect(output).toContain('duplicate id')
          if (fault === 'audit') expect(output).toContain('og:title')
          const published = fault !== 'stage'
          expect((await Bun.file(join(cwd, 'dist/index.html')).text()).includes('Revision')).toBe(published)
          if (json) {
            const result: unknown = JSON.parse(output)
            expect(result).toMatchObject({ published })
            if (published) expect(result).toMatchObject({ discovery: { routes: 4, posts: 0 } })
            else expect(result).not.toHaveProperty('discovery')
          } else expect(output).toContain(published ? 'published to dist/' : 'No new output')
          if (!published) expect(output).toContain('broken route')
        } finally {
          await chmod(lock, 0o755)
        }
      }
    }
  },
  20000,
)

test('a late build error reports whether the compared output was rolled back', async () => {
  for (const json of [true, false]) {
    for (const previous of [true, false]) {
      const { cwd, write, loader } = await collectionSite()
      if (previous) verify(cwd, 0)
      // Disrupt only the worker's profile flag read after comparison, in this disposable project.
      await loader('process.argv = null; return {}')
      await write(
        'src/pages/index.html',
        home.replace('</head>', '<meta property="og:title" content="PRIVATE"></head>') + '<p>Revision</p>',
      )
      const output = verify(cwd, 1, json)
      expect(output).toContain('og:title')
      expect(output).toContain('Production build failed')
      const published = (await Bun.file(join(cwd, 'dist/index.html')).text()).includes('Revision')
      expect(published).toBe(!previous)
      if (json) {
        const result: unknown = JSON.parse(output)
        expect(result).toMatchObject({ published })
        if (previous) expect(result).not.toHaveProperty('discovery')
        else expect(result).toMatchObject({ discovery: { routes: 4, posts: 0 } })
      } else expect(output).toContain(published ? 'published to dist/' : 'No new output')
    }
  }
})

test('draft, blocking stylesheet and Vercel warnings identify each affected setting safely', async () => {
  const { cwd, write } = await collectionSite()
  await write('content/cases/draft.yaml', 'title: PRIVATE\ndraft: true\nslug: one')
  await write('vercel.json', '{"devCommand":"PRIVATE"}')
  const links = [1, 2, 3].map((n) => `<link rel="stylesheet" href="https://notes.test/PRIVATE${n}.css">`).join('')
  await write('src/pages/index.html', home.replace('</head>', links + '</head>'))
  const result: unknown = JSON.parse(verify(cwd, 0))
  const text = verify(cwd, 0, false)
  const expected = [
    ['content/cases/draft.yaml', 'draft leak check skipped', 'route ownership'],
    ['dist/index.html', '5 render-blocking stylesheets', 'stylesheet'],
    ...[
      'framework',
      'installCommand',
      'buildCommand',
      'devCommand',
      'outputDirectory',
      'bunVersion',
      'cleanUrls',
      'trailingSlash',
    ].map((key) => ['vercel.json', key, 'Set ' + key]),
    ['vercel.json', 'discovery files', 'Cache-Control'],
  ]
  expect(result).toMatchObject({
    warnings: expect.arrayContaining(
      expected.map(([file, message, hint]) =>
        expect.objectContaining({
          file,
          code: 'WARNING',
          message: expect.stringContaining(message),
          hint: expect.stringContaining(hint),
        }),
      ),
    ),
  })
  for (const parts of expected)
    expect(text.split('\n').some((line) => parts.every((part) => line.includes(part)))).toBe(true)
})

test('unsafe paths fail before loaders, caches or publication', async () => {
  const cwd = await ready()
  await symlink('site.json', join(cwd, 'src/PRIVATE'))
  expect(verify(cwd, 1)).toContain('preflight')
  expect((await readdir(cwd)).filter((name) => name.startsWith('dist') || name === '.snz')).toEqual([])
})
