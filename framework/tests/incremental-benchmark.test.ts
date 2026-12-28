import { expect, test } from 'bun:test'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { compare, rooms, site } from '../benchmarks/incremental/site'
import { build } from '../benchmarks/performance/process'

test('clean comparison catches stale aggregate, child breadcrumb and missing or extra paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sttc-parity-'))
  const repo = resolve(import.meta.dir, '../..')
  const dist = join(root, 'dist')
  const clean = join(root, 'fresh')
  const child = 'rooms/1/index.html'
  try {
    await site(root, 4)
    await build(root, repo, [])
    await cp(join(root, 'src'), join(clean, 'src'), { recursive: true })
    await writeFile(join(clean, 'src/pages/rooms.html'), rooms('Suites', 'Revised'))
    await build(clean, repo, [])
    const reference = join(clean, 'dist')
    const old = join(root, 'old')
    await cp(dist, old, { recursive: true })
    await cp(reference, dist, { recursive: true })
    expect(compare(dist, reference)).toBeGreaterThan(4)
    for (const path of ['llms-full.txt', child]) {
      const current = join(dist, path)
      const content = await Bun.file(current).text()
      if (path === child) {
        expect(content).toContain('BreadcrumbList')
        expect(content).toContain('Suites')
      } else expect(content).toContain('Revised')
      await cp(join(old, path), current)
      expect(() => compare(dist, reference)).toThrow('stale output: ' + path)
      await writeFile(current, content)
    }
    await writeFile(join(dist, 'extra'), '')
    expect(() => compare(dist, reference)).toThrow('output paths differ')
    expect(() => compare(reference, dist)).toThrow('output paths differ')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 15000)
