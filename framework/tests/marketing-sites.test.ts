import { expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { briefs } from '../benchmarks/marketing/briefs'
import { audit, preview } from '../benchmarks/marketing/sites/run'

test('reference preview serves only built files and the agreed host redirect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-preview-'))
  const server = preview(join(dir, 'dist'))
  try {
    await Bun.write(join(dir, 'dist/offer/index.html'), 'offer')
    await Bun.write(join(dir, 'src/index.html'), 'private')
    const origin = server.url.origin
    expect(server.hostname).toBe('127.0.0.1')
    const redirect = await fetch(origin + '/old/', { redirect: 'manual' })
    expect(redirect.status).toBe(308)
    expect(redirect.headers.get('location')).toBe('/offer/')
    expect(await (await fetch(origin + '/offer/')).text()).toBe('offer')
    for (const path of ['/', '/src/', '/%2e%2e/src/', '/sitemap.xml']) {
      expect((await fetch(origin + path)).status).toBe(404)
    }
    expect((await fetch(origin + '/lead', { method: 'POST' })).status).toBe(405)
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true })
  }
})

test('source audit rejects stale titles and unrelated changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-audit-'))
  try {
    for (const brief of Object.values(briefs)) {
      const write = (phase: string, title: string) =>
        Bun.write(join(dir, phase, 'src/data/copy.json'), JSON.stringify({ title }, null, 2))
      await write('before', brief.before)
      await write('after', brief.before)
      expect(() => audit(dir, brief)).toThrow()
      await write('after', brief.after)
      expect(audit(dir, brief)).toContain(brief.after)
      await Bun.write(join(dir, 'after/extra'), brief.brand)
      expect(() => audit(dir, brief)).toThrow()
      await rm(join(dir, 'after/extra'))
    }
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('source audit checks binary bytes, empty files, entry types and modes independent of Git prefixes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-tree-'))
  try {
    const brief = briefs.tide
    for (const phase of ['before', 'after']) {
      await Bun.write(
        join(dir, phase, 'src/data/copy.json'),
        JSON.stringify({ title: phase === 'before' ? brief.before : brief.after }, null, 2),
      )
    }
    const patch = audit(dir, brief)
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: dir }).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', 'config', '--local', 'diff.noprefix', 'true'], { cwd: dir }).exitCode).toBe(0)
    expect(audit(dir, brief)).toBe(patch)
    const after = join(dir, 'after/asset')
    const before = join(dir, 'before/asset')
    await Bun.write(after, '')
    expect(() => audit(dir, brief)).toThrow()
    await Bun.write(after, new Uint8Array([0, 1]))
    expect(() => audit(dir, brief)).toThrow()
    await Bun.write(before, new Uint8Array([0, 2]))
    expect(() => audit(dir, brief)).toThrow()
    await Bun.write(before, new Uint8Array([0, 1]))
    expect(audit(dir, brief)).toContain(brief.after)
    await chmod(after, 0o755)
    expect(() => audit(dir, brief)).toThrow()
    await rm(after)
    await mkdir(after)
    expect(() => audit(dir, brief)).toThrow()
  } finally {
    await rm(dir, { recursive: true })
  }
})
