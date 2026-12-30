import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { writeFile } from 'fs/promises'
import { dirname, join, sep } from 'path'
import { copyAssetsTo } from './assets'
import { runChecks } from './check'
import { prepareComponents } from './components'
import { writeComponentsReadme } from './docs'
import { processOgImage, pruneStaleImages, sourceOgImagePath } from './images'
import type { BuildContext } from './build-context'
import { bundleComponentCss, bundleProjectCss } from './extract-css'
import { writeAppJs, writeRouterJs } from './extract-js'
import { outputRootStamp, outputStamp, type Snapshot } from './incremental'
import { sourceAppFile, sourceRouterFile, sourceStylesDir, sourceStylesFile } from './paths'
import { loadSiteConfig } from './site-config'
import { buildYear } from './source-files'
import { GENERATOR_VERSION } from './version'

// Use the exact source already read by the composer. Only stylesheet saves need to
// reopen the pages. A missing, extra or linked page invalidates the proof.
export function pageInput(path: string, source: string) {
  return Bun.CryptoHasher.hash('sha256', JSON.stringify([path, source]), 'hex')
}

export function pageDigest(pages: string[]) {
  return Bun.CryptoHasher.hash('sha256', pages.sort().join(''), 'hex')
}

// Hash the renderer's own writes, including paths. A stage may already have been
// edited by the time checks finish. Only this aggregate travels over dev IPC.
export function styleOutputs(dir: string) {
  const files: string[] = []
  function record(path: string, bytes: string | Buffer) {
    const hash = new Bun.CryptoHasher('sha256')
    files.push(
      hash
        .update(JSON.stringify(path.slice(dir.length + 1)))
        .update(bytes)
        .digest('hex'),
    )
  }
  return {
    record,
    write(path: string, contents: string) {
      record(path, contents)
      return writeFile(path, contents)
    },
    writeSync(path: string, contents: string) {
      record(path, contents)
      writeFileSync(path, contents)
    },
    digest: () => pageDigest(files),
  }
}

// Static sites only. Include hidden data and reject links, CMS inputs and image planning.
export function styleInputs({ rootDir, srcDir }: BuildContext, verifyPages = false) {
  try {
    if (['.pages.yml', 'content', 'media'].some((name) => lstatSync(join(rootDir, name), { throwIfNoEntry: false })))
      return
    const hash = new Bun.CryptoHasher('sha256').update(JSON.stringify(GENERATOR_VERSION))
    // Compare identity and ctime only across a build. Persisting them across saves
    // would reject editors that replace styles.css by renaming a temporary file.
    const revisions: string[] = []
    const pages: string[] = []
    let remaining = 8 * 1024 * 1024
    function visit(path: string, rel: string) {
      const entry = lstatSync(path, { bigint: true })
      if (rel === '/pages' && !verifyPages) return
      const page = rel === '/pages' || rel.startsWith('/pages/')
      if (!page) {
        hash.update(JSON.stringify(rel))
        revisions.push([entry.dev, entry.ino, entry.ctimeNs].join(':'))
      }
      if (entry.isDirectory()) {
        for (const name of readdirSync(path).sort()) visit(join(path, name), rel + '/' + name)
      } else {
        if (!entry.isFile() || entry.nlink !== 1n) throw new Error('Unsupported input')
        // The dedicated OG image never participates in responsive image planning.
        if (rel.startsWith('/images/') && rel !== '/images/.gitkeep' && rel !== '/images/og.png')
          throw new Error('Image planning required')
        if (rel === '/styles.css' || (rel.startsWith('/styles/') && rel.endsWith('.css'))) return
        remaining -= Number(entry.size)
        if (remaining < 0) throw new Error('Large source tree')
        if (page) pages.push(pageInput('src' + rel, readFileSync(path, 'utf8')))
        else hash.update(JSON.stringify([Number(entry.size)])).update(readFileSync(path))
      }
    }
    visit(srcDir, '')
    return { digest: hash.digest('hex') + (verifyPages ? pageDigest(pages) : ''), revisions }
  } catch {
    return
  }
}

