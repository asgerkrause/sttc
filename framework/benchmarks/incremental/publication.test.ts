import { expect, test } from 'bun:test'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from '../performance/process'
import { compare, publicationCheck, rooms, site } from './site'

test('1,000 pages reject stale routes/rooms.md repaired 30 ms after publication', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sttc-repair-'))
  const repo = resolve(import.meta.dir, '../../..')
  const reference = join(root, 'reference')
  const actual = join(root, 'dist')
  const clean = join(reference, 'dist')
  try {
    await site(root, 1000)
    await site(reference, 1000)
    await writeFile(join(reference, 'src/pages/rooms.html'), rooms('Rooms', 'First 0'))
    await build(root, repo, [])
    await build(reference, repo, [])
    const check = publicationCheck(actual, clean)
    for (const path of ['llms-full.txt', 'rooms/index.html', 'rooms/index.md']) {
      await copyFile(join(clean, path), join(actual, path))
    }
    // A separate process can complete the repair while the synchronous scan runs.
    const repair = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
      import { copyFileSync } from 'node:fs'
      console.log('published')
      await Bun.sleep(30)
      copyFileSync('reference/dist/routes/rooms.md', 'dist/routes/rooms.md')
    `,
      ],
      { cwd: root, stdout: 'pipe' },
    )
    try {
      const event = await repair.stdout.getReader().read()
      expect(new TextDecoder().decode(event.value).trim()).toBe('published')
      expect(check).toThrow('stale output: routes/rooms.md')
    } finally {
      expect(await repair.exited).toBe(0)
    }
    expect(compare(actual, clean)).toBeGreaterThan(4000)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
