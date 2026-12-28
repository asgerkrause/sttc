import { lstatSync, readlinkSync, realpathSync, watch } from 'fs'
import { lstat, readdir, stat } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { spawn } from 'bun'
import { loadContentCollections } from './build/content'
import { findDistFile, requestPath } from './build/dist-file'
import { configuredImageRoots, type ImageSourceRoot } from './build/images'
import { slugFromPageRel } from './build/source-files'
import { isAssetPath } from './runtime/lib/paths.js'

const packageRoot = import.meta.dir
const root = realpathSync(process.cwd())
const src = join(root, 'src')
const dist = join(root, 'dist')
const preferredPort = Number(process.env.PORT ?? 3000)
const hostname = process.env.HOST ?? '127.0.0.1'

let buildId = ''
let ready = false // The URL is printed only once every watcher runs.
let checking = false
let changedWhileChecking = false
const DEBOUNCE_MS = 50
// Watch events get lost while a watcher starts and when a directory is replaced, so files are also compared at this pace.
const RESCAN_MS = 1000

// SSE clients listening for build events
const sseClients = new Set<ReadableStreamDefaultController>()

function broadcast(event: string, data: unknown = {}) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const c of sseClients) {
    try {
      c.enqueue(payload)
    } catch {}
  }
}

function pageEdit(files: Map<string, string>) {
  if (files.size !== builtFrom.size) return false
  const edits: string[] = []
  for (const [file, stamp] of files) {
    if (builtFrom.get(file) === stamp) continue
    if (!builtFrom.has(file) || !file.startsWith(join(src, 'pages') + sep) || !file.endsWith('.html')) return false
    edits.push(relative(root, file).split(sep).join('/'))
  }
  return edits
}

let snapshot = ''
let publishing: Promise<void> | undefined
function remember(message: unknown) {
  if (typeof message === 'string') snapshot = message
}

// A fresh child owns the lock. Only page edits may stage during the editor's save window.
function preparePage() {
  const ready = Promise.withResolvers<boolean>()
  const proc = spawn(['bun', import.meta.path, '--stage-page'], {
    cwd: root,
    stdin: 'pipe',
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, SNZ_DEV: '1' },
    ipc: (message: unknown) => {
      if (message === 'ready') ready.resolve(true)
      else remember(message)
    },
  })
  return { proc, ready: Promise.race([ready.promise, proc.exited.then(() => false)]) }
}

// A prepared process has never built the project. One JSON line starts staging.
// A second message allows publication. EOF cancels either wait, including on server exit.
let nextPage: ReturnType<typeof preparePage> | undefined

function distInode() {
  return lstatSync(dist, { throwIfNoEntry: false })?.ino
}

async function runBuild(current?: () => Promise<boolean>, source?: string) {
  const previous = snapshot
  snapshot = ''
  const pending = nextPage
  nextPage = undefined
  let pageRoot: number | undefined
  let code: number
  if (current) {
    const { proc, ready } =
      pending && pending.proc.exitCode === null && !pending.proc.signalCode ? pending : preparePage()
    const request = source && previous ? `{"source":${JSON.stringify(source)},"snapshot":${previous}}` : 'null'
    proc.stdin.write(request + '\n')
    await proc.stdin.flush()
    const gate = Promise.withResolvers<void>()
    if (await ready) {
      if (!(await current())) {
        proc.stdin.end()
        await proc.exited
        return false
      }
      // A full build swaps dist. Only a validated incremental publication keeps the directory.
      if (source && previous) pageRoot = distInode()
      publishing = gate.promise
      proc.stdin.write('p')
    }
    proc.stdin.end()
    code = await proc.exited
    // A killed publisher may have replaced only part of the output. Repair it under
    // the same request gate before exposing any of those files.
    if (publishing && code !== 0 && !(await Bun.file(join(dist, '__build-error.html')).exists())) {
      try {
        return await runBuild()
      } finally {
        gate.resolve()
        publishing = undefined
      }
    }
    gate.resolve()
    publishing = undefined
    if (code === 0) nextPage = preparePage()
  } else {
    pending?.proc.stdin.end()
    code = await spawn(['bun', join(packageRoot, 'build', 'index.ts'), '--dev-snapshot'], {
      cwd: root,
      ipc: remember,
      stdout: 'inherit',
      stderr: 'inherit',
      env: { ...process.env, SNZ_DEV: '1' },
    }).exited
  }
  const from = buildId
  const incremental = snapshot && pageRoot && pageRoot === distInode()
  buildId = crypto.randomUUID()
  if (code !== 0) {
    snapshot = ''
    console.error('Build failed')
    broadcast('build-error')
  } else {
    const slug = incremental && source ? slugFromPageRel(source.slice('src/pages/'.length)) : undefined
    broadcast('reload', slug ? { from, build: buildId, slug } : {})
  }
  return true
}

