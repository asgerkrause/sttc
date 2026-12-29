import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renameSync } from 'fs'
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  utimes,
} from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { version } from '../../package.json'

const root = join(import.meta.dir, '../..')
const install = await mkdtemp(join(tmpdir(), 'sttc-fix-'))
const bin = join(install, 'node_modules/.bin/sttc')

beforeAll(async () => {
  await Bun.write(join(install, 'package.json'), '{"private":true}')
  const pack = Bun.spawnSync(['bun', 'pm', 'pack', '--destination', install, '--quiet'], { cwd: root })
  expect(pack.exitCode, pack.stderr.toString()).toBe(0)
  const add = Bun.spawnSync(['bun', 'add', join(install, 'byak-sttc-' + version + '.tgz')], { cwd: install })
  expect(add.exitCode, add.stderr.toString()).toBe(0)
})
afterAll(() => rm(install, { recursive: true, force: true }))

const file = 'src/pages/index.html'
const call = "<Section id='PRIVATE' />"
const inspection = /inspect .*unexpected links.*before any build or check/i

async function starter() {
  const cwd = await mkdtemp(join(install, 'site-'))
  const create = Bun.spawnSync([bin, 'create', cwd], { cwd: install })
  expect(create.exitCode, create.stderr.toString()).toBe(0)
  return { cwd, page: join(cwd, file) }
}

function run(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync([bin, ...args], { cwd, timeout: 10000 })
  const stdout = proc.stdout.toString()
  const stderr = proc.stderr.toString()
  expect(stdout + stderr).not.toContain('PRIVATE')
  return { code: proc.exitCode, stdout, stderr }
}

function report(cwd: string, code: number, ...args: string[]) {
  const result = run(cwd, ...args, '--json')
  expect(result.code, result.stdout + result.stderr).toBe(code)
  expect(result.stdout).toMatch(/^[^\n]+\n$/)
  const value: unknown = JSON.parse(result.stdout)
  // Bun 1.4.4 can replace nested values with matchers. Keep the report intact for later assertions.
  expect(structuredClone(value)).toMatchObject({
    version: 1,
    command: args[0] === 'build' ? 'build' : 'check',
    outcome: code ? 'failure' : 'success',
    errors: code ? [{ hint: expect.any(String) }] : [],
    warnings: expect.any(Array),
  })
  return value
}

test('packed repair rejects invalid options before building', async () => {
  const { cwd } = await starter()
  for (const args of [
    ['check', '--dry-run'],
    ['check', '--fix', '--skip-build'],
    ['check', '--skip-build', '--dry-run', '--fix'],
    ['check', '--fix', '--fix'],
    ['doctor', '--fix'],
    ['build', '--fix'],
  ])
    expect(report(cwd, 1, ...args)).toMatchObject({ errors: [{ code: 'INVALID_ARGUMENT' }] })
  expect(await readdir(cwd)).not.toContain('.snz')
})

test('packed repair refuses ambiguous calls, unsafe files and unknown components', async () => {
  const { cwd, page } = await starter()
  for (const source of [
    call + call,
    '<div>' + call + '</div>',
    '<template>' + call + '</template>',
    '<Section>' + call + '</Section>',
    "<Missing id='PRIVATE' />",
    "<Section id='PRIVATE' id='other' />",
  ]) {
    await Bun.write(page, source)
    expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
    expect(await readFile(page, 'utf8')).toBe(source)
  }
  const other = join(cwd, 'other')
  await Bun.write(other, call)
  await unlink(page)
  for (const alias of [symlink, link]) {
    await alias(other, page)
    expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
    expect(await readFile(other, 'utf8')).toBe(call)
    await unlink(page)
  }
  await Bun.write(page, call)
  const pages = join(cwd, 'src/pages')
  await rename(pages, pages + '-real')
  await symlink(pages + '-real', pages)
  expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
  expect(await readFile(page, 'utf8')).toBe(call)
})

