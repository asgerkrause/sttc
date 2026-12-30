import { lstatSync, readlinkSync, realpathSync, watch } from 'fs'
import { lstat, readdir, stat } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { spawn } from 'bun'
import { loadContentCollections } from './build/content'
import { redirectResponse } from './build/redirects'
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

function styleEdit(files: Map<string, string>) {
  if (files.size !== builtFrom.size) return false
  for (const [file, stamp] of files) {
    if (builtFrom.get(file) === stamp) continue
    if (!builtFrom.has(file) || !file.endsWith('.css')) return false
    if (file !== join(src, 'styles.css') && !file.startsWith(join(src, 'styles') + sep)) return false
  }
  return true
}

// A full publish replaces every inode. Verify each tree against its own snapshot,
// then compare companion assets by name and content, including unhashed scripts.
async function styleAssets(state: string) {
  if (!state || !sseClients.size) return
  try {
    // Bound the extra tree walks and asset reads. Larger sites keep normal reloads.
    let entries = 0
    for (const _path of new Bun.Glob('**/*').scanSync({ cwd: dist, dot: true, onlyFiles: false })) {
      if (++entries > 1024) return
    }
    const { outputStamp, outputRootStamp } = await import('./build/incremental')
    const { output } = JSON.parse(state)
    const rootStamp = outputRootStamp(dist)
    if (outputStamp(dist)() !== output) return
    const assets = join(dist, 'assets')
    const companions = new Map<string, string>()
    let remaining = 8 * 1024 * 1024
    let href = ''
    for (const path of new Bun.Glob('**/*').scanSync({ cwd: assets, dot: true })) {
      const file = Bun.file(join(assets, path))
      const name = '/assets/' + path.split(sep).join('/')
      if (/^\/assets\/css\/styles\.[a-f0-9]{8}\.css$/.test(name)) {
        if (href) return
        href = name
        continue
      }
      remaining -= file.size
      if (remaining < 0) return
      const hash = new Bun.CryptoHasher('sha256')
      for await (const chunk of file.stream()) hash.update(chunk)
      companions.set(name, hash.digest('hex'))
    }
    if (href && outputStamp(dist)() === output && outputRootStamp(dist) === rootStamp) return { href, companions }
  } catch {
    // Missing or changing output can only force a normal reload.
  }
}

let snapshot = ''
let publishing: Promise<void> | undefined
let unreportedFailure = false

// Small edits often finish inside the editor window already. Each public page
// adds four files to the output scan, so reserve extra CPU for larger trees.
function shouldWarmRenderer() {
  if (!snapshot) return false
  const pages = join(src, 'pages') + sep
  let count = 0
  for (const file of builtFrom.keys()) {
    if (file.startsWith(pages) && file.endsWith('.html') && ++count >= 256) return true
  }
  return false
}

// A fresh child owns the lock. Only page edits may stage during the editor's save window.
function preparePage(warm = false) {
  const ready = Promise.withResolvers<boolean>()
  // A string commits this child's snapshot (empty disables reuse). False means a published
  // error page. Exit without either message leaves publication unconfirmed.
  const completed = Promise.withResolvers<string | false | undefined>()
  let fresh = ''
  let permitted = false
  const args = [process.execPath, import.meta.path, '--stage-page']
  if (warm) args.push('--warm-renderer')
  const proc = spawn(args, {
    cwd: root,
    stdin: 'pipe',
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, SNZ_DEV: '1' },
    ipc: (message: unknown) => {
      if (message === 'ready') ready.resolve(true)
      else if (!permitted) return
      else if (typeof message === 'string') fresh = message
      else if (message === true) completed.resolve(fresh)
      else if (message === false) completed.resolve(false)
    },
  })
  void proc.exited.then(() => {
    ready.resolve(false)
    completed.resolve(undefined)
  })
  async function send(input?: string) {
    permitted = input === 'p'
    try {
      if (input) await proc.stdin.write(input)
      if (input && !permitted) await proc.stdin.flush()
      else await proc.stdin.end()
    } catch {
      // The child can die between any two pipe operations. Settle via its exit,
      // including when it is still waiting for the rest of a failed write.
      if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL')
    }
  }
  return { proc, ready: ready.promise, completed: completed.promise, send }
}

