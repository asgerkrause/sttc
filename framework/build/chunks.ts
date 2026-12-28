import { readdir, rm, writeFile } from 'fs/promises'
import { basename, join } from 'path'
import { BuildError } from './errors'
import { assetHash } from './hash'

export async function writeAppBundles(outputs: Bun.BuildArtifact[], dir: string) {
  const entry = outputs.find((file) => file.kind === 'entry-point' && file.path.endsWith('.js'))
  if (!entry) throw new BuildError('Missing browser app entry')
  const chunks = outputs.filter((file) => file.kind === 'chunk' && file.path.endsWith('.js'))
  // Bun's graph hashes include transitive dependencies. Use hex for the immutable cache rule.
  const names = new Map(
    chunks.map((file) => {
      const name = basename(file.path)
      return [name, `app-chunk.${assetHash(name)}.js`]
    }),
  )
  async function code(file: Bun.BuildArtifact) {
    const text = await file.text()
    return text.replace(/"\.\/(app-chunk\.[a-z0-9]+\.js)"/g, (original, name: string) => {
      const target = names.get(name)
      return target ? `"./${target}"` : original
    })
  }
  for (const chunk of chunks) {
    const name = names.get(basename(chunk.path))
    if (name) await writeFile(join(dir, name), await code(chunk))
  }
  const app = await code(entry)
  const filename = `app.${assetHash(app)}.js`
  await writeFile(join(dir, filename), app)
  const keep = new Set([filename, ...names.values()])
  for (const name of await readdir(dir)) {
    if (/^(?:app(?:\.[a-f0-9]+)?|app-chunk\.[a-f0-9]{8})\.js$/i.test(name) && !keep.has(name)) {
      await rm(join(dir, name), { force: true })
    }
  }
  return filename
}
