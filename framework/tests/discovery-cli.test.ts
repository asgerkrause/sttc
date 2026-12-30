import { expect, test } from 'bun:test'
import { link, mkdtemp, readdir, rm, symlink } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { version } from '../../package.json'
import { withSite } from './site'

const cli = join(import.meta.dir, '../cli/sttc.ts')
function run(cwd: string, code: number, ...args: string[]) {
  const p = Bun.spawnSync(args, { cwd, env: { ...process.env, SNZ_DEV: '1' } })
  const stdout = p.stdout.toString(),
    stderr = p.stderr.toString()
  if (args.includes('audit')) expect(stdout + stderr).not.toContain(cwd)
  expect(stdout + stderr).not.toContain('SECRET')
  expect(p.exitCode, stdout + stderr).toBe(code)
  if (args.includes('--json') && !args.includes('--help')) {
    expect(stderr).toBe('')
    expect(stdout).toMatch(/^[^\n]+\n$/)
    const result: unknown = JSON.parse(stdout)
    expect(result).toMatchObject({ version: 1, command: 'audit', outcome: code ? 'failure' : 'success' })
  }
  return stdout + stderr
}

test('exactly one audit mode before writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-args-'))
  try {
    for (const flags of [
      [],
      ['--performance', '--discovery'],
      ['--performance', '--performance'],
      ['--discovery', '--discovery'],
      ['--discovery', '--json'],
      ['--discovery', '--launch'],
      ['--discovery', '--skip-build'],
      ['--discovery', 'SECRET'],
    ]) {
      const report = run(dir, 1, process.execPath, cli, 'audit', '--json', ...flags)
      expect(report).toContain('INVALID_ARGUMENT')
      expect(report).not.toContain('"discovery":')
    }
    expect(run(dir, 0, process.execPath, cli, 'audit', '--performance', '--discovery', '--help')).toContain(
      '--discovery',
    )
    expect(await readdir(dir)).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const loader = 'src/collections/cases.ts'
const logs = `console.log('SECRET'); console.warn('SECRET'); process.stdout.write('SECRET'); process.stderr.write('SECRET'); process.send?.('SECRET')
if(process.env.SNZ_DEV) throw Error('SECRET')
export default ()=>({})`
const home = '<head><SEO title="Home" description="Welcome" />'
test('installed discovery isolates loaders, checks fresh production HTML and recovers after failure', async () => {
  const install = await mkdtemp(join(tmpdir(), 'audit-install-'))
  try {
    await Bun.write(join(install, 'package.json'), '{"private":true}')
    run(join(import.meta.dir, '../..'), 0, 'bun', 'pm', 'pack', '--destination', install, '--quiet')
    run(install, 0, 'bun', 'add', join(install, `byak-sttc-${version}.tgz`))
    const bin = join(install, 'node_modules/.bin/sttc')
    await withSite(
      {
        'performance.json': 'SECRET{',
        'content/collections.json':
          '[{"name":"cases","path":"content/cases","route":"cases/{slug}","template":"case.html","loader":true}]',
        'content/cases/one.yaml': 'title: Case',
        'src/templates/case.html': '<p>{{title}}</p>{{body}}',
        [loader]: logs,
      },
      async (site) => {
        const audit = (code: number, ...flags: string[]) => run(site.dir, code, bin, 'audit', '--discovery', ...flags)
        const clean = audit(0, '--json')
        const success: unknown = JSON.parse(clean)
        expect(success).toMatchObject({ discovery: { routes: 3, posts: 0 }, errors: [] })
        expect(clean).not.toContain('"performance":')
        expect(audit(0)).toContain('Discovery')
        await site.write({ 'dist/index.html': 'stale' })
        expect(audit(0, '--json')).toBe(clean)
        await site.write({
          [loader]: 'export default ()=>({})',
          'src/pages/index.html': home + '<meta property="og:title" content="SECRET"></head><h1>Home</h1>',
        })
        run(site.dir, 0, bin, 'check')
        const fault = audit(1, '--json')
        const result: unknown = JSON.parse(fault)
        expect(result).toMatchObject({
          discovery: expect.anything(),
          errors: [
            {
              code: 'BUILD_ERROR',
              name: 'BuildError',
              severity: 'error',
              file: 'dist/index.html',
              route: '/',
              message: expect.stringContaining('og:title'),
              hint: expect.any(String),
            },
          ],
        })
        expect(audit(1, '--json')).toBe(fault)
        expect(audit(1)).toContain('og:title')
        expect(await site.dist('index.html')).toContain('SECRET')
        for (const source of [logs + ';throw Error("SECRET")', logs + ';process.exit(0)']) {
          await site.write({ [loader]: source })
          expect(audit(1, '--json')).not.toContain('"discovery":')
          expect(audit(1)).toContain('failed')
        }
        await site.write({ [loader]: logs, 'src/pages/index.html': '<h1>Home</h1>' })
        expect(audit(0, '--json')).toBe(clean)
        await site.write({
          'vercel.json': JSON.stringify({
            headers: [{ source: 'SECRET', headers: [{ key: 'Cache-Control', value: 'immutable' }] }],
          }),
        })
        expect(audit(0, '--json')).toContain('WARNING')
        expect(audit(0)).toContain('Build warning')
        const previous = await site.dist('index.html')
        await site.write({
          'src/pages/index.html': '<h1>Changed</h1>',
          'src/components/Section.html': '<section>{{slot}}</section>',
          'src/templates/post.html': '<article>{{body}}</article>',
          'node_modules/.cache/sttc/test-file': 'cache',
          'content/posts/news.md': '---\ntitle: News\ndescription: Report\ndate: 2026-03-01\n---\nSECRET',
        })
        for (const file of [
          'content/posts/news.md',
          'src/site.json',
          'dist/index.html',
          '.snz/components-catalog.md',
          'node_modules/.cache/sttc/test-file',
        ]) {
          const alias = join(install, 'alias')
          await link(join(site.dir, file), alias)
          const refusal = audit(1, '--json')
          expect(refusal).toContain('preflight failed')
          expect(refusal).not.toContain('"discovery":')
          expect(await site.dist('index.html')).toBe(previous)
          expect(await Bun.file(join(site.dir, 'dist/feed.json')).exists()).toBe(false)
          await rm(alias)
        }
        expect(audit(0, '--json')).toContain('"posts":1')
        expect(await site.dist('feed.json')).toContain('SECRET')
        await site.write({ 'src/site.json': '{SECRET' })
        expect(audit(1, '--json')).not.toContain('"discovery":')
        expect(audit(1)).toContain('build failed')
        await symlink('index.html', join(site.dir, 'dist/SECRET'))
        expect(audit(1, '--json')).toContain('unsafe')
      },
    )
  } finally {
    await rm(install, { recursive: true, force: true })
  }
}, 20000)