/** The source files as they were just before the last build started. */
let builtFrom = new Map<string, string>()
let checkTimer: ReturnType<typeof setTimeout> | undefined
let previousIdleScanMs = 0
let retryAt = Infinity
let nextCheck = 0
let settleAt = 0

/** Build when a source file differs from the last build. Watch events only make this run sooner. */
async function check(): Promise<void> {
  checking = true
  changedWhileChecking = false
  const started = performance.now()
  const { files, roots } = await scanSources()
  const scanMs = performance.now() - started
  const changed = !Bun.deepEquals(files, builtFrom)
  const build = changed || performance.now() >= retryAt
  const early = settleAt
  settleAt = 0
  if (build) {
    const page = changed && pageEdit(files)
    // Mixed edits and renames need a normal scan after the editor finishes writing.
    if (!page && early) {
      await Bun.sleep(Math.max(0, early - performance.now()))
      return check()
    }
    builtFrom = files
    const folders = folderStamps(files, roots)
    async function current() {
      const remaining = early - performance.now()
      if (remaining > 0) await Bun.sleep(remaining)
      const latest = await scanSources()
      return Bun.deepEquals(files, latest.files) && Bun.deepEquals(folders, folderStamps(latest.files, latest.roots))
    }

    // Only the early attempt can be discarded. The normal retry must make progress under continuous saves.
    const single = page && page.length === 1 && retryAt === Infinity ? page[0] : undefined
    const published = await runBuild((page && early) || single ? current : undefined, single)
    retryAt = published ? Infinity : 0
    // A folder move needs one prompt retry. Repeated editor temp files also change directory timestamps.
    if (!Bun.deepEquals(folders, folderStamps(files, roots))) retryAt = changed ? 0 : performance.now() + RESCAN_MS
  }
  checking = false
  // Target 1% idle work on large sites without letting one slow scan hide an edit for minutes.
  const busy = build || changedWhileChecking
  const idleDelay = Math.max(RESCAN_MS, Math.min(previousIdleScanMs, scanMs) * 100)
  previousIdleScanMs = busy ? 0 : scanMs
  scheduleCheck(busy ? DEBOUNCE_MS : Math.min(idleDelay, retryAt - performance.now()))
}

function scheduleCheck(delay: number) {
  clearTimeout(checkTimer)
  nextCheck = performance.now() + delay
  checkTimer = setTimeout(check, delay)
}

function onWatch(_event: string, filename: string | null) {
  if (filename && shouldIgnoreWatch(filename)) return
  if (!checking && retryAt === Infinity && !settleAt && filename?.endsWith('.html')) {
    settleAt = performance.now() + DEBOUNCE_MS
    scheduleCheck(1)
    return
  }
  if (checking) changedWhileChecking = true
  // Later events must not keep pushing an already scheduled scan into the future.
  else if (nextCheck > performance.now() + DEBOUNCE_MS) scheduleCheck(DEBOUNCE_MS)
}

function shouldIgnoreWatch(filename: string) {
  const base = basename(filename)
  if (base.startsWith('.') && base !== '.pages.yml') return true
  return isBuildOutput(base)
}

function isBuildOutput(base: string) {
  return base === 'dist' || base.startsWith('dist.__') || base === '__build-error.html' || base === '.snz'
}

