import { readdir } from 'fs/promises'
import { join } from 'path'
import type { CollectionLoader } from '../types/collections'
import { collectionIndex, collectionLoader, readRecord } from './collections/loader'
import { loadContentCollections } from './content'
import { fmString, normalizeSource } from './markdown'
import { exists } from './paths'

// ContentRoute.data is flattened for discovery. Observe the loader results before that conversion.
export async function editorData(root: string) {
  const templates = new Map<string, Record<string, unknown>[]>()
  const draftSiteTemplates = new Set<string>()
  const register = collectionIndex(() => {})
  const pending = []
  const posts = []
  for (const collection of await loadContentCollections(root)) {
    const { name, path, template } = collection
    const dir = join(root, path)
    if (!(await exists(dir))) continue
    const files = (await readdir(dir))
      .filter((f) => f.endsWith('.md') || (collection.loader && /\.(?:ya?ml|json)$/.test(f)))
      .sort()
    let loader: CollectionLoader | undefined
    for (const filename of files) {
      const file = path + '/' + filename
      const raw = normalizeSource(await Bun.file(join(root, file)).text())
      const { data } = readRecord(raw, file)
      const draft = ['true', '1'].includes(fmString(data, 'draft'))
      if (draft && !process.env.SNZ_DEV) {
        if (Object.hasOwn(data, 'site')) draftSiteTemplates.add('src/templates/' + template)
        continue
      }
      if (collection.loader) loader ??= await collectionLoader(join(root, 'src'), name)
      const basename = data.slug === undefined ? filename.replace(/\.[^.]+$/, '') : fmString(data, 'slug')
      const load = loader ? register(name + '/' + basename, { file, raw, data, name, loader }) : () => data
      pending.push({ template, name, basename, draft, load })
    }
  }
  // Resolve only after registering every target, including forward references.
  for (const { template, name, basename, draft, load } of pending) {
    const data = load()
    const file = 'src/templates/' + template
    const rows = templates.get(file) ?? []
    rows.push({ ...data, title: '', description: '', slug: '', basename, collection: name, body: '', tagsHtml: '' })
    templates.set(file, rows)
    if (name === 'posts' && !draft) {
      const flat = Object.fromEntries(Object.keys(data).map((key) => [key, '']))
      posts.push({ ...flat, slug: '', path: '', tags: [''] })
    }
  }
  for (const [file, key] of [
    ['posts-index.html', 'title'],
    ['tags.html', 'tag'],
  ]) {
    const path = 'src/templates/' + file
    const rows = templates.get(path) ?? []
    rows.push({ [key]: '', path: '', items: '', posts })
    templates.set(path, rows)
  }
  return { templates, draftSiteTemplates }
}
