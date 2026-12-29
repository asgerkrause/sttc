import { expect, test } from 'bun:test'
import { link, lstat, mkdir, readdir, readFile, rename, rm, symlink, unlink } from 'fs/promises'
import { dirname, join } from 'path'
import { processImages, processOgImage, pruneStaleImages } from '../build/images'
import { withSite, type Site } from './site'

const cache = 'node_modules/.cache/sttc'
const home = 'src/pages/index.html'
const next = '<h1>Unpublished edit</h1>'
const pixel = await Bun.file(join(import.meta.dir, '../../templates/default/src/images/og.png')).bytes()

async function publication(site: Site) {
  const dist = join(site.dir, 'dist')
  const bytes = new Map<string, Buffer>()
  for await (const path of new Bun.Glob('**/*').scan({ cwd: dist, onlyFiles: true, dot: true })) {
    bytes.set(path, await readFile(join(dist, path)))
  }
  return bytes
}

function run(site: Site, command: string) {
  return Bun.spawnSync([process.execPath, join(import.meta.dir, '../cli/sttc.ts'), command, '--json'], {
    cwd: site.dir,
    timeout: 5000,
  })
}

async function refused(site: Site, file: string) {
  const published = await publication(site)
  const entry = join(site.dir, file)
  const before = await lstat(entry)
  for (const command of ['check', 'build']) {
    const result = run(site, command)
    expect(await readFile(join(site.dir, home), 'utf8')).toBe(next)
    const after = await publication(site)
    expect(after.delete('__build-error.html')).toBe(true)
    expect(after).toEqual(published)
    expect((await lstat(entry)).ino).toBe(before.ino)
    expect(result.exitCode, result.stderr.toString()).toBe(1)
    const report: unknown = JSON.parse(result.stdout.toString())
    expect(report).toMatchObject({
      command,
      outcome: 'failure',
      errors: [{ code: 'BUILD_ERROR', file, hint: expect.stringMatching(/inspect.*link.*before/i) }],
    })
  }
  await rename(entry, join(site.dir, 'quarantined'))
  const retry = run(site, 'check')
  expect(retry.exitCode, retry.stdout.toString()).toBe(0)
  expect(await readFile(join(site.dir, home), 'utf8')).toBe(next)
  expect(await site.dist('index.html')).toContain('Unpublished edit')
  expect(await readdir(join(site.dir, 'dist'))).not.toContain('__build-error.html')
}

for (const name of ['og.json', 'images/hero.json', 'images/stale.json']) {
  for (const alias of [symlink, link]) {
    test(`build and check preserve the homepage and publication with a ${alias.name} at ${name}`, async () => {
      await withSite({ 'src/images/og.png': pixel, 'src/images/hero.png': pixel }, async (site) => {
        await site.build()
        await site.write({ [home]: next })
        const file = join(cache, name)
        const entry = join(site.dir, file)
        await rm(entry, { force: true })
        await alias(join(site.dir, home), entry)
        await refused(site, file)
      })
    })
  }
}

for (const dir of ['node_modules', 'node_modules/.cache', cache, cache + '/images']) {
  test(`build and check refuse pruning through linked ${dir} without image masters`, async () => {
    await withSite({}, async (site) => {
      await site.build()
      const entry = join(site.dir, dir)
      const target = join(site.dir, 'shared')
      const unrelated = join('shared', (cache + '/images').slice(dir.length), 'keep.json')
      await site.write({ [home]: next, [unrelated]: 'keep' })
      await mkdir(dirname(entry), { recursive: true })
      await symlink(target, entry, 'dir')
      await refused(site, dir)
      expect(await readFile(join(site.dir, unrelated), 'utf8')).toBe('keep')
    })
  })
}

test('a dangling cache parent cannot redirect creation of missing directories', async () => {
  await withSite({ 'src/images/og.png': pixel }, async (site) => {
    await site.build()
    await site.write({ [home]: next })
    const dir = join(site.dir, cache)
    await rm(dir, { recursive: true })
    await symlink(join(site.dir, 'missing'), dir, 'dir')
    await refused(site, cache)
    expect(await readdir(site.dir)).not.toContain('missing')
  })
})

test('a dangling OG sidecar is unsafe even after removing the master', async () => {
  await withSite({ 'src/images/og.png': pixel }, async (site) => {
    await site.build()
    await site.write({ [home]: next })
    await unlink(join(site.dir, 'src/images/og.png'))
    const file = cache + '/og.json'
    await unlink(join(site.dir, file))
    await symlink('missing', join(site.dir, file))
    await refused(site, file)
    expect(await readdir(join(site.dir, cache))).not.toContain('missing')
  })
})

test('a linked parent with no cache beneath it stays empty', async () => {
  await withSite({ 'src/images/hero.png': pixel }, async (site) => {
    await site.build()
    await site.write({ [home]: next })
    const dir = join(site.dir, 'node_modules/.cache')
    const target = join(site.dir, 'empty')
    await rename(dir, join(site.dir, 'old-cache'))
    await mkdir(target)
    await symlink(target, dir, 'dir')
    await refused(site, 'node_modules/.cache')
    expect(await readdir(target)).toEqual([])
  })
})

test('custom staging reuses valid sidecars and refuses a linked warm hit', async () => {
  await withSite({ 'src/images/hero.png': pixel, 'src/images/og.png': pixel }, async (site) => {
    // A system temporary directory can itself be a link above the project.
    await symlink('.', join(site.dir, 'tmp'), 'dir')
    const src = join(site.dir, 'src/images')
    const output = join(site.dir, 'tmp/.preview/output/assets')
    const root = join(site.dir, 'tmp/.preview/cache')
    const images = join(output, 'images')
    const sidecars = join(root, 'images')
    const logger = { log() {}, warn() {} }
    async function stage() {
      const meta = await processImages(src, images, sidecars, {}, logger)
      await pruneStaleImages(images, sidecars, Object.keys(meta))
      await processOgImage(join(src, 'og.png'), output, root, logger)
    }
    await stage()
    const og = join(root, 'og.json')
    const hero = join(sidecars, 'hero.json')
    const files = [og, hero]
    const stamps = () => Promise.all(files.map(async (path) => (await lstat(path, { bigint: true })).ctimeNs))
    const cold = await stamps()
    await stage()
    expect(await stamps()).toEqual(cold)
    expect(await readdir(site.dir)).not.toContain('node_modules')
    for (const path of files) {
      const alias = path + '.alias'
      await link(path, alias)
      await expect(stage()).rejects.toThrow('Unsafe image cache')
      await unlink(alias)
    }
    await rename(root, root + '-old')
    await symlink(root + '-old', root, 'dir')
    await expect(stage()).rejects.toThrow('Unsafe image cache')
  })
})

test('refuse nonregular entries and keep unrelated files during retry and stale removal', async () => {
  await withSite({ 'src/images/hero.png': pixel }, async (site) => {
    await site.build()
    const file = cache + '/images/hero.json'
    const path = join(site.dir, file)
    await unlink(path)
    await mkdir(path)
    await site.write({ [home]: next, [cache + '/images/keep.txt']: 'keep' })
    await refused(site, file)
    expect((await lstat(path)).isFile()).toBe(true)
    await unlink(join(site.dir, 'src/images/hero.png'))
    await site.build()
    expect(await readdir(dirname(path))).toEqual(['keep.txt'])
    expect(await readdir(join(site.dir, 'dist/assets/images'))).toEqual([])
  })
})