const HMR_CLIENT = String.raw`
(() => {
  if (window.__snzHmr) return; window.__snzHmr = true
  const client = document.currentScript
  const url = location.href
  let reloading = false
  let updating = false
  const reload = () => {
    if (reloading) return
    reloading = true
    location.reload()
  }

  // Keep the served tree separate from live state. Never treat a runtime mutation as an edit.
  async function published(build) {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    if (!response.ok || response.redirected) return
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html')
    const scripts = doc.querySelectorAll('script[src="/__snz/hmr.js"]')
    if (scripts.length === 1 && scripts[0].dataset.build === build) return doc
  }

  function eligible() {
    if (!document.documentElement.dataset.snzRoute || document.querySelectorAll('main').length !== 1) return false
    if (document.querySelector('[data-snz-component], [contenteditable], template, noscript, iframe, base, [is]')) return false
    for (const element of document.querySelectorAll('*')) {
      if (element.localName.includes('-') || element.getAttributeNames().some(name => /^on/i.test(name))) return false
    }
    for (const script of document.scripts) {
      if (script === client || script.type === 'application/ld+json') continue
      if (script.type !== 'module' || !/^\/assets\/js\/router\.[a-f0-9]+\.js$/.test(script.getAttribute('src'))) return false
    }

    return true
  }

  function patch(before, after, build) {
    if (!before || !after || !before.isEqualNode(document) || location.href !== url) return false
    // Try one substitution on the detached copy, then require equality of the entire document.
    const tree = doc => doc.createTreeWalker(doc.querySelector('body > main'), NodeFilter.SHOW_TEXT)
    const old = tree(before), fresh = tree(after), live = tree(document)
    while (old.nextNode() && fresh.nextNode() && live.nextNode()) {
      const node = live.currentNode
      const value = fresh.currentNode.data
      if (node.data === value) continue
      if (!node.parentElement.matches('p, h1, h2, h3, h4, h5, h6, span, strong, em, li, blockquote, figcaption')) return false
      if (node.parentElement.closest('svg, math, button, select, textarea, output')) return false
      old.currentNode.data = value
      before.querySelector('script[src="/__snz/hmr.js"]').dataset.build = build
      if (!before.isEqualNode(after)) return false

      const { anchorNode, anchorOffset, focusNode, focusOffset } = getSelection()
      const x = scrollX, y = scrollY
      node.data = value
      if (anchorNode === node || focusNode === node) {
        const clamp = (target, offset) => target === node ? Math.min(value.length, offset) : offset
        getSelection().setBaseAndExtent(anchorNode, clamp(anchorNode, anchorOffset), focusNode, clamp(focusNode, focusOffset))
      }
      scrollTo({ left: x, top: y, behavior: 'instant' })
      return true
    }
    return false
  }

  function connect(previous) {
    const es = new EventSource('/__snz/events?build=' + client.dataset.build)
    es.addEventListener('build-error', reload)
    es.addEventListener('reload', async event => {
      try {
        const { from, build, slug } = JSON.parse(event.data)
        if (!previous || updating || from !== client.dataset.build || !build || reloading) return reload()
        if (document.documentElement.dataset.snzRoute !== slug) return reload()
        updating = true
        const [before, after] = await Promise.all([previous, published(build)])
        if (reloading || !patch(before, after, build)) return reload()
        client.dataset.build = build
        updating = false
        // Reconnect on the applied generation. A missed publication gets an immediate reload.
        es.close()
        connect(after)
      } catch {
        reload()
      }
    })
  }
  connect(eligible() && published(client.dataset.build).catch(() => undefined))
})()
`

async function handleRequest(req: Request) {
  const path = requestPath(req)

  // SSE event stream
  if (path === '/__snz/events') {
    const requestedBuild = new URL(req.url).searchParams.get('build')
    let client: ReadableStreamDefaultController | undefined
    const stream = new ReadableStream({
      start(controller) {
        client = controller
        sseClients.add(controller)
        // Catch a completed rebuild between serving this tab its HTML and (re)connecting.
        const event = requestedBuild && requestedBuild !== buildId ? 'reload' : 'hello'
        controller.enqueue(`event: ${event}\ndata: {}\n\n`)
      },
      cancel() {
        if (client) sseClients.delete(client)
      },
    })
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  }

  // HMR client script
  if (path === '/__snz/hmr.js') {
    return new Response(HMR_CLIENT, { headers: { 'Content-Type': 'text/javascript' } })
  }

  // If the most recent build failed, serve the error banner for all HTML requests.
  if (publishing) await publishing
  const requestedBuild = buildId // Capture before reading files across a possible rebuild.
  const errorPage = Bun.file(join(dist, '__build-error.html'))
  const found = await findDistFile(dist, path)
  const wantsHtml = found ? found.path.endsWith('.html') : !isAssetPath(path)
  if (wantsHtml && (await errorPage.exists())) return htmlResponse(await errorPage.text(), requestedBuild, 500)
  if (found) return wantsHtml ? htmlResponse(await found.file.text(), requestedBuild) : new Response(found.file)

  if (isAssetPath(path)) return new Response('Not found', { status: 404 })

  // Until the first build lands there is no site to serve; show a waiting page that polls.
  if (!(await Bun.file(join(dist, 'index.html')).exists())) {
    return new Response(waitingPage(), {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '1' },
    })
  }
  const notFound = Bun.file(join(dist, '404', 'index.html'))
  if (await notFound.exists()) return htmlResponse(await notFound.text(), requestedBuild, 404)
  return new Response('Not found', { status: 404 })
}

