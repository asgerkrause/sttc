import { readdir, rm, writeFile } from 'fs/promises'
import { basename, join } from 'path'
import { BuildError } from './errors'
import { assetHash } from './hash'

export async function writeAppBundles(outputs: Bun.BuildArtifact[], dir: string) {
  const entry = outputs.find((file) => file.kind === 'entry-point' && file.path.endsWith('.js'))
  if (!entry) throw new BuildError('Missing browser app entry')
  const files = new Map<string, Bun.BuildArtifact>()
  for (const file of outputs) {
    if (file.kind === 'chunk' && file.path.endsWith('.js')) files.set(basename(file.path), file)
  }

  // Bun hashes staging paths. Number chunks in import order instead, keeping
  // distinct modules distinct even when their minified bodies match.
  const ref = /"\.\/(app-chunk\.[a-z0-9]+\.js)"/g
  const ids = new Map<string, number>()
  const queue = [entry]
  const graph: { code: string; imports: number[]; hash: string }[] = []
  for (const file of queue) {
    const code = await file.text()
    const imports: number[] = []
    const normalized = code.replace(ref, (original, name: string) => {
      const chunk = files.get(name)
      if (!chunk) return original
      const id = ids.get(name) ?? queue.length
      if (!ids.has(name)) {
        ids.set(name, id)
        queue.push(chunk)
      }
      imports.push(id)
      return JSON.stringify('./chunk-' + id)
    })
    graph.push({ code, imports, hash: assetHash(normalized) })
  }

  // Include all reachable code, including cycles, in each immutable URL.
  const names = graph.map((_, id) => {
    if (id === 0) return ''
    const reachable = new Set([id])
    const hashes: string[] = []
    for (const key of reachable) {
      hashes.push(key + ':' + graph[key].hash)
      for (const dependency of graph[key].imports) reachable.add(dependency)
    }
    return `app-chunk.${assetHash(hashes.join(','))}.js`
  })
  function rewrite(code: string) {
    return code.replace(ref, (original, name: string) => {
      const id = ids.get(name)
      return id === undefined ? original : JSON.stringify('./' + names[id])
    })
  }
  for (let id = 1; id < graph.length; id++) {
    await writeFile(join(dir, names[id]), rewrite(graph[id].code))
  }
  const app = rewrite(graph[0].code)
  const filename = `app.${assetHash(app)}.js`
  await writeFile(join(dir, filename), app)
  const keep = new Set([filename, ...names.slice(1)])
  for (const name of await readdir(dir)) {
    if (/^(?:app(?:\.[a-f0-9]+)?|app-chunk\.[a-f0-9]{8})\.js$/i.test(name) && !keep.has(name)) {
      await rm(join(dir, name), { force: true })
    }
  }
  return filename
}