test('packed preview and repair preserve starter bytes, report coordinates and recheck once', async () => {
  const { cwd, page } = await starter()
  const original = '\uFEFF' + (await readFile(page, 'utf8')).replaceAll('\n', '\r\n')
  const broken = original.replace('id="hero"', "id='hero'")
  await Bun.write(page, broken)
  await chmod(page, 0o640)
  const dist = join(cwd, 'dist')
  await Bun.write(join(dist, 'index.html'), 'published')
  const fixes = [0, 5].map((delta) => ({
    file,
    line: 5,
    column: 13 + delta,
    offset: broken.indexOf("'hero'") + delta,
    replacement: '"',
  }))
  expect(report(cwd, 1, 'check', '--fix', '--dry-run')).toMatchObject({ dryRun: true, fixes })
  const preview = run(cwd, 'check', '--fix', '--dry-run')
  expect(preview.code).toBe(1)
  expect(preview.stdout).toContain(file + ':5:13')
  expect(await readFile(page, 'utf8')).toBe(broken)
  expect(await readdir(dist)).toEqual(['index.html'])
  expect(await readFile(join(dist, 'index.html'), 'utf8')).toBe('published')
  expect(report(cwd, 0, 'check', '--fix', '--profile')).toMatchObject({
    dryRun: false,
    fixes,
    profile: expect.any(Object),
  })
  expect(await readFile(page, 'utf8')).toBe(original)
  expect((await stat(page)).mode & 0o777).toBe(0o640)
  expect(await readFile(join(dist, 'index.html'), 'utf8')).toContain('id="hero"')
  expect(report(cwd, 0, 'check', '--fix')).toMatchObject({ fixes: [] })
  const html = "<p title='PRIVATE'>Text</p>"
  await Bun.write(page, html)
  await Bun.write(join(dist, 'index.html'), 'published')
  expect(report(cwd, 0, 'check', '--fix', '--dry-run')).toMatchObject({ fixes: [] })
  expect(await readFile(join(dist, 'index.html'), 'utf8')).toBe('published')
  expect(await readFile(page, 'utf8')).toBe(html)
})

test('an applied repair stays visible on launch failure and the next check recovers', async () => {
  const { cwd, page } = await starter()
  await Bun.write(page, call)
  const result = report(cwd, 1, 'check', '--fix', '--launch')
  expect(JSON.stringify(result)).not.toMatch(/sttc (?:build|check)/)
  expect(result).toMatchObject({
    dryRun: false,
    fixes: [{ file }, { file }],
    errors: [{ hint: expect.stringMatching(inspection) }],
  })
  expect(await readFile(page, 'utf8')).toBe('<Section id="PRIVATE" />')
  expect(report(cwd, 0, 'check', '--fix')).toMatchObject({ fixes: [] })
})

async function lockedPreview(cwd: string, change: () => Promise<void>) {
  const lock = join(cwd, '.snz/build.lock')
  await Bun.write(join(lock, 'pid'), String(process.pid))
  // Backdate the live lock so the waiter reads its PID immediately.
  await utimes(join(lock, 'pid'), new Date(0), new Date(0))
  await utimes(lock, new Date(0), new Date(0))
  const held = await lstat(lock)
  const proc = Bun.spawn([bin, 'check', '--fix', '--dry-run', '--json'], { cwd, stdout: 'pipe', timeout: 10000 })
  try {
    const deadline = Date.now() + 3000
    while ((await stat(join(lock, 'pid'))).atimeMs === 0) {
      if (Date.now() > deadline) throw new Error('Preview did not start')
      await Bun.sleep(10)
    }
    expect((await readdir(cwd)).filter((name) => name.startsWith('.sttc-preview-'))).toEqual([])
    await change()
  } finally {
    if ((await lstat(lock)).ino === held.ino) {
      await unlink(join(lock, 'pid'))
      await rmdir(lock)
    }
  }
  expect(await proc.exited).toBe(1)
  const value: unknown = JSON.parse(await new Response(proc.stdout).text())
  expect(value).toMatchObject({ outcome: 'failure', dryRun: true, fixes: [] })
}

