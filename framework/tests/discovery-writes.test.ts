import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'fs'
import * as fs from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { writeDiscovery } from '../build/discovery'

function write(stage: string) {
  return writeDiscovery(stage, {
    site: { name: 'Test', description: 'Studio', url: 'https://example.com' },
    componentSchemas: new Map(),
    contentByslug: new Map(),
    routes: [],
  })
}

test('a blocked manifest leaves a complete full index and graph before rejection', async () => {
  const stage = await fs.mkdtemp(join(tmpdir(), 'sttc-discovery-'))
  try {
    const path = join(stage, 'site.manifest.json')
    await fs.mkdir(path)
    await expect(write(stage)).rejects.toMatchObject({ code: 'EISDIR', path })
    expect(readFileSync(join(stage, 'llms-full.txt'), 'utf8')).toEqual(readFileSync(join(stage, 'llms.txt'), 'utf8'))
    expect(JSON.parse(readFileSync(join(stage, 'site.jsonld'), 'utf8'))).toHaveProperty('@graph')
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
})

for (const last of ['llms-full.txt', 'site.jsonld']) {
  test('waits for ' + last + ' and preserves the earlier manifest error', async () => {
    const manifestError = new Error('blocked manifest')
    let finished = false
    const writer = spyOn(fs, 'writeFile').mockImplementation(async (path) => {
      if (path === join('stage', 'site.manifest.json')) throw manifestError
      if (path !== join('stage', last)) return
      await new Promise<void>((resolve) => setImmediate(resolve))
      finished = true
      throw new Error('later failure')
    })
    try {
      await expect(write('stage')).rejects.toBe(manifestError)
      expect(finished).toBe(true)
    } finally {
      writer.mockRestore()
    }
  })
}