/** Every HTML response carries the HMR client so a rebuild reloads the tab, error page included. */
function htmlResponse(html: string, requestedBuild: string, status = 200) {
  const withHmr = html.replace(
    '</body>',
    `<script src="/__snz/hmr.js" data-build="${requestedBuild}" defer></script></body>`,
  )
  return new Response(withHmr, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

async function startServer() {
  for (let port = preferredPort; port < preferredPort + 20; port++) {
    try {
      return Bun.serve({ hostname, port, fetch: handleRequest, idleTimeout: 255 })
    } catch (err) {
      const code = typeof err === 'object' && err && 'code' in err ? String(err.code) : ''
      const message = err instanceof Error ? err.message : String(err)
      if (code !== 'EADDRINUSE' && !message.includes('EADDRINUSE')) throw err
    }
  }
  throw new Error(`No available port found from ${preferredPort} to ${preferredPort + 19}`)
}

function waitingPage() {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="UTF-8"><title>Building…</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; min-height: 100dvh; display: grid; place-items: center;
  font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
  background: #0a0a0a; color: #fafafa; }
.box { text-align: center; opacity: .8; }
.dot { display: inline-block; width: .5em; height: .5em; border-radius: 50%; background: currentColor;
  margin-right: .5em; animation: pulse 1.2s ease-in-out infinite; vertical-align: middle; }
@keyframes pulse { 0%,100% { opacity: .25 } 50% { opacity: 1 } }
button { margin-top: 1.5rem; padding: .5rem 1rem; background: transparent;
  border: 1px solid currentColor; border-radius: .25rem; color: inherit; font: inherit; cursor: pointer; }
</style>
</head>
<body>
<div class="box">
  <div><span class="dot"></span>Waiting for first build…</div>
  <button onclick="location.reload()">Retry</button>
</div>
<script>
// Poll for index.html — once it appears, reload once. SSE 'reload' from rapid rebuilds
// is intentionally NOT subscribed here to avoid a reload loop when something else is wrong.
let done = false
async function poll() {
  if (done) return
  try {
    const r = await fetch('/', { method: 'HEAD', cache: 'no-store' })
    if (r.ok) { done = true; location.reload(); return }
  } catch {}
  setTimeout(poll, 750)
}
poll()
</script>
</body></html>`
}

const watchers = new Map<string, { id: string; required: boolean; watcher: ReturnType<typeof watch> }>()
const failedWatches = new Set<string>()

function closeWatcher(path: string) {
  const current = watchers.get(path)
  watchers.delete(path)
  current?.watcher.close()
}

function watchFailed(path: string, error: unknown) {
  if (failedWatches.has(path)) return
  failedWatches.add(path)
  console.error(`watch failed for ${path}: ${error instanceof Error ? error.message : String(error)}`)
  if (ready) return console.error('Edits there rebuild on the next scan. Large projects can take longer.')
  console.error('Dev stopped, because it would miss edits there. Fix the path or the system watch limit, then restart.')
  process.exit(1)
}

/** Recheck the target without yielding before opening or listing it. */
function resolveNow(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return ''
  }
}

/** Optional paths were resolved during discovery. Skip one if a link has taken its place. */
async function watchTree(path: string, recursive: boolean, required = true) {
  // A watcher stays on the directory it opened, so a replaced directory needs a new one.
  const found = await stat(path).then(
    (entry) => (entry.isDirectory() ? `${entry.dev}:${entry.ino}:${entry.birthtimeMs}` : ''),
    () => '',
  )
  const real = resolveNow(path)
  const moved = !required && real !== path
  const id = moved ? '' : found
  if (watchers.has(path) && watchers.get(path)?.id !== id) closeWatcher(path)
  if (!watchers.has(path) && (id || required)) {
    try {
      const watcher = watch(path, { recursive }, onWatch)
      watchers.set(path, { id, required, watcher })
      watcher.on('close', () => {
        if (watchers.get(path)?.watcher === watcher) watchers.delete(path)
      })
      watcher.on('error', (error) => {
        if (watchers.get(path)?.watcher === watcher) closeWatcher(path)
        watchFailed(path, error)
      })
    } catch (error) {
      watchFailed(path, error)
    }
  }
  return moved ? [] : fileStamps(real, recursive)
}

// A package may supply both modules and images from its own dist. Never follow our output or cache.
function isSourceFolder(path: string) {
  if (!path.startsWith(root + sep)) return false
  const parts = relative(root, path).split(sep)
  if (parts.includes('.git') || isBuildOutput(parts[0])) return false
  return parts[0] !== 'node_modules' || (parts.length > 1 && parts[1] !== '.cache')
}

/** List a resolved directory, unless a link has taken its place since. */
async function fileStamps(dir: string, recursive: boolean, seen = new Set<string>()): Promise<[string, string][]> {
  if (!dir || seen.has(dir) || resolveNow(dir) !== dir) return []
  seen.add(dir)
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const stamps = await Promise.all(
    entries.map(async (entry): Promise<[string, string][]> => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        return recursive && entry.name !== '.git' && entry.name !== 'node_modules' ? fileStamps(path, true, seen) : []
      }
      const environment = dir === root && /^\.env(?:\.(?:development|production|test))?(?:\.local)?$/.test(entry.name)
      if (!environment && shouldIgnoreWatch(entry.name)) return []
      // `sttc dev > dev.log` in the project root must not rebuild on its own output.
      if (dir === root && /\.(log|out)$/.test(entry.name)) return []
      const file = await stat(path).catch(() => null)
      if (!environment && entry.isSymbolicLink() && file?.isDirectory()) {
        const target = resolveNow(path)
        if (!isSourceFolder(target)) return []
        // A module link can switch between two directories whose files are already tracked.
        const linked = recursive ? await fileStamps(target, true, seen) : []
        return [[path, target], ...linked]
      }
      return file?.isFile() ? [[path, `${file.ino}:${file.ctimeMs}:${file.mtimeMs}:${file.size}`]] : []
    }),
  )
  const files = stamps.flat()
  // Record a listed external directory as its own target so we never walk its parents.
  if (files.length && dir !== root && !dir.startsWith(root + sep)) files.push([dir, dir])
  return files
}

// A configured folder may not exist yet. Its nearest existing parent can already be a link.
function mediaTarget(path: string) {
  for (let dir = path; dir.startsWith(root + sep); dir = dirname(dir)) {
    const real = resolveNow(dir)
    if (real) return join(real, relative(dir, path))
  }
  return path
}

// A directory can disappear and return while a child builds, leaving every file stamp unchanged.
function folderStamps(files: Map<string, string>, roots: ImageSourceRoot[]) {
  const folders = new Set<string>()
  function add(path: string) {
    for (; !folders.has(path) && isSourceFolder(path); path = dirname(path)) folders.add(path)
  }
  // For an outside source, stop at the project link instead of walking through its target.
  function addLink(path: string, target: string) {
    if (!isSourceFolder(target)) {
      while (isSourceFolder(path) && resolveNow(dirname(path)) !== dirname(path)) path = dirname(path)
    }
    add(path)
  }
  for (const [file, stamp] of files) {
    if (file === stamp) folders.add(file)
    else if (isAbsolute(stamp)) addLink(file, stamp)
    else add(dirname(file))
  }
  for (const { dir } of roots) {
    const target = mediaTarget(dir)
    if (!isSourceFolder(target)) continue
    add(dir)
    add(target)
  }

  const stamps = new Map<string, string>()
  for (const path of folders) {
    try {
      const entry = lstatSync(path)
      stamps.set(path, `${entry.ino}:${entry.ctimeMs}`)
      // Include intermediate links, even when their final target is unchanged.
      if (entry.isSymbolicLink() && isSourceFolder(path)) {
        addLink(resolve(dirname(path), readlinkSync(path)), resolveNow(path))
      }
    } catch {}
  }
  return stamps
}

/** Only ordinary sources can point outside the project. */
async function sourceFolders(files: Map<string, string>) {
  const roots = await configuredImageRoots(root).catch((error: unknown) => {
    // The build reports invalid media.input. Keep tracking the default directory while the config is broken.
    files.set('media.input', String(error))
    return [{ dir: join(src, 'images'), label: 'src/images' }]
  })
  const uploads = join(root, 'media')
  if ((await lstat(uploads).catch(() => null))?.isDirectory()) roots.push({ dir: uploads, label: 'media' })

  const dirs = new Set<string>()
  for (const { dir, label } of roots) {
    const real = resolveNow(dir)
    // Moving an empty directory back inside the project must clear the build error.
    files.set(label, real)
    if (!isSourceFolder(real)) continue
    if (label.split('/').some((part) => part.startsWith('.'))) {
      for (const [file, stamp] of await fileStamps(real, true)) files.set(file, stamp)
    } else dirs.add(real)
  }

  function sourceTarget(path: string) {
    if (roots.some(({ dir }) => dir === path)) return
    const real = resolveNow(path)
    // Following the project root or an ancestor would pick up every build.
    if (!real || real === root || root.startsWith(join(real, sep))) return
    if (real.startsWith(root + sep)) return isSourceFolder(real) ? real : undefined
    // A linked source outside the project can overlap a moved media folder through another path.
    for (const { dir } of roots) {
      if (dir.startsWith(path + sep)) return
      const media = mediaTarget(dir)
      if (media === real || media.startsWith(real + sep) || real.startsWith(media + sep)) return
    }
    files.set(path, real)
    return real
  }
  const content = sourceTarget(join(root, 'content'))
  if (content) dirs.add(content)
  for (const entry of await readdir(src, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === 'node_modules' || shouldIgnoreWatch(entry.name)) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const real = sourceTarget(join(src, entry.name))
    if (real) dirs.add(real)
  }
  // The content compiler also reads files directly in linked collections outside the project.
  for (const { path } of await loadContentCollections(root).catch(() => [])) {
    const dir = join(root, path)
    const real = sourceTarget(dir)
    if (real && real !== dir) for (const [file, stamp] of await fileStamps(real, false)) files.set(file, stamp)
  }
  return { dirs, roots }
}

async function scanSources() {
  const files = new Map<string, string>()
  const { dirs: optional, roots } = await sourceFolders(files)
  for (const [path, { required }] of watchers) if (!required && !optional.has(path)) closeWatcher(path)
  const trees = await Promise.all([
    watchTree(src, false), // root files plus creation/removal of managed source subdirectories
    watchTree(join(packageRoot, 'build'), true),
    watchTree(join(packageRoot, 'runtime'), true),
    watchTree(root, false), // .pages.yml plus creation/removal of content/ and media/
    ...[...optional].map((path) => watchTree(path, true, false)),
  ])
  for (const [path, stamp] of trees.flat()) files.set(path, stamp)
  return { files, roots }
}

if (process.argv[2] === '--stage-page') {
  const { runBuildCli } = await import('./build/index')
  const reader = Bun.stdin.stream().getReader()
  let permission: Promise<boolean> | undefined
  async function ask() {
    if (!process.send) return false
    process.send('ready')
    return !(await reader.read()).done
  }
  let request = ''
  const decoder = new TextDecoder()
  while (!request.endsWith('\n')) {
    const next = await reader.read()
    if (next.done) break
    request += decoder.decode(next.value, { stream: true })
  }
  if (request.endsWith('\n')) await runBuildCli('build', () => (permission ??= ask()), JSON.parse(request))
} else {
  await check()
  const server = await startServer()
  ready = true
  // Tools treat the URL as the ready signal, so it follows the watchers and the first build.
  console.log(`http://${server.hostname}:${server.port}`)
}