for (const root of ['src/pages', 'dist']) {
  test('packed preview preserves ' + root + ' when the state directory is redirected while waiting', async () => {
    const { cwd } = await starter()
    await Bun.write(join(cwd, 'src/pages/build.lock/index.html'), '<p>Preserve this route</p>')
    report(cwd, 0, 'check')
    const target = join(cwd, root, 'build.lock')
    const page = join(target, 'index.html')
    const before = await readFile(page)
    await utimes(target, new Date(0), new Date(0))
    const state = join(cwd, '.snz')
    await lockedPreview(cwd, async () => {
      await Bun.sleep(80)
      await rename(state, state + '-held')
      await symlink(join(cwd, root), state)
    })
    expect(await readFile(page)).toEqual(before)
    expect(await readFile(state + '-held/build.lock/pid', 'utf8')).toBe(String(process.pid))
  })
}

test('packed preview refuses to reclaim a replacement lock while waiting', async () => {
  const { cwd } = await starter()
  const lock = join(cwd, '.snz/build.lock')
  await lockedPreview(cwd, async () => {
    await Bun.sleep(80)
    const replacement = lock + '-replacement'
    await Bun.write(join(replacement, 'pid'), '2147483647')
    await utimes(replacement, new Date(0), new Date(0))
    renameSync(lock, lock + '-held')
    renameSync(replacement, lock)
  })
  expect(await readFile(join(lock, 'pid'), 'utf8')).toBe('2147483647')
})

test('packed check preserves unexpected files in an abandoned lock', async () => {
  const { cwd } = await starter()
  const lock = join(cwd, '.snz/build.lock')
  await Bun.write(join(lock, 'index.html'), 'keep')
  await utimes(lock, new Date(0), new Date(0))
  expect(report(cwd, 1, 'check', '--fix', '--dry-run')).toMatchObject({ fixes: [] })
  expect(await readFile(join(lock, 'index.html'), 'utf8')).toBe('keep')
})

for (const target of [file, 'dist/index.html']) {
  test('packed preview refuses a catalog link to ' + target + ' created during the lock wait', async () => {
    const { cwd } = await starter()
    const path = join(cwd, target)
    if (target !== file) await Bun.write(path, 'published')
    const before = await readFile(path)
    await lockedPreview(cwd, () => link(path, join(cwd, '.snz/components-catalog.md')))
    expect(await readFile(path)).toEqual(before)
  })
}

test('packed repair accepts HTML without components but rejects a linked component directory', async () => {
  const { cwd, page } = await starter()
  const components = join(cwd, 'src/components')
  await rename(components, components + '-real')
  const shell = join(cwd, 'src/shell.html')
  await Bun.write(shell, (await readFile(shell, 'utf8')).replace(/<(Header|Footer) \/>/g, ''))
  const html = "<p title='PRIVATE'>Plain HTML</p>"
  await Bun.write(page, html)
  await Bun.write(join(cwd, 'src/pages/404.html'), html)
  report(cwd, 0, 'check')
  for (const flags of [['--dry-run'], []])
    expect(report(cwd, 0, 'check', '--fix', ...flags)).toMatchObject({ fixes: [] })
  expect(await readFile(page, 'utf8')).toBe(html)
  await Bun.write(page, call)
  expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
  await symlink(components + '-real', components)
  expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
  expect(await readFile(page, 'utf8')).toBe(call)
})

test('packed preview refuses stale evidence while waiting for the build lock', async () => {
  const { cwd, page } = await starter()
  await Bun.write(page, call)
  const changed = call + '\n<p>New work</p>'
  await lockedPreview(cwd, async () => {
    await Bun.write(page, changed)
  })
  expect(await readFile(page, 'utf8')).toBe(changed)
  expect(run(cwd, 'check', '--fix').stdout).toContain('Applied ' + file + ':1:13')
  expect(await readFile(page, 'utf8')).toBe(changed.replaceAll("'", '"'))
})

async function loader(cwd: string, source: string) {
  for (const [name, text] of Object.entries({
    'content/collections.json':
      '[{"name":"cases","path":"content/cases","route":"cases/{slug}","template":"case.html","loader":true}]',
    'src/collections/cases.ts': source,
    'content/cases/one.yaml': 'title: Case',
    'src/templates/case.html': '<p>{{title}}</p>{{body}}',
  }))
    await Bun.write(join(cwd, name), text)
}

