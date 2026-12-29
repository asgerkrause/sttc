import { expect, test } from 'bun:test'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyEdit } from './replay'

test('both replay scans reject stale or missing output away from the visible paragraph', async () => {
  const root = await mkdtemp(join(tmpdir(), 'astro-parity-'))
  const clean = join(root, 'clean')
  const actual = join(root, 'actual')
  const files = [
    'rooms/index.html',
    'rooms/1/index.html',
    'rooms/index.md',
    'routes/rooms.md',
    'llms-full.txt',
    'index.html',
  ]
  try {
    for (const path of files) await Bun.write(join(clean, path), 'correct')
    await cp(clean, actual, { recursive: true })
    expect(await verifyEdit(actual, clean, async (publish) => publish())).toMatchObject({
      filesPerScan: files.length,
    })
    await expect(verifyEdit(actual, clean, async () => {})).rejects.toThrow('missing publication check')
    for (const path of [...files.slice(1), '.extra', 'missing']) {
      const file = join(actual, path === 'missing' ? 'index.html' : path)
      for (const boundary of ['reload', 'frame']) {
        await expect(
          verifyEdit(actual, clean, async (publish) => {
            if (boundary === 'frame') publish()
            if (path === 'missing') await rm(file)
            else await writeFile(file, 'stale')
            try {
              if (boundary === 'reload') publish()
            } finally {
              if (boundary === 'reload') await restore()
            }
          }),
        ).rejects.toThrow(path === '.extra' || path === 'missing' ? 'output paths differ' : 'stale output: ' + path)
        async function restore() {
          if (path === '.extra') await rm(file)
          else await writeFile(file, 'correct')
        }
        if (boundary === 'frame') await restore()
      }
    }
  } finally {
    await rm(root, { recursive: true })
  }
})