export async function stageStyles(
  context: BuildContext,
  staged: BuildContext,
  snapshot: Snapshot,
  checkLock: () => void,
) {
  const { rootDir, distDir } = context
  const stage = staged.distDir
  const prior = snapshot.styles
  if (!prior || snapshot.year !== buildYear()) return
  const inputs = styleInputs(context, true)
  if (inputs?.digest !== prior.inputs) return
  const site = await loadSiteConfig(context.siteFile)
  const rootStamp = outputRootStamp(distDir)
  if (site.runtime === 'none' || outputStamp(distDir)() !== snapshot.output) return
  const cache = join(rootDir, 'node_modules/.cache/sttc')
  const warnings: string[] = []
  await pruneStaleImages(join(stage, 'assets/images'), join(cache, 'images'), [])
  const og = sourceOgImagePath(rootDir)
  if (existsSync(og)) {
    mkdirSync(join(stage, 'assets'), { recursive: true })
    for (const name of ['og.png', 'og.webp']) copyFileSync(join(distDir, 'assets', name), join(stage, 'assets', name))
  }
  await processOgImage(og, join(stage, 'assets'), cache, {
    warn: (message) => warnings.push(message),
    log: () => {},
  })
  if (!(await copyAssetsTo(rootDir, stage, { scroll: site.scroll ?? 'lenis' }))) return
  const css = join(stage, 'assets/css')
  const bundle = await bundleProjectCss(sourceStylesFile(rootDir), sourceStylesDir(rootDir), css)
  if (!bundle || !Bun.deepEquals(bundle.fontPreloads, prior.fontPreloads)) return
  // Remove reserved copies before restoring the verified component bundle.
  await bundleComponentCss([], css)
  const { templates, schemas } = await prepareComponents(context.componentsDir, rootDir)
  checkLock()
  await writeComponentsReadme(rootDir, templates, schemas)
  const js = join(stage, 'assets/js')
  await writeAppJs(await sourceAppFile(rootDir), js, snapshot.scripts)
  await writeRouterJs(sourceRouterFile(), js)
  const names = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()
  if (!Bun.deepEquals(names(js), names(join(distDir, 'assets/js')))) return
  // Only the generated head link may change. Leave identical URLs in authored text alone.
  const old = '<link rel="stylesheet" href="/assets/css/' + prior.filename + '">'
  const next = old.replace(prior.filename, bundle.filename)
  function replace(html: string) {
    if (html.split(old).length !== 2 || html.indexOf(old) > html.indexOf('</head>')) throw new Error('Ambiguous link')
    return html.replace(old, next)
  }
  const shell = replace(snapshot.shell)
  const previous = styleOutputs(distDir)
  const nextOutputs = styleOutputs(stage)
  const routes = []
  for (const path of names(distDir)) {
    const source = join(distDir, path)
    const target = join(stage, path)
    const entry = lstatSync(source)
    if (entry.isDirectory()) continue
    if (!entry.isFile() || entry.nlink !== 1) return
    if (path === join('assets/css', prior.filename)) continue
    if (path.startsWith('assets' + sep)) {
      if (existsSync(target)) {
        if (!readFileSync(source).equals(readFileSync(target))) return
        continue
      }
      if (!/^assets\/css\/(components\.[a-f0-9]{8}\.css|routes\/.*\.css)$/.test(path)) return
    }
    const bytes = readFileSync(source)
    previous.record(source, bytes)
    mkdirSync(dirname(target), { recursive: true })
    if (path.endsWith('.html')) {
      nextOutputs.writeSync(target, replace(bytes.toString()))
      if (path !== '404.html')
        routes.push(path === 'index.html' ? 'index' : path.slice(0, -'/index.html'.length).split(sep).join('/'))
      continue
    }
    nextOutputs.record(target, bytes)
    writeFileSync(target, bytes)
  }
  if (
    previous.digest() !== prior.reused ||
    outputStamp(distDir)() !== snapshot.output ||
    outputRootStamp(distDir) !== rootStamp ||
    !Bun.deepEquals(inputs, styleInputs(context, true))
  )
    return
  // Recompose on errors so link diagnostics retain their original source frames.
  const report = await runChecks({ context: staged, validatedBuildInputs: true })
  if (report.errors.length) return
  return {
    report,
    warnings,
    routes,
    snapshot: { ...snapshot, shell, styles: { ...bundle, inputs: prior.inputs, reused: nextOutputs.digest() } },
  }
}