const catalog = '.snz/components-catalog.md'

function expectSafeRefusal(result: unknown) {
  expect(JSON.stringify(result)).not.toMatch(/sttc (?:build|check)/)
  expect(result).toMatchObject({
    errors: [{ message: expect.stringMatching(/unsafe|changed/i), hint: expect.stringMatching(inspection) }],
  })
}

function stagePaths(dryRun: boolean) {
  const prefix = dryRun ? '.sttc-preview-' : 'dist.__next-'
  return `const stage = fs.readdirSync('.').find(name => name.startsWith('${prefix}'))
    const output = ${dryRun ? "stage + '/output'" : 'stage'}
    const cache = ${dryRun ? "stage + '/cache'" : "'node_modules/.cache/sttc'"}`
}

async function launchSite(source: string, valid = true) {
  const { cwd, page } = await starter()
  const published = join(cwd, 'dist/index.html')
  await Bun.write(published, 'published')
  const home = (await readFile(page, 'utf8')).replace('title="STTC"', 'title="Launch home"')
  await Bun.write(page, home)
  await Bun.write(
    join(cwd, 'src/site.json'),
    JSON.stringify({
      name: 'Launch Site',
      url: 'https://launch.example.org',
      description: 'Launch-ready fixture for component quote repair.',
      image: '/assets/og.webp',
    }),
  )
  if (valid) {
    const og = join(cwd, 'src/images/og.png')
    await Bun.write(og, await new Bun.Image(og).resize(1200, 630, { fit: 'fill' }).png().bytes())
  }
  await loader(cwd, source)
  await Bun.write(
    join(cwd, 'src/templates/case.html'),
    '<head><SEO title="Case record" description="Details of the selected case record." /></head><h1>{{title}}</h1>{{body}}',
  )
  return { cwd, page, home, published }
}

test('packed launch validates unchanged loaders in preview, apply and ordinary check', async () => {
  const { cwd, page, home, published } = await launchSite('export default ()=>({})')
  await Bun.write(join(cwd, catalog), 'stale')
  expect(report(cwd, 0, 'check', '--fix', '--launch', '--dry-run')).toMatchObject({ dryRun: true, fixes: [] })
  expect(await readFile(published, 'utf8')).toBe('published')
  expect(await readFile(join(cwd, catalog), 'utf8')).toStartWith('# Component catalog')
  await Bun.write(page, home.replace('id="hero"', "id='hero'"))
  expect(report(cwd, 0, 'check', '--fix', '--launch')).toMatchObject({ dryRun: false, fixes: [{ file }, { file }] })
  expect(await readFile(page, 'utf8')).toBe(home)
  expect(await readFile(published, 'utf8')).toContain('id="hero"')
  expect(report(cwd, 0, 'check', '--launch')).not.toHaveProperty('fixes')
  expect((await readdir(cwd)).filter((name) => /^(?:\.sttc-preview-|dist\.__next-)/.test(name))).toEqual([])
})

