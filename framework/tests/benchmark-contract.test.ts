import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createFixture, validateFixture } from '../benchmarks/bench'
import { build } from '../build/index'

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempProject() {
  const dir = await mkdtemp(join(tmpdir(), 'snz-benchmark-'))
  tempDirs.push(dir)
  return dir
}

describe('benchmark fixture contracts', () => {
  test('generates deterministic route and component workloads', async () => {
    const dir = await tempProject()
    await createFixture(dir, 'routes', 10)

    expect(await Bun.file(join(dir, 'src/pages/index.html')).text()).toContain('<h1>Page 0</h1>')
    expect(await Bun.file(join(dir, 'src/pages/page-0009.html')).exists()).toBe(true)
    expect((await Bun.file(join(dir, 'src/pages/page-0001.html')).text()).match(/<Card /g)).toHaveLength(8)
  })

  test('rejects an edit missing from either the page or its Markdown', async () => {
    const dir = await tempProject()
    await createFixture(dir, 'routes', 1)
    const page = join(dir, 'src/pages/index.html')
    const edit = 'Benchmark edit 42'
    await writeFile(page, (await Bun.file(page).text()) + `<p>${edit}</p>`)
    await build({ rootDir: dir })
    await validateFixture(dir, 'routes', 1, edit)
    for (const file of ['index.html', 'routes/index.md', 'index.md']) {
      const path = join(dir, 'dist', file)
      const actual = await Bun.file(path).text()
      await writeFile(path, actual.replace(edit, 'stale'))
      await expect(validateFixture(dir, 'routes', 1, edit)).rejects.toThrow('missing edit')
      await writeFile(path, actual)
    }
  })

  test('rejects a missing or mis-sized responsive image', async () => {
    const dir = await tempProject()
    await createFixture(dir, 'images', 1)
    await build({ rootDir: dir })
    await validateFixture(dir, 'images', 1)
    const images = join(dir, 'dist/assets/images')
    await Bun.write(join(images, 'm0-320.webp'), Bun.file(join(images, 'm0.webp')))
    await expect(validateFixture(dir, 'images', 1)).rejects.toThrow('invalid image')
    await rm(join(images, 'm0-320.webp'))
    await expect(validateFixture(dir, 'images', 1)).rejects.toThrow('image output inventory mismatch')
  })

  test('rejects incomplete route output even when the manifest is complete', async () => {
    const dir = await tempProject()
    await createFixture(dir, 'routes', 2)
    await mkdir(join(dir, 'dist', 'routes'), { recursive: true })
    await writeFile(
      join(dir, 'dist', 'site.manifest.json'),
      JSON.stringify({ routes: [{ slug: 'index' }, { slug: 'page-0001' }] }),
    )
    await writeFile(join(dir, 'dist', 'index.html'), '<h1>Page 0</h1>')
    for (const slug of ['index', 'page-0001']) {
      await writeFile(join(dir, 'dist', 'routes', `${slug}.json`), '{}')
      await writeFile(join(dir, 'dist', 'routes', `${slug}.md`), '# Page\n')
    }

    await expect(validateFixture(dir, 'routes', 2)).rejects.toThrow('public route inventory mismatch')
  })

  test('rejects same-sized media output with the wrong bytes', async () => {
    const dir = await tempProject()
    await createFixture(dir, 'media', 2)
    await mkdir(join(dir, 'dist', 'routes'), { recursive: true })
    await mkdir(join(dir, 'dist', 'assets', 'files'), { recursive: true })
    await writeFile(join(dir, 'dist', 'site.manifest.json'), JSON.stringify({ routes: [{ slug: 'index' }] }))
    await writeFile(join(dir, 'dist', 'index.html'), '<h1>Page 0</h1>')
    await writeFile(join(dir, 'dist', 'routes', 'index.json'), '{}')
    await writeFile(join(dir, 'dist', 'routes', 'index.md'), '# Page 0\n')
    await writeFile(join(dir, 'dist', 'assets', 'files', 'asset-0000.bin'), new Uint8Array(32 * 1024))
    await writeFile(join(dir, 'dist', 'assets', 'files', 'asset-0001.bin'), new Uint8Array(32 * 1024))

    await expect(validateFixture(dir, 'media', 2)).rejects.toThrow('invalid media output')
  })

  test('saves completed samples and the failed edit when a renderer leaves stale output', async () => {
    const dir = await tempProject()
    const bench = join(dir, 'framework/benchmarks/bench.ts')
    await Bun.write(bench, Bun.file(join(import.meta.dir, '../benchmarks/bench.ts')))
    const renderer = JSON.stringify(join(import.meta.dir, '../build/index.ts'))
    await Bun.write(
      join(dir, 'framework/build/index.ts'),
      `if (!(await Bun.file('dist/index.html').exists())) await (await import(${renderer})).build()`,
    )
    const run = Bun.spawnSync(
      [process.execPath, bench, 'internal', '--mode', 'route-edit', '--scale', '1', '--warmups', '1', '--samples', '1'],
      { cwd: dir },
    )
    expect(run.exitCode).toBe(1)
    const [result] = await readdir(join(dir, '.snz/benchmarks/results'))
    if (!result) throw new Error('missing benchmark evidence')
    expect(run.stderr.toString()).toContain(result)
    expect(await Bun.file(join(dir, '.snz/benchmarks/results', result)).json()).toMatchObject({
      environment: { bun: Bun.version, executable: process.execPath },
      records: [{ iteration: 0, warmup: true }],
      failure: { iteration: 1, message: 'missing edit in index.html' },
    })
  })

  test('keeps category execution dry until peer installation is approved', async () => {
    const source = await Bun.file(join(import.meta.dir, '..', 'benchmarks', 'bench.ts')).text()
    expect(source).toContain("status: 'dry-run-only'")
    expect(source).not.toContain('bun add')
    expect(source).not.toContain('bun install')
  })
})