// A prepared process has never built the project. One JSON line starts staging.
// A second message allows publication. EOF cancels either wait, including on server exit.
let nextPage: ReturnType<typeof preparePage> | undefined

function distInode() {
  return lstatSync(dist, { throwIfNoEntry: false })?.ino
}

async function runBuild(current?: () => Promise<boolean>, source?: string, stylesCurrent?: () => Promise<boolean>) {
  const previous = snapshot
  snapshot = ''
  const pending = nextPage
  nextPage = undefined
  const before = stylesCurrent && (await styleAssets(previous))
  let pageRoot: number | undefined
  let success = false
  if (current) {
    const { proc, ready, completed, send } =
      pending && pending.proc.exitCode === null && !pending.proc.signalCode ? pending : preparePage()
    const request = source && previous ? `{"source":${JSON.stringify(source)},"snapshot":${previous}}` : 'null'
    await send(request + '\n')
    if (await ready) {
      if (!(await current())) {
        await send()
        await proc.exited
        return false
      }
      // A full build swaps dist. Only a validated incremental publication keeps the directory.
      if (source && previous) pageRoot = distInode()
      const gate = Promise.withResolvers<void>()
      publishing = gate.promise
      try {
        await send('p')
        const result = await completed
        // Even exit(0) can follow a partial replacement. Keep requests gated through repair.
        if (result === undefined) return await runBuild()
        unreportedFailure = false
        if (result !== false) {
          snapshot = result
          success = true
        }
      } finally {
        gate.resolve()
        publishing = undefined
      }
    }
  } else {
    if (pending) await pending.send()
    let fresh = ''
    let confirmed: boolean | undefined
    const code = await spawn([process.execPath, join(packageRoot, 'build', 'index.ts'), '--dev-snapshot'], {
      cwd: root,
      ipc(message: unknown) {
        if (typeof message === 'string') fresh = message
        if (typeof message === 'boolean') confirmed = message
      },
      stdout: 'inherit',
      stderr: 'inherit',
      env: { ...process.env, SNZ_DEV: '1' },
    }).exited
    success = confirmed === true && code === 0
    // Only a failed repair can leave a partially replaced tree. Keep it blocked across silent retries.
    unreportedFailure = !success && confirmed !== false && (unreportedFailure || !!publishing)
    if (success) snapshot = fresh
  }
  const after = before && success && (await stylesCurrent?.()) && (await styleAssets(snapshot))
  const styles =
    before && after && before.href !== after.href && Bun.deepEquals(before.companions, after.companions)
      ? { before: before.href, after: after.href }
      : undefined
  const from = buildId
  const incremental = snapshot && pageRoot && pageRoot === distInode()
  buildId = crypto.randomUUID()
  if (!success) {
    console.error('Build failed')
    broadcast('build-error')
  } else {
    nextPage = preparePage(shouldWarmRenderer())
    const slug = incremental && source ? slugFromPageRel(source.slice('src/pages/'.length)) : undefined
    broadcast('reload', slug ? { from, build: buildId, slug } : styles ? { from, build: buildId, styles } : {})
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
    const styles = changed && !page && retryAt === Infinity && styleEdit(files)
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
    const published = await runBuild(
      (page && early) || single || (styles && snapshot) ? current : undefined,
      styles ? 'src/styles.css' : single,
      styles ? current : undefined,
    )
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

// Pin the shipped starter bytes. Both copies under src/app are editable, even in a template checkout.
const scrollHashes = new Map([
  ['/assets/js/scroll.js', '77d09669abc74db03a5cfa6011d644f839d2ddb553767c1377cd6777708e7cb5'],
  ['/assets/js/vendor/lenis.min.js', '855b818ae3aa0f2eea78af8bbcd44c22ad68c9e5b5a4a75dec7f358418490cd8'],
])

const HMR_CLIENT = String.raw`
(() => {
  if (window.__snzHmr) return; window.__snzHmr = true
  const client = document.currentScript
  const url = location.href
  let reloading = false
  let updating = false
  let cancelStyle
  const reload = () => {
    if (reloading) return
    reloading = true
    cancelStyle?.()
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

  // Check the response that actually loaded, even if dist has since been replaced.
  function stock(path) {
    const entries = performance.getEntriesByName(new URL(path, url).href, 'resource')
    return entries.length === 1 && entries[0].initiatorType === 'script' &&
      entries[0].serverTiming?.some(metric => metric.name === 'snz-stock')
  }

  function eligible(doc) {
    if (!doc.documentElement.dataset.snzRoute || doc.querySelectorAll('main').length !== 1) return false
    if (doc.querySelector('[data-snz-component], [contenteditable], template, noscript, iframe, base, [is]')) return false
    for (const element of doc.querySelectorAll('*')) {
      if (element.localName.includes('-') || element.getAttributeNames().some(name => /^on/i.test(name))) return false
    }
    let router = false, scroll = false, rules = false
    for (const script of doc.querySelectorAll('script')) {
      if (script.matches('script[src="/__snz/hmr.js"]') || script.type === 'application/ld+json') continue
      if (doc === document && script.matches('script[src="/assets/js/vendor/lenis.min.js"]')) continue
      if (!router && /^<script src="\/assets\/js\/router\.[a-f0-9]{8}\.js" type="module"><\/script>$/.test(script.outerHTML)) router = true
      else if (!rules && script.outerHTML === '<script type="speculationrules">{"prefetch":[{"source":"document","where":{"href_matches":"/*"},"eagerness":"moderate"}]}</script>') rules = true
      else if (!scroll && script.outerHTML === '<script src="/assets/js/scroll.js" defer=""></script>') scroll = true
      else return false
    }

    return { router, scroll }
  }

  // Mirror syncNavCurrent and the starter bootstrap only on the detached document.
  function matchesLive(served, pending) {
    const scripts = eligible(served)
    if (!scripts) return false
    const doc = served.cloneNode(true)
    const path = value => value.endsWith('/') ? value : value + '/'
    for (const link of scripts.router ? doc.querySelectorAll('nav a[href]') : []) {
      const target = new URL(link.getAttribute('href'), url)
      if (target.origin !== location.origin) continue
      if (path(target.pathname) === path(location.pathname)) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    }
    if (scripts.scroll) {
      if (!stock('/assets/js/scroll.js')) return false
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        if (!stock('/assets/js/vendor/lenis.min.js') || !window.lenis || window.lenis.isScrolling === 'smooth') return false
        doc.head.insertAdjacentHTML('beforeend', '<link rel="stylesheet" href="/assets/css/lenis.css"><script src="/assets/js/vendor/lenis.min.js" defer></script>')
        doc.documentElement.classList.add('lenis')
        if (window.lenis.isScrolling === 'native') doc.documentElement.classList.add('lenis-scrolling')
      }
    }
    if (pending) doc.querySelector('link[href^="/assets/css/styles."]').after(pending)
    return doc.isEqualNode(document)
  }

  function projectLink(doc, href) {
    const links = doc.querySelectorAll('link[href^="/assets/css/styles."]')
    const link = links[0]
    if (links.length === 1 && link.parentNode === doc.head &&
        /^\/assets\/css\/styles\.[a-f0-9]{8}\.css$/.test(href) &&
        link.outerHTML === '<link rel="stylesheet" href="' + href + '">') return link
  }

  // Recreating a font face can briefly shrink the page and clamp scrollY.
  // A stylesheet load does not wait for fonts. Treat unresolved imports as unsafe too.
  function fontFree(rules) {
    for (const rule of rules) {
      if (rule.type === CSSRule.FONT_FACE_RULE || rule.type === CSSRule.IMPORT_RULE) return false
      if (rule.cssRules && !fontFree(rule.cssRules)) return false
    }
    return true
  }

  async function replaceStyle(before, after, from, build, styles) {
    const old = projectLink(document, styles.before)
    const active = () => old && old.sheet && !old.disabled && !old.sheet.disabled && fontFree(old.sheet.cssRules)
    if (!active() || styles.before === styles.after || !projectLink(after, styles.after)) return false
    const copy = before.cloneNode(true)
    const prior = projectLink(copy, styles.before)
    if (!prior) return false
    prior.setAttribute('href', styles.after)
    copy.querySelector('script[src="/__snz/hmr.js"]').dataset.build = build
    if (!copy.isEqualNode(after)) return false

    // Keep the loaded node in place. Removing and reinserting it can restart the request.
    const link = old.cloneNode()
    link.href = styles.after
    link.media = 'not all'
    const expected = link.cloneNode()
    const loaded = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 5000)
      cancelStyle = () => {
        clearTimeout(timer)
        link.onload = link.onerror = null
        link.remove()
        resolve(false)
      }
      link.onload = event => {
        clearTimeout(timer)
        link.onload = link.onerror = null
        resolve(event.isTrusted)
      }
      link.onerror = cancelStyle
      old.after(link)
    })
    if (!loaded || reloading || client.dataset.build !== from || location.href !== url ||
        !active() || !link.sheet || link.disabled || link.sheet.disabled || !fontFree(link.sheet.cssRules) ||
        old.parentNode !== document.head || old.nextSibling !== link || !link.isEqualNode(expected) ||
        !matchesLive(before, expected)) return false
    link.removeAttribute('media')
    old.remove()
    cancelStyle = undefined
    return true
  }

  function patch(before, after, build) {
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
      node.data = value
      if (anchorNode === node || focusNode === node) {
        const clamp = (target, offset) => target === node ? Math.min(value.length, offset) : offset
        getSelection().setBaseAndExtent(anchorNode, clamp(anchorNode, anchorOffset), focusNode, clamp(focusNode, focusOffset))
      }
      return true
    }
    return false
  }

  function connect(previous) {
    const es = new EventSource('/__snz/events?build=' + client.dataset.build)
    es.addEventListener('build-error', reload)
    es.addEventListener('reload', async event => {
      try {
        const { from, build, slug, styles } = JSON.parse(event.data)
        if (!previous || updating || from !== client.dataset.build || !build || reloading) return reload()
        if (build === from || (styles ? slug !== undefined : document.documentElement.dataset.snzRoute !== slug)) return reload()
        updating = true
        const [before, after] = await Promise.all([previous, published(build)])
        if (reloading || !before || !after || location.href !== url || !matchesLive(before)) return reload()
        if (styles) {
          if (!await replaceStyle(before, after, from, build, styles)) return reload()
        } else if (!patch(before, after, build)) return reload()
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
  connect(eligible(document) && published(client.dataset.build).catch(() => undefined))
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
  if (unreportedFailure && !(await errorPage.exists())) {
    return htmlResponse('<body>Build failed. Save a file to retry.</body>', requestedBuild, 500)
  }
  const found = await findDistFile(dist, path)
  const wantsHtml = found ? found.path.endsWith('.html') : !isAssetPath(path)
  if (wantsHtml && (await errorPage.exists())) return htmlResponse(await errorPage.text(), requestedBuild, 500)
  const hash = scrollHashes.get(path)
  if (found && hash && found.path === path) {
    const bytes = await found.file.bytes()
    const headers = new Headers({ 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' })
    if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') === hash) headers.set('Server-Timing', 'snz-stock')
    return new Response(bytes, { headers })
  }
  if (found) return wantsHtml ? htmlResponse(await found.file.text(), requestedBuild) : new Response(found.file)

  if (isAssetPath(path)) return new Response('Not found', { status: 404 })

  const redirect = await redirectResponse(dist, req)
  if (redirect) return redirect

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
  // A prepared child has already loaded the renderer version for discovery.
  // In a consumer project this file lies outside both watched framework trees.
  const manifest = join(packageRoot, '..', 'package.json')
  const pkg = await stat(manifest, { bigint: true }).catch(() => null)
  if (pkg) files.set(manifest, [pkg.dev, pkg.ino, pkg.ctimeNs, pkg.size].join(':'))
  return { files, roots }
}

if (process.argv[2] === '--stage-page') {
  const { runBuildCli } = await import('./build/index')
  if (process.argv.includes('--warm-renderer')) {
    const { warmPageRenderer } = await import('./build/incremental')
    // Only the disposable render is optional. The real request must still report failures.
    await warmPageRenderer().catch(() => {})
  }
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
  if (request.endsWith('\n')) {
    const success = await runBuildCli('build', () => (permission ??= ask()), JSON.parse(request))
    // A project hook may keep the event loop alive after the one permitted build.
    setTimeout(() => process.exit(), 5000).unref()
    if (success === false || (success && !process.exitCode)) process.send?.(success)
  }
} else {
  await check()
  const server = await startServer()
  ready = true
  // Tools treat the URL as the ready signal, so it follows the watchers and the first build.
  console.log(`http://${server.hostname}:${server.port}`)
}