for (const dryRun of [true, false]) {
  const mode = dryRun ? 'preview' : 'apply'
  const args = ['check', '--fix', ...(dryRun ? ['--dry-run'] : [])]

  for (const dest of [catalog, 'dist/assets/held.html']) {
    test(`packed ${mode} preserves a page moved into ${dest} by a loader`, async () => {
      const { cwd, page } = await starter()
      const home = await readFile(page, 'utf8')
      if (!dryRun) await Bun.write(page, home.replace('id="hero"', "id='hero'"))
      await Bun.write(join(cwd, 'dist/assets/old'), 'published')
      await loader(
        cwd,
        `import {renameSync} from 'fs'
        export default ()=>{renameSync('${file}','${dest}');return {}}`,
      )
      const result = run(cwd, ...args, '--json')
      expect(await readFile(join(cwd, dest), 'utf8')).toBe(home)
      expect(await readFile(join(cwd, 'dist/assets/old'), 'utf8')).toBe('published')
      expect(result.code).toBe(1)
      const value: unknown = JSON.parse(result.stdout)
      expectSafeRefusal(value)
      expect(value).toMatchObject({ dryRun, fixes: dryRun ? [] : [{ file }, { file }] })
      expect(await readdir(join(cwd, '.snz'))).not.toContain('build.lock')
      await rename(join(cwd, dest), page)
      await loader(cwd, 'export default ()=>({})')
      expect(report(cwd, 0, ...args)).toMatchObject({ fixes: [] })
      expect(await readFile(page, 'utf8')).toBe(home)
    })
  }

  for (const target of ['output', 'cache', 'assets', 'catalog', 'publication']) {
    test(`packed ${mode} refuses changes to ${target} during launch validation`, async () => {
      // Keep the placeholder OG for the failure case so cleanup also runs on a failed launch report.
      const { cwd, page, home, published } = await launchSite(
        `import * as fs from 'fs'
        export default ()=>{
          ${stagePaths(dryRun)}
          if (!fs.existsSync(output+'/index.html')) return {}
          const dest = {
            output:output+'/unexpected.html', cache:cache+'/og.json', assets:output+'/assets',
            catalog:'.snz/components-catalog.md', publication:'dist/assets'
          }.${target}
          fs.writeFileSync('late',dest)
          if ('${target}'==='assets' || '${target}'==='publication') {
            fs.renameSync(dest,'original')
            fs.renameSync('replacement',dest)
            if ('${target}'==='assets') throw new Error('PRIVATE')
            return {}
          }
          if ('${target}'!=='output') fs.unlinkSync(dest)
          fs.linkSync('${file}',dest)
          return {}
        }`,
        target !== 'assets',
      )
      if (!dryRun) await Bun.write(page, home.replace('id="hero"', "id='hero'"))
      const directory = target === 'assets' || target === 'publication'
      if (directory) await Bun.write(join(cwd, 'replacement/keep'), 'sentinel')
      if (target === 'publication') await Bun.write(join(cwd, 'dist/assets/old'), 'old')
      const result = report(cwd, 1, ...args, '--launch')
      const dest = join(cwd, await readFile(join(cwd, 'late'), 'utf8'))
      expect(await readFile(page, 'utf8')).toBe(home)
      expect(await readFile(published, 'utf8')).toBe('published')
      expect(await readdir(join(cwd, '.snz'))).not.toContain('build.lock')
      if (directory) expect(await readFile(join(dest, 'keep'), 'utf8')).toBe('sentinel')
      else expect((await lstat(dest)).ino).toBe((await stat(page)).ino)
      expectSafeRefusal(result)
      expect(result).toMatchObject({ dryRun, fixes: dryRun ? [] : [{ file }, { file }] })
      if (target === 'cache') {
        await Bun.write(join(cwd, 'src/collections/cases.ts'), 'export default ()=>({})')
        await unlink(dest)
        expect(report(cwd, 0, ...args, '--launch')).toMatchObject({ dryRun, fixes: [] })
        expect(await readFile(page, 'utf8')).toBe(home)
        expect(await readFile(published, 'utf8')).toContain(dryRun ? 'published' : 'id="hero"')
      }
    })
  }

  test(`packed ${mode} requires inspection before recovery from a linked image sidecar`, async () => {
    const { cwd, page } = await starter()
    const before = await readFile(page)
    const sidecar = join(cwd, 'node_modules/.cache/sttc/og.json')
    await mkdir(join(cwd, 'node_modules/.cache/sttc'), { recursive: true })
    await symlink('../../../' + file, sidecar)
    const result = report(cwd, 1, ...args)
    expectSafeRefusal(result)
    expect(result).toMatchObject({ dryRun, fixes: [] })
    const text = run(cwd, ...args)
    expect(text.code).toBe(1)
    expect(text.stderr).toMatch(inspection)
    expect(text.stderr).toContain('node_modules/.cache/sttc/')
    expect(text.stderr).not.toContain(cwd)
    expect(text.stderr).not.toMatch(/sttc (?:build|check)/)
    expect(await readFile(page)).toEqual(before)
    expect((await lstat(sidecar)).isSymbolicLink()).toBe(true)
    await unlink(sidecar)
    expect(report(cwd, 0, ...args)).toMatchObject({ fixes: [] })
    expect(await readFile(page)).toEqual(before)
  })

  test(`packed ${mode} redacts warning details without directing users to another build`, async () => {
    const { cwd } = await starter()
    await unlink(join(cwd, 'src/images/og.png'))
    const result = report(cwd, 0, ...args)
    const text = run(cwd, ...args)
    expect(text.code).toBe(0)
    expect(text.stderr).toMatch(inspection)
    expect(text.stderr + JSON.stringify(result)).not.toContain(cwd)
    expect(text.stderr + JSON.stringify(result)).not.toMatch(/sttc (?:build|check)/)
    expect(result).toMatchObject({ warnings: [{ code: 'WARNING', message: expect.stringMatching(inspection) }] })
  })

  for (const target of [file, 'dist/index.html']) {
    for (const destination of ['output', 'cache', 'catalog']) {
      test(`packed ${mode} refuses a loader link to ${target} inside ${destination}`, async () => {
        const { cwd, page } = await starter()
        const published = join(cwd, 'dist/index.html')
        await Bun.write(published, 'published')
        const broken = "<Section id='hero' label='PRIVATE'>Text</Section>"
        if (!dryRun) await Bun.write(page, broken)
        const expected = dryRun ? await readFile(page, 'utf8') : broken.replaceAll("'", '"')
        if (destination === 'cache') {
          // A nondefault encode option forces the first pass to plan images before writing them.
          await Bun.write(join(cwd, 'src/components/Picture.html'), '<Image src="hero" max="640" alt="hello" />')
          await copyFile(join(cwd, 'src/images/og.png'), join(cwd, 'src/images/hero.png'))
        }
        await loader(
          cwd,
          `import * as fs from 'fs'
          export default ()=>{
            ${stagePaths(dryRun)}
            const dest = {output: output+'/index.html', cache: cache+'/og.json', catalog: '${catalog}'}.${destination}
            fs.mkdirSync(dest.slice(0,dest.lastIndexOf('/')),{recursive:true})
            if (!fs.existsSync(dest)) {
              fs.linkSync('${target}',dest)
              fs.writeFileSync('linked',dest)
            }
            return {}
          }`,
        )
        const result = report(cwd, 1, 'check', '--fix', dryRun ? '--dry-run' : '--launch')
        expectSafeRefusal(result)
        const linked = await readFile(join(cwd, 'linked'), 'utf8')
        expect((await lstat(join(cwd, linked))).ino).toBe((await stat(join(cwd, target))).ino)
        expect(await readFile(page, 'utf8')).toBe(expected)
        expect(await readFile(published, 'utf8')).toBe('published')
        expect(await readdir(join(cwd, '.snz'))).not.toContain('build.lock')
        expect(result).toMatchObject({
          dryRun,
          fixes: dryRun ? [] : [{ file }, { file }, { file }, { file }],
        })
        if (destination === 'cache' && target === file) {
          await loader(cwd, 'export default ()=>({})')
          await unlink(join(cwd, linked))
          expect(report(cwd, 0, 'check', '--fix', '--dry-run')).toMatchObject({ fixes: [] })
          expect(await readFile(page, 'utf8')).toBe(expected)
          expect(await readFile(published, 'utf8')).toBe('published')
        }
      })
    }
  }

  for (const part of ['output', 'assets', 'cache']) {
    test(`packed ${mode} preserves a replacement ${part} on loader failure`, async () => {
      const { cwd } = await starter()
      await loader(
        cwd,
        `import * as fs from 'fs'
        export default ()=>{
          ${stagePaths(dryRun)}
          const path = ${part === 'assets' ? "output + '/assets'" : part}
          fs.renameSync(path,'held')
          fs.mkdirSync(path)
          fs.writeFileSync(path+'/keep','replacement')
          fs.writeFileSync('replaced',path)
          throw new Error('Interrupted')
        }`,
      )
      expect(report(cwd, 1, 'check', '--fix', ...(dryRun ? ['--dry-run'] : []))).toMatchObject({ fixes: [] })
      const path = await readFile(join(cwd, 'replaced'), 'utf8')
      expect(await readFile(join(cwd, path, 'keep'), 'utf8')).toBe('replacement')
      expect(await readdir(join(cwd, '.snz'))).not.toContain('build.lock')
    })
  }
}

test('packed apply leaves an unrelated backup directory intact on first publication', async () => {
  const { cwd } = await starter()
  await loader(
    cwd,
    `import * as fs from 'fs'
    export default ()=>{
      const now = Date.now()
      Date.now = ()=>now
      const dir = 'dist.__prev-'+process.pid+'-'+now
      fs.mkdirSync(dir)
      fs.renameSync('keep',dir+'/keep')
      fs.writeFileSync('moved',dir)
      return {}
    }`,
  )
  await Bun.write(join(cwd, 'keep'), 'sentinel')
  expect(report(cwd, 0, 'check', '--fix')).toMatchObject({ fixes: [] })
  const dir = await readFile(join(cwd, 'moved'), 'utf8')
  expect(await readFile(join(cwd, dir, 'keep'), 'utf8')).toBe('sentinel')
})

test('packed repair refuses to publish over a directory replaced by a loader', async () => {
  const { cwd } = await starter()
  await Bun.write(join(cwd, 'dist/index.html'), 'published')
  await loader(
    cwd,
    `import * as fs from 'fs'
    export default ()=>{
      fs.renameSync('dist','held')
      fs.mkdirSync('dist')
      fs.writeFileSync('dist/keep','replacement')
      return {}
    }`,
  )
  expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
  expect(await readFile(join(cwd, 'dist/keep'), 'utf8')).toBe('replacement')
  expect(await readFile(join(cwd, 'held/index.html'), 'utf8')).toBe('published')
})

test('packed repair permits a second image pass with unchanged stage and cache', async () => {
  const { cwd } = await starter()
  await Bun.write(join(cwd, 'src/components/Picture.html'), '<Image src="hero" max="640" alt="hello" />')
  await copyFile(join(cwd, 'src/images/og.png'), join(cwd, 'src/images/hero.png'))
  await loader(cwd, 'export default ()=>({})')
  for (const flags of [['--dry-run'], []]) {
    expect(report(cwd, 0, 'check', '--fix', '--profile', ...flags)).toMatchObject({
      fixes: [],
      profile: { timings: { 'image-plan': expect.any(Number) } },
    })
    expect((await readdir(cwd)).filter((name) => /^(?:\.sttc-preview-|dist\.__next-)/.test(name))).toEqual([])
  }
  expect(await readdir(join(cwd, 'dist/assets/images'))).toContain('hero.webp')
})

test('packed apply refuses a catalog symlink created by a loader before publishing', async () => {
  const { cwd, page } = await starter()
  const before = await readFile(page)
  await loader(
    cwd,
    `import {symlinkSync} from 'fs'
    export default ()=>{symlinkSync('../${file}','${catalog}');return {}}`,
  )
  expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
  expect(await readFile(page)).toEqual(before)
  expect((await lstat(join(cwd, catalog))).isSymbolicLink()).toBe(true)
  expect(await readdir(cwd)).not.toContain('dist')
})

test('packed check replaces a stale catalog and leaves a current one alone', async () => {
  const { cwd } = await starter()
  const path = join(cwd, catalog)
  await Bun.write(path, 'stale')
  const previous = await open(path, 'r')
  try {
    report(cwd, 0, 'check')
    expect(await previous.readFile('utf8')).toBe('stale')
  } finally {
    await previous.close()
  }
  expect(await readFile(path, 'utf8')).toStartWith('# Component catalog')
  await utimes(path, new Date(0), new Date(0))
  report(cwd, 0, 'check')
  expect((await stat(path)).mtimeMs).toBe(0)
})

test('packed preview checks a fresh stage without publishing or reusing the image cache', async () => {
  const { cwd } = await starter()
  const cache = join(cwd, 'node_modules/.cache/sttc/og.json')
  const published = join(cwd, 'dist/assets/og.webp')
  await Bun.write(cache, 'untrusted')
  await Bun.write(published, 'existing')
  const value = report(cwd, 0, 'check', '--fix', '--dry-run', '--profile')
  expect(value).toMatchObject({ fixes: [], profile: { timings: { check: expect.any(Number) } } })
  expect(value).not.toHaveProperty('profile.timings.publish')
  expect(await readFile(cache, 'utf8')).toBe('untrusted')
  expect(await readFile(published, 'utf8')).toBe('existing')
  expect(await readdir(join(cwd, 'dist'))).toEqual(['assets'])
  expect((await readdir(cwd)).some((name) => name.startsWith('.sttc-preview-'))).toBe(false)
})

for (const target of ['.', 'src/pages', 'replacement']) {
  test('packed preview preserves a stage replaced with ' + target, async () => {
    const { cwd } = await starter()
    const authored = join(cwd, 'src/pages/dist/index.html')
    const published = join(cwd, 'dist/index.html')
    await Bun.write(authored, '<p>Authored route</p>')
    await Bun.write(published, 'Published route')
    await Bun.write(join(cwd, 'dist/keep'), 'Unrelated')
    await loader(
      cwd,
      `import {readdirSync,renameSync,symlinkSync,mkdirSync,writeFileSync} from 'fs'
      export default ()=>{
        const stage=readdirSync('.').find(name=>name.startsWith('.sttc-preview-'))
        renameSync(stage,'saved-stage')
        const target=${JSON.stringify(target)}
        if (target==='replacement') {
          mkdirSync(stage)
          writeFileSync(stage+'/keep','Replacement')
          throw new Error('Interrupted')
        }
        symlinkSync(target,stage)
        return {}
      }`,
    )
    expect(report(cwd, 1, 'check', '--fix', '--dry-run')).toMatchObject({ fixes: [] })
    expect(await readFile(authored, 'utf8')).toBe('<p>Authored route</p>')
    expect(await readFile(published, 'utf8')).toBe('Published route')
    expect(await readFile(join(cwd, 'dist/keep'), 'utf8')).toBe('Unrelated')
    const stage = (await readdir(cwd)).find((name) => name.startsWith('.sttc-preview-'))
    if (!stage) throw new Error('Replacement was removed')
    if (target === 'replacement') expect(await readFile(join(cwd, stage, 'keep'), 'utf8')).toBe('Replacement')
    else expect((await lstat(join(cwd, stage))).isSymbolicLink()).toBe(true)
    expect(await readdir(join(cwd, '.snz'))).not.toContain('build.lock')
  })
}

test('packed preview leaves a replacement lock intact on release', async () => {
  const { cwd } = await starter()
  await loader(
    cwd,
    `import {renameSync,mkdirSync,writeFileSync} from 'fs'
    export default ()=>{
      const lock='.snz/build.lock'
      renameSync(lock,lock+'-held')
      mkdirSync(lock)
      writeFileSync(lock+'/pid',String(process.pid))
      return {}
    }`,
  )
  expect(report(cwd, 1, 'check', '--fix', '--dry-run')).toMatchObject({ fixes: [] })
  const lock = join(cwd, '.snz/build.lock')
  expect(await readFile(join(lock, 'pid'), 'utf8')).toBe(await readFile(lock + '-held/pid', 'utf8'))
})

test('packed preview isolates trusted loader stdout and refuses nonregular inputs', async () => {
  const { cwd, page } = await starter()
  await loader(cwd, 'export default ()=>{console.log("PRIVATE");return {}}')
  expect(report(cwd, 0, 'check', '--fix', '--dry-run')).toMatchObject({ fixes: [] })
  await unlink(page)
  const server = Bun.listen({ unix: page, socket: { data() {} } })
  try {
    expect(report(cwd, 1, 'check', '--fix')).toMatchObject({ fixes: [] })
    expect((await stat(page)).isSocket()).toBe(true)
  } finally {
    server.stop()
  }
})
