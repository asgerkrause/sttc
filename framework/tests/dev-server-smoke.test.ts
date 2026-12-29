import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { publishText } from '../build/incremental'
import { createFixture, startServer } from './browser/fixture'

const stops: (() => Promise<void>)[] = []
const tempDirs: string[] = []
const packageRoot = join(import.meta.dir, '..')

// Concurrent cases own separate projects and ephemeral ports. Stop every writer before deleting any project.
afterAll(async () => {
  await Promise.all(stops.map((stop) => stop()))
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function readStream(stream: ReadableStream<Uint8Array>, onText: (text: string) => void) {
  const decoder = new TextDecoder()
  for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }))
}

/** Start dev in `cwd`. `preload` runs before dev.ts, and `env` overrides the environment of dev and its builds. */
function spawnDev(
  cwd: string,
  {
    framework = packageRoot,
    preload,
    env,
  }: { framework?: string; preload?: string; env?: Record<string, string> } = {},
) {
  const proc = Bun.spawn([process.execPath, ...(preload ? ['--preload', preload] : []), join(framework, 'dev.ts')], {
    cwd,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  let output = ''
  const url = Promise.withResolvers<string>()
  const append = (text: string) => {
    output += text
    const match = output.match(/^http:\/\/127\.0\.0\.1:\d+$/m)
    if (match) url.resolve(match[0])
  }
  const closed = Promise.all([readStream(proc.stdout, append), readStream(proc.stderr, append), proc.exited])
  void closed.then(([, , code]) => url.reject(new Error(`dev.ts exited with ${code}\n${output}`)))
  url.promise.catch(() => {})
  // A running build shares these streams, so their end means it no longer writes to the project.
  stops.push(async () => {
    proc.kill()
    await closed
  })

  return {
    kill: () => proc.kill(),
    ready: url.promise,
    exited: closed.then(([, , code]) => code),
    output: () => output,
    count: (text: string) => output.split(text).length - 1,
  }
}

/** Preload that logs every watcher dev opens or closes. It can also drop all events, or fail to watch one path. */
async function watchProbe(gate?: string) {
  const file = join(await tempDir('snz-dev-probe-'), 'probe.cjs')
  await writeFile(
    file,
    `${gate ? 'process.execPath = ' + JSON.stringify(join(gate, 'bun')) : ''}
const fs = require('fs')
const watch = fs.watch
if (process.env.SLOW_SCAN || process.env.TRACE_SCANS) {
  const fsp = require('fs/promises')
  const readdir = fsp.readdir
  let scans = 0
  fsp.readdir = async (dir, options) => {
    const entries = await readdir(dir, options)
    if (dir === process.env.TRACE_SCANS) console.log('[scan]')
    if (dir === process.env.SLOW_SCAN && entries.some((file) => file.name === 'guide.html') && ++scans === 2) {
      // One slow idle read after the rename would defer the next scan for 20 seconds.
      await Bun.sleep(200)
      console.log('[slow scan]')
    }
    return entries
  }
}
if (process.env.SWAP) {
  // Right after a scan lists one folder, replace an image folder with a link to a folder outside the project.
  const [after, target, outside] = process.env.SWAP.split('|')
  const fsp = require('fs/promises')
  const readdir = fsp.readdir
  fsp.readdir = async (dir, options) => {
    if (fs.realpathSync(dir).startsWith(outside)) console.log('[listed outside]')
    if (dir === process.cwd() + '/dist') console.log('[listed output]')
    const entries = await readdir(dir, options)
    if (dir === process.cwd() + '/src') console.log('[scan]')
    if (dir === after && fs.existsSync(outside + '/go')) {
      fs.rmSync(outside + '/go')
      fs.rmSync(target, { recursive: true })
      fs.symlinkSync(outside, target, 'dir')
      console.log('[swapped]')
    }
    return entries
  }
}
fs.watch = (path, options, listener) => {
  console.log('[watch] ' + path + ';')
  if (fs.existsSync(path)) console.log('[opened] ' + fs.realpathSync(path) + ';')
  if (path === process.env.FAIL_WATCH) throw new Error('fixture watch limit')
  const watcher = watch(path, options, process.env.DROP_EVENTS ? () => {} : listener)
  if (path === process.env.NOISY_WATCH) {
    let events = 0
    const noise = setInterval(() => {
      listener('change', 'dev.log')
      if (++events === 15) console.log('[streaming]')
    }, 10)
    watcher.on('close', () => clearInterval(noise))
  }
  const close = watcher.close
  watcher.close = () => {
    console.log('[close] ' + path + ';')
    return close.call(watcher)
  }
  return watcher
}
`,
  )
  return file
}

async function tempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

async function text(url: string) {
  const response = await fetch(url)
  return { response, body: await response.text() }
}

async function buildEvents(base: string, query = '') {
  const response = await fetch(base + '/__snz/events' + query, { signal: AbortSignal.timeout(20_000) })
  if (!response.body) throw new Error('Missing HMR event stream')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function next() {
    while (!buffer.includes('\n\n')) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('Closed HMR event stream')
      buffer += chunk.value
    }
    const end = buffer.indexOf('\n\n') + 2
    const event = buffer.slice(0, end)
    buffer = buffer.slice(end)
    return event
  }
  if (!query) expect(await next()).toContain('event: hello')
  return { next, close: () => reader.cancel() }
}

const hmrScript = /<script src="\/__snz\/hmr\.js" data-build="([^"]+)" defer><\/script>/

async function handshake(base: string, document: string) {
  const match = document.match(hmrScript)
  if (!match) throw new Error('Missing HMR build id')
  const events = await buildEvents(base, '?build=' + encodeURIComponent(match[1]))
  try {
    return await events.next()
  } finally {
    await events.close()
  }
}

// Unknown, malformed, NUL, and over-long paths. All get the site's 404 page.
const UNKNOWN_PATHS = [
  '/%',
  '/100%/',
  '/%E0%A4%A',
  '/%00',
  '/a%00.css',
  `/${'a'.repeat(5000)}`,
  '/nope.html',
  '/release-1.2/',
  '/docs/nope.txt',
  '/docs/%/',
  '/..%2Fpackage.json',
  '/docs/..%2F..%2Fpackage.json',
]
// Missing files under /assets/ stay a plain 404.
const MISSING_ASSETS = ['/assets/css/nope.css', '/assets/nope%00.js', '/assets/..%2F..%2Fpackage.json']

async function expectNotFound(base: string, root: string, sitePage: (body: string) => string) {
  const page = await Bun.file(join(root, 'dist', '404', 'index.html')).text()
  for (const path of UNKNOWN_PATHS) {
    const { response, body } = await text(base + path)
    expect([path, response.status, sitePage(body) === page]).toEqual([path, 404, true])
  }
  for (const path of MISSING_ASSETS) {
    const { response, body } = await text(base + path)
    expect([path, response.status, body]).toEqual([path, 404, 'Not found'])
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(100)
  }
  throw new Error('timed out waiting for dev rebuild')
}

/**
 * Wait until no build finishes while the fallback scan runs at least twice. Dev serves a page just before its
 * build reports `built`, so one more window can be needed. A rebuild loop never gets quiet.
 */
async function untilQuiet(dev: ReturnType<typeof spawnDev>) {
  for (let window = 0; window < 4; window++) {
    const builds = dev.count('built ')
    await Bun.sleep(2500)
    if (dev.count('built ') === builds) return
  }
  throw new Error(`dev keeps rebuilding\n${dev.output()}`)
}

async function makeDevProject() {
  const dir = await tempDir('snz-dev-watch-')
  await mkdir(join(dir, 'src', 'pages'), { recursive: true })
  await mkdir(join(dir, 'src', 'components'), { recursive: true })
  await writeFile(
    join(dir, 'src', 'site.json'),
    JSON.stringify({
      name: 'Dev watch fixture',
      url: 'https://example.com',
      description: 'Fixture for real development rebuild behavior.',
      locale: 'en',
    }),
  )
  await writeFile(
    join(dir, 'src', 'shell.html'),
    `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><script src="/router.js" type="module"></script><script src="/assets/js/app.js" type="module"></script>
</head><body><main></main></body></html>`,
  )
  await writeFile(join(dir, 'src', 'pages', 'index.html'), '<h1>Before rebuild</h1>')
  await writeFile(join(dir, 'src', 'pages', '404.html'), '<h1>Not found</h1>')
  await writeFile(join(dir, 'src', 'styles.css'), 'body{margin:0}')
  await writeFile(join(dir, 'src', 'app.ts'), 'export {}\n')
  return dir
}

// Together with index, 404 and docs, reach the waiting renderer's 256-page threshold.
async function addPages(dir: string) {
  for (let i = 0; i < 253; i++) await writeFile(join(dir, 'src/pages', i + '.html'), '<p>Page ' + i + '</p>')
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/** A built site with a package.json that no request may reach. */
async function makeBuiltSite() {
  const { root, repo } = await createFixture()
  tempDirs.push(root)
  await writeFile(join(root, 'package.json'), '{"private":"outside dist"}')
  return { root, repo }
}

// Hide a directory for the entire first child build, then restore it before dev observes the exit.
async function swapDuringBuild(dir: string, path: string) {
  const gate = await tempDir('snz-dev-swap-')
  await mkdir(join(gate, 'photos'))
  await writeFile(
    join(gate, 'bun'),
    `#!/bin/sh
if [ -e "${gate}/once" ]; then exec "${process.execPath}" "$@"; fi
touch "${gate}/once"
if [ -d "${path}" ]; then mv "${path}" "${path}-saved"; fi
ln -s "${gate}" "${path}"
"${process.execPath}" "$@"
code=$?
unlink "${path}"
if [ -d "${path}-saved" ]; then mv "${path}-saved" "${path}"; fi
exit $code
`,
    { mode: 0o755 },
  )
  return spawnDev(dir, {
    preload: await watchProbe(gate),
    env: { DROP_EVENTS: '1' },
  })
}

async function copyRenderer() {
  const framework = join(await tempDir('snz-dev-crash-'), 'framework')
  for (const path of ['build', 'runtime', 'dev.ts'])
    await cp(join(packageRoot, path), join(framework, path), { recursive: true })
  await cp(join(packageRoot, '../package.json'), join(framework, '../package.json'))
  return framework
}

describe.concurrent('dev server smoke', () => {
  test('renderer preparation needs neither a project nor a valid build date', async () => {
    const cwd = await tempDir('snz-dev-empty-')
    const module = join(packageRoot, 'build/incremental.ts')
    const script = `import { warmPageRenderer } from ${JSON.stringify(module)}; await warmPageRenderer()`
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd,
      env: { ...process.env, SOURCE_DATE_EPOCH: 'invalid' },
      stderr: 'inherit',
    })
    expect(await child.exited).toBe(0)
    expect(await readdir(cwd)).toEqual([])
  })

  test('failed preparation still stages edits and reports real validation errors', async () => {
    const dir = await makeDevProject()
    const framework = await copyRenderer()
    const file = join(framework, 'build/incremental.ts')
    const source = await Bun.file(file).text()
    const start = 'export async function warmPageRenderer() {'
    await writeFile(file, source.replace(start, start + "\n  console.log('[warmup]'); throw Error('warmup failed')"))
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<p>Before</p>')
    await addPages(dir)
    const dev = spawnDev(dir, { framework })
    const docs = (await dev.ready) + '/docs/'
    await waitFor(async () => dev.count('[warmup]') === 1)
    await writeFile(page, '<p>After</p>')
    await waitFor(async () => (await text(docs)).body.includes('<p>After</p>'))
    await waitFor(async () => dev.output().includes('built 1 route in'))
    await writeFile(page, '<a href="/missing/">Broken</a>')
    await waitFor(async () => (await text(docs)).response.status === 500)
    await waitFor(async () => dev.output().includes('/missing/'))
    await writeFile(page, '<p>Repaired</p>')
    await waitFor(async () => (await text(docs)).body.includes('<p>Repaired</p>'))
  }, 40_000)

  test('prepares one child before readiness and uses the server Bun even without Bun on PATH', async () => {
    const dir = await makeDevProject()
    const framework = await copyRenderer()
    const server = join(framework, 'dev.ts')
    const source = await Bun.file(server).text()
    await writeFile(
      server,
      source.replace('return { proc, ready:', "console.log('[prepared]', proc.pid, warm)\n  return { proc, ready:"),
    )
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<p>Before</p>')
    const dev = spawnDev(dir, { framework, env: { PATH: dir } })
    const docs = (await dev.ready) + '/docs/'
    await writeFile(page, '<p>Edited</p>')
    expect(dev.count('[prepared]')).toBe(1)
    expect(dev.output()).toMatch(/\[prepared\] \d+ false/)
    await waitFor(async () => dev.count('[prepared]') === 2 && (await text(docs)).body.includes('<p>Edited</p>'))
    expect(await Bun.file(join(dir, 'dist/docs/index.md')).text()).toContain('Edited')
    dev.kill()
    // Both output streams close only after the waiting child observes EOF.
    await dev.exited
  }, 40_000)

  test('publishes a warm edit when hard links are denied', async () => {
    const dir = await makeDevProject()
    const framework = await copyRenderer()
    const server = join(framework, 'dev.ts')
    const source = await Bun.file(server).text()
    const preload = join(dir, 'deny.cjs')
    await writeFile(
      preload,
      "console.log('[deny links]'); require('fs').linkSync = () => { throw Object.assign(new Error('links denied'), {code:'EPERM'}) }",
    )
    await writeFile(
      server,
      source.replace(
        '[process.execPath, import.meta.path',
        `[process.execPath, '--preload', ${JSON.stringify(preload)}, import.meta.path`,
      ),
    )
    const dev = spawnDev(dir, { framework })
    const base = await dev.ready
    await writeFile(join(dir, 'src/pages/index.html'), '<h1>After rebuild</h1>')
    await waitFor(async () => dev.count('built ') === 2 || dev.count('Build failed') > 0)
    expect(dev.output()).toContain('[deny links]')
    expect(dev.output()).toContain('built 1 route in')
    expect((await text(base)).body).toContain('>After rebuild</h1>')
  }, 40_000)

  test('a component attribute edit refreshes route and site schema', async () => {
    const dir = await makeDevProject()
    await writeFile(
      join(dir, 'src/components/Faq.html'),
      '<!--\n  @schema Question name=q\n  @attr q! Question.\n-->\n<p>{{q}}</p>',
    )
    const page = join(dir, 'src/pages/index.html')
    await writeFile(page, '<Faq q="Old question" />')
    const dev = spawnDev(dir)
    await dev.ready
    await writeFile(page, '<Faq q="New question" />')
    await waitFor(async () => dev.count('built ') === 2)
    for (const file of ['routes/index.json', 'site.jsonld']) {
      const output = await Bun.file(join(dir, 'dist', file)).text()
      expect(output).toContain('New question')
      expect(output).not.toContain('Old question')
    }
  }, 40_000)

  test('a repeated discovery section updates only the original route', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<head><SEO title="Guide" /></head><p>First</p>')
    await writeFile(
      join(dir, 'src/pages/copy.html'),
      '<p>---</p><h1>Guide</h1><p>URL: https://example.com/docs/</p><p>First</p>',
    )
    const dev = spawnDev(dir)
    await dev.ready
    const full = Bun.file(join(dir, 'dist/llms-full.txt'))
    const before = await full.text()
    const section = '---\n\n# Guide\n\nURL: https://example.com/docs/\n\nFirst\n'
    expect(before.split(section)).toHaveLength(3)
    await writeFile(page, '<head><SEO title="Guide" /></head><p>Second</p>')
    await waitFor(async () => dev.count('built ') === 2)
    const at = before.lastIndexOf(section)
    expect(await full.text()).toBe(before.slice(0, at) + before.slice(at).replace('First', 'Second'))
  }, 40_000)

  test('a failed last replacement rolls back both Markdown copies and the aggregate', async () => {
    const dir = await tempDir('snz-dev-rollback-')
    const stage = join(dir, 'stage')
    await mkdir(stage)
    const files = ['route.md', 'index.md', 'llms-full.txt', 'index.html']
    for (const name of files) {
      await writeFile(join(dir, name), 'old ' + name)
      if (name !== 'index.html') await writeFile(join(stage, name), 'new ' + name)
    }
    expect(() => publishText(dir, stage, files)).toThrow('ENOENT')
    expect(await Bun.file(join(stage, 'llms-full.txt')).exists()).toBe(false)
    for (const name of files) expect(await Bun.file(join(dir, name)).text()).toBe('old ' + name)
  })

  test.each(['page', 'component'])(
    'serves an external repair after a %s error',
    async (kind) => {
      const dir = await makeDevProject()
      const component = join(dir, 'src/components/Note.html')
      const page = join(dir, 'src/pages/docs.html')
      await writeFile(component, '<p>Note</p>')
      await writeFile(page, '<Note />')
      const base = await spawnDev(dir).ready
      const events = await buildEvents(base)
      await writeFile(kind === 'page' ? page : component, '<a href="/gone/">Broken link</a>')
      expect(await events.next()).toContain('event: build-error')
      expect((await text(base + '/docs/')).response.status).toBe(500)
      const repair = Bun.spawn([process.execPath, join(packageRoot, 'build/index.ts'), '--allow-broken-links'], {
        cwd: dir,
        stdout: 'ignore',
        stderr: 'inherit',
      })
      expect(await repair.exited).toBe(0)
      const docs = await text(base + '/docs/')
      expect(docs.response.status).toBe(200)
      expect(docs.body).toContain('Broken link')
      const router = docs.body.match(/src="(\/assets\/js\/router\.[a-f0-9]+\.js)"/)
      if (!router) throw new Error('Missing router')
      expect((await text(base + router[1])).response.status).toBe(200)
      await events.close()
    },
    40_000,
  )

  test('a killed full build leaves the site available through external repair and the next save', async () => {
    const dir = await makeDevProject()
    const framework = await copyRenderer()
    const build = join(framework, 'build/index.ts')
    const check = 'await failOnReport(report, logger)'
    await writeFile(
      build,
      (await Bun.file(build).text()).replace(
        check,
        "if (!current && await Bun.file('.die').exists()) process.kill(process.pid, 'SIGKILL')\n" + check,
      ),
    )
    const component = join(dir, 'src/components/Note.html')
    await writeFile(component, '<p>Original</p>')
    await writeFile(join(dir, 'src/pages/docs.html'), '<Note />')
    const base = await spawnDev(dir, { framework }).ready
    const events = await buildEvents(base)
    const docs = base + '/docs/'
    const router = (await text(docs)).body.match(/src="(\/assets\/js\/router\.[a-f0-9]+\.js)"/)
    if (!router) throw new Error('Missing router')
    await writeFile(join(dir, '.die'), '')
    await writeFile(component, '<p>Updated</p>')
    expect(await events.next()).toContain('event: build-error')
    expect((await text(docs)).body).toContain('<p>Original</p>')
    expect((await text(base + router[1])).response.status).toBe(200)
    await rm(join(dir, '.die'))
    const repair = Bun.spawn([process.execPath, build], { cwd: dir, stdout: 'ignore', stderr: 'inherit' })
    expect(await repair.exited).toBe(0)
    expect((await text(docs)).body).toContain('<p>Updated</p>')
    await writeFile(component, '<p>Next</p>')
    expect(await events.next()).toContain('event: reload')
    expect((await text(docs)).body).toContain('<p>Next</p>')
    await events.close()
  }, 40_000)

  test.each(['before ready', 'after ready', 'before large request'])(
    'survives a child exiting %s',
    async (when) => {
      const dir = await makeDevProject()
      const framework = await copyRenderer()
      const server = join(framework, 'dev.ts')
      const ready = "process.send('ready')"
      const source = await Bun.file(server).text()
      const before = when !== 'after ready'
      const large = when === 'before large request'
      if (large) {
        const shell = join(dir, 'src/shell.html')
        await writeFile(
          shell,
          (await Bun.file(shell).text()).replace('<body>', '<body data-pad="' + 'x'.repeat(16000) + '">'),
        )
      }
      // Stall the parent so the write hits a closed pipe before Bun observes the death.
      const send = large ? "await send(request + '\\n')" : "await send('p')"
      await writeFile(
        server,
        when === 'before ready'
          ? source.replace(ready, "if (await Bun.file('.die').exists()) process.exit(0)\n" + ready)
          : source.replace(
              send,
              "if (await Bun.file('.die').exists()) { console.log('[request]', request.length); process.kill(proc.pid, 'SIGKILL'); Bun.sleepSync(80) }\n" +
                send,
            ),
      )
      const page = join(dir, 'src/pages/docs.html')
      await writeFile(page, '<p>Original</p>')
      const dev = spawnDev(dir, { framework })
      const base = await dev.ready
      const events = await buildEvents(base)
      await writeFile(join(dir, '.die'), '')
      await writeFile(page, '<p>Updated</p>')
      expect(await events.next()).toContain(before ? 'event: build-error' : 'event: reload')
      if (large) {
        const requestSize = () => dev.output().match(/\[request\] (\d+)\n/)?.[1]
        await waitFor(async () => requestSize() !== undefined)
        expect(Number(requestSize())).toBeGreaterThan(8192)
      }
      const docs = await text(base + '/docs/')
      expect(docs.response.status).toBe(200)
      expect(docs.body).toContain(before ? '<p>Original</p>' : '<p>Updated</p>')
      await rm(join(dir, '.die'))
      await writeFile(page, '<p>Next</p>')
      expect(await events.next()).toContain('event: reload')
      expect((await text(base + '/docs/')).body).toContain('<p>Next</p>')
      await events.close()
    },
    40_000,
  )

  test.each(['exit 0', 'exit 1', 'SIGKILL', 'failed repair', 'silent repair'])(
    'holds requests through a publisher death between Markdown and HTML (%s)',
    async (fault) => {
      const dir = await makeDevProject()
      const framework = await copyRenderer()
      const entry = join(framework, 'build/incremental.ts')
      const replace = 'renameSync(join(stage, file), target)'
      const death =
        fault === 'SIGKILL'
          ? "process.kill(process.pid, 'SIGKILL')"
          : fault === 'exit 1'
            ? 'process.exit(1)'
            : 'process.exit(0)'
      await writeFile(entry, (await Bun.file(entry).text()).replace(replace, replace + '\n' + death))
      const broken = fault.endsWith('repair')
      if (broken) {
        const build = join(framework, 'build/index.ts')
        const fail = fault === 'failed repair' ? "throw Error('Repair failed')" : 'process.exit(0)'
        await writeFile(
          build,
          (await Bun.file(build).text()).replace(
            'await failOnReport(report, logger)',
            "if (!current && await Bun.file('.fail').exists()) " + fail + '\nawait failOnReport(report, logger)',
          ),
        )
      }
      const page = join(dir, 'src/pages/docs.html')
      await writeFile(page, '<h1>Original</h1>')
      const dev = spawnDev(dir, { framework })
      const base = await dev.ready
      const events = await buildEvents(base)
      if (broken) await writeFile(join(dir, '.fail'), '')
      await writeFile(page, '<h1>Recovered</h1>')
      await waitFor(async () => (await Bun.file(join(dir, 'dist/routes/docs.md')).text()).includes('Recovered'))
      const docs = base + '/docs/'
      const pending = text(docs)
      if (broken) {
        expect((await pending).response.status).toBe(500)
        expect(await events.next()).toContain('event: build-error')
        if (fault === 'silent repair') {
          // A second silent exit outside the gate must not expose the partial publication.
          await writeFile(join(dir, 'src/styles.css'), 'body{margin:1px}')
          expect(await events.next()).toContain('event: build-error')
          expect((await text(docs)).response.status).toBe(500)
        }
        await rm(join(dir, '.fail'))
        await writeFile(page, '<h1>Recovered</h1>')
      } else expect((await pending).body).toContain('>Recovered</h1>')
      expect(await events.next()).toBe('event: reload\ndata: {}\n\n')
      expect((await text(docs)).body).toContain('>Recovered</h1>')
      for (const file of ['docs/index.md', 'llms-full.txt']) {
        expect(await Bun.file(join(dir, 'dist', file)).text()).toContain('Recovered')
      }
      await waitFor(async () => dev.count('built 3 routes') >= 2)
      expect(dev.count('built 3 routes')).toBe(2)
      await events.close()
    },
    40_000,
  )

  test('announces after cleanup while the old child can still send late messages', async () => {
    const dir = await makeDevProject()
    const framework = await copyRenderer()
    const server = join(framework, 'dev.ts')
    const send = 'process.send?.(success)'
    await writeFile(
      server,
      (await Bun.file(server).text()).replace(
        send,
        `${send}
      if (!await Bun.file('.release').exists()) {
        while (!await Bun.file('.release').exists()) await Bun.sleep(10)
        process.send('invalid snapshot')
        process.send(true)
        console.log('[late]')
      }`,
      ),
    )
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<p>Original</p>')
    const dev = spawnDev(dir, { framework })
    const base = await dev.ready
    const events = await buildEvents(base)
    await writeFile(page, '<p>First</p>')
    expect(await events.next()).toContain('"slug":"docs"')
    expect((await readdir(dir)).some((path) => path.startsWith('dist.__next-'))).toBe(false)
    expect(await readdir(join(dir, '.snz'))).not.toContain('build.lock')
    expect((await text(base + '/docs/')).body).toContain('<p>First</p>')
    await writeFile(join(dir, '.release'), '')
    await waitFor(async () => dev.output().includes('[late]'))
    await writeFile(page, '<p>Second</p>')
    expect(await events.next()).toContain('"slug":"docs"')
    expect((await text(base + '/docs/')).body).toContain('<p>Second</p>')
    await waitFor(async () => dev.count('built 1 route in') >= 2)
    expect(dev.count('built 1 route in')).toBe(2)
    await events.close()
  }, 40_000)

  test('invalidates checked output on tampering, metadata and markup edits', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src/pages/docs.html')
    const body = '<head><SEO title="Parent" /></head><h1>Original</h1>'
    await writeFile(page, body)
    await mkdir(join(dir, 'src/pages/docs'))
    await writeFile(join(dir, 'src/pages/docs/child.html'), '<h1>Child</h1>')
    const dev = spawnDev(dir)
    const base = await dev.ready
    const child = join(dir, 'dist/docs/child/index.html')
    await writeFile(child, 'stale')
    await writeFile(page, body.replace('Original', 'New'))
    await waitFor(async () => dev.count('built 4 routes') === 2)
    expect(await Bun.file(child).text()).toContain('Parent')
    await writeFile(page, body.replace('Parent', 'Updated'))
    await waitFor(async () => dev.count('built 4 routes') === 3)
    expect(await Bun.file(child).text()).toContain('Updated')
    await writeFile(page, body + '<a href="/missing/">Broken</a>')
    await waitFor(async () => (await text(base + '/docs/')).response.status === 500)
    await writeFile(page, body.replace('Original', 'Restored'))
    await waitFor(async () => (await text(base + '/docs/')).body.includes('>Restored</h1>'))
    await writeFile(page, body.replace('Original', '/__snz/hmr'))
    await waitFor(async () => (await text(base + '/docs/')).response.status === 500)
    await waitFor(async () => dev.output().includes('HMR client leaked'))
  }, 40_000)

  test('warm nested body saves match every clean output byte', async () => {
    const dir = await makeDevProject()
    const clean = await makeDevProject()
    const page = 'src/pages/docs/index.html'
    const initial = '  <head><SEO title="Guide" /></head><h1>Guide</h1><Content><p>First</p></Content>\n'
    for (const root of [dir, clean]) {
      await writeFile(
        join(root, 'src/components/Content.html'),
        '<script type="application/json" data-snz>{"label":"From data"}</script><div>{{site.name}} {{label}}{{slot}}</div>',
      )
      await addPages(root)
      await mkdir(join(root, 'src/pages/docs'))
      await writeFile(join(root, page), initial)
      await writeFile(join(root, 'src/pages/docs/child.html'), '<h1>Child</h1>')
    }
    const dev = spawnDev(dir)
    const docs = (await dev.ready) + '/docs/'
    const output = join(dir, 'dist')
    const untouched = join(output, 'docs/child/index.html')
    const original = await stat(untouched)
    const files = (root: string) => Array.from(new Bun.Glob('**/*').scanSync({ cwd: root, onlyFiles: true })).sort()
    let builds = 1
    for (const title of ['Second', 'Third &amp; final']) {
      const body = initial.replace('First', title).replace('<h1>Guide', '<h1>' + title)
      await writeFile(join(dir, page), body)
      builds++
      await waitFor(async () => dev.count('built ') === builds && (await text(docs)).body.includes('<p>' + title))
      expect((await text(docs)).body).toContain('Dev watch fixture From data')
      await writeFile(join(clean, page), body)
      const proc = Bun.spawn([process.execPath, join(packageRoot, 'build/index.ts')], {
        cwd: clean,
        env: { ...process.env, SNZ_DEV: '1' },
        stderr: 'inherit',
      })
      expect(await proc.exited).toBe(0)
      const reference = join(clean, 'dist')
      expect(files(output)).toEqual(files(reference))
      for (const file of files(reference)) {
        expect(await Bun.file(join(output, file)).bytes(), file).toEqual(await Bun.file(join(reference, file)).bytes())
      }
      await Bun.sleep(120)
    }
    expect((await stat(untouched)).ino).toBe(original.ino)
  }, 40_000)

  test.each(['valid', 'broken'])(
    'discards a superseded %s page before publishing or reloading',
    async (state) => {
      const dir = await makeDevProject()
      const framework = await copyRenderer()
      // Let the HTML watch event start the early build before a startup rescan can claim the edit.
      const server = join(framework, 'dev.ts')
      const devSource = await Bun.file(server).text()
      await writeFile(server, devSource.replace('await check()', 'await check()\n  clearTimeout(checkTimer)'))
      const entry = join(framework, 'build/index.ts')
      const source = await Bun.file(entry).text()
      await writeFile(
        entry,
        source.replace(
          'await failOnReport(report, logger)',
          `
      if (current) await Bun.write('src/pages/docs.html', '<h1>Latest</h1>')
      await failOnReport(report, logger)`,
        ),
      )
      const page = join(dir, 'src/pages/docs.html')
      await writeFile(page, '<h1>Original</h1>')
      const dev = spawnDev(dir, { framework })
      const docs = (await dev.ready) + '/docs/'
      await writeFile(page, state === 'valid' ? '<h1>Old</h1>' : '<a href="/missing/">Old</a>')
      await waitFor(async () => dev.count('built ') >= 2 && (await text(docs)).body.includes('>Latest</h1>'))
      expect(dev.count('built ')).toBe(2)
      expect(dev.count('Build failed')).toBe(0)
      expect(await Bun.file(join(dir, 'dist/docs/index.md')).text()).toContain('Latest')
    },
    40_000,
  )

  test('publishes progress while page saves keep overtaking validation', async () => {
    const dir = await makeDevProject()
    const framework = await copyRenderer()
    const entry = join(framework, 'build/index.ts')
    const source = await Bun.file(entry).text()
    // Inject the next save during every build, independent of CPU speed.
    await writeFile(
      entry,
      source.replace(
        'await failOnReport(report, logger)',
        `
      await failOnReport(report, logger)
      const page = 'src/pages/docs.html'
      const save = Number((await Bun.file(page).text()).match(/Save (\\d+)/)?.[1])
      if (save < 6) await Bun.write(page, '<h1>Save ' + (save + 1) + '</h1>')`,
      ),
    )
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<h1>Original</h1>')
    const dev = spawnDev(dir, { framework })
    const docs = (await dev.ready) + '/docs/'
    await writeFile(page, '<h1>Save 1</h1>')
    await waitFor(async () => (await text(docs)).body.includes('>Save 6</h1>'))
    // In addition to the initial and final builds, at least one intermediate save shipped.
    await waitFor(async () => dev.count('built ') > 2)
  }, 40_000)

  test('page saves pick up package entry changes and new public environment values', async () => {
    const dir = await makeDevProject()
    const pkg = join(dir, 'node_modules/choice')
    await mkdir(pkg, { recursive: true })
    await writeFile(join(pkg, 'package.json'), '{"main":"a.js"}')
    await writeFile(join(pkg, 'a.js'), 'window.choice = "first-entry"')
    await writeFile(join(pkg, 'b.js'), 'window.choice = "second-entry"')
    await writeFile(join(dir, 'src/app.ts'), 'import "choice"; window.value = process.env.PUBLIC_DEV_PROBE')
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<h1>Original</h1>')
    const base = await spawnDev(dir).ready
    async function save(title: string) {
      await writeFile(page, `<h1>${title}</h1>`)
      await waitFor(async () => (await text(base + '/docs/')).body.includes(`>${title}</h1>`))
      const app = (await text(base)).body.match(/src="(\/assets\/js\/app\.[a-f0-9]+\.js)"/)
      if (!app) throw new Error('Missing app')
      return (await text(base + app[1])).body
    }
    expect(await save('First')).toContain('first-entry')
    expect(await save('Second')).toContain('first-entry')
    await writeFile(join(pkg, 'package.json'), '{"main":"b.js"}')
    expect(await save('Third')).toContain('second-entry')
    await rm(join(pkg, 'a.js'))
    expect(await save('Fourth')).toContain('second-entry')
    await writeFile(join(dir, '.env'), 'PUBLIC_DEV_PROBE=added-after-startup')
    expect(await save('Fifth')).toContain('added-after-startup')
    await writeFile(join(dir, '.env'), 'PUBLIC_DEV_PROBE=changed-after-startup')
    expect(await save('Sixth')).toContain('changed-after-startup')
  }, 40_000)

  test('recovers after the renderer dies while holding the build lock', async () => {
    const dir = await makeDevProject()
    const framework = await copyRenderer()
    const entry = join(framework, 'build/index.ts')
    const source = await Bun.file(entry).text()
    await writeFile(
      entry,
      source.replace(
        'await acquireBuildLock(context)',
        `await acquireBuildLock(context)
    if (await Bun.file('.crash').exists()) process.exit(1)`,
      ),
    )
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<h1>Original</h1>')
    const dev = spawnDev(dir, { framework })
    const docs = (await dev.ready) + '/docs/'
    expect((await text(docs)).body).toContain('>Original</h1>')
    await writeFile(join(dir, '.crash'), '')
    await writeFile(page, '<h1>Interrupted</h1>')
    await waitFor(async () => dev.output().includes('Build failed'))
    expect(await Bun.file(join(dir, '.snz/build.lock/pid')).exists()).toBe(true)
    await rm(join(dir, '.crash'))
    await writeFile(page, '<h1>Recovered</h1>')
    await waitFor(async () => (await text(docs)).body.includes('>Recovered</h1>'))

    // Another live owner must keep its lock even beyond the stale-lock grace period.
    const lock = join(dir, '.snz/build.lock')
    await waitFor(async () => dev.count('built ') === 2)
    await Bun.sleep(100)
    await mkdir(lock)
    await writeFile(join(lock, 'pid'), String(process.pid))
    await writeFile(page, '<h1>Queued</h1>')
    await Bun.sleep(2500)
    expect(await Bun.file(join(lock, 'pid')).text()).toBe(String(process.pid))
    expect((await text(docs)).body).toContain('>Recovered</h1>')
    await rm(lock, { recursive: true })
    await waitFor(async () => (await text(docs)).body.includes('>Queued</h1>'))
  }, 40_000)

  test('coalesces a truncate and delayed writes into one page build', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<h1>Original</h1>')
    const dev = spawnDev(dir)
    const docs = (await dev.ready) + '/docs/'
    await writeFile(page, '<h1>Warm</h1>')
    await waitFor(async () => (await text(docs)).body.includes('>Warm</h1>'))
    await Bun.sleep(150)
    await writeFile(page, '')
    await Bun.sleep(12)
    await writeFile(page, '<h1>Partial</h1>')
    await Bun.sleep(18)
    await writeFile(page, '<h1>Complete</h1>')
    await waitFor(async () => (await text(docs)).body.includes('>Complete</h1>'))
    await untilQuiet(dev)
    expect(dev.count('built ')).toBe(3)
  }, 40_000)

  test('validates page saves before publishing discovery', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src/pages/docs.html')
    await writeFile(page, '<h1>Original</h1>')
    const dev = spawnDev(dir)
    const docs = (await dev.ready) + '/docs/'
    for (const title of ['First save', 'Second save']) {
      await writeFile(page, `<head><SEO title="${title}" /></head><h1>${title}</h1>`)
      await waitFor(async () => (await text(docs)).body.includes(`>${title}</h1>`))
      for (const path of ['docs/index.md', 'routes/docs.json', 'llms-full.txt'])
        expect(await Bun.file(join(dir, 'dist', path)).text()).toContain(title)
    }
    await writeFile(page, '<h1>Broken</h1><a href="/missing/">Missing</a>')
    await waitFor(async () => (await text(docs)).response.status === 500)
    expect(await Bun.file(join(dir, 'dist/docs/index.md')).text()).toContain('Second save')
    await writeFile(page, '<h1>Repaired</h1>')
    await waitFor(async () => (await text(docs)).body.includes('>Repaired</h1>'))
  }, 40_000)

  test('serves consecutive edits, deletions and recovery on a directory route', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src', 'pages', 'docs.html')
    await writeFile(page, '<h1>Before rebuild</h1>')
    for (const path of ['src/images', 'src/videos', 'content', 'media']) await mkdir(join(dir, path))
    const dev = spawnDev(dir, { preload: await watchProbe() })
    const base = await dev.ready
    for (const path of ['src/images', 'src/videos', 'content', 'media'])
      expect(dev.output()).toContain(`[watch] ${join(dir, path)};`)
    const docs = `${base}/docs/`
    expect((await text(docs)).body).toContain('Before rebuild')

    const publicFile = join(dir, 'src', 'files', 'watch.txt')
    await mkdir(join(publicFile, '..'), { recursive: true })
    await writeFile(publicFile, 'watched file')
    await waitFor(async () => (await text(`${base}/assets/files/watch.txt`)).response.status === 200)

    await writeFile(page, '<h1>After rebuild</h1>')
    await waitFor(async () => (await text(docs)).body.includes('After rebuild'))

    await rm(publicFile)
    await waitFor(async () => (await text(`${base}/assets/files/watch.txt`)).response.status === 404)

    const hmr = await text(`${base}/__snz/hmr.js`)
    expect(hmr.body).toContain('location.reload()')
    expect(hmr.body).toContain("addEventListener('build-error'")
    expect(hmr.body).not.toContain('snzBuilding')

    // A broken build serves the error page with the HMR client, so the next good build reloads it.
    await writeFile(page, "<Missing title='x' />")
    await waitFor(async () => (await text(docs)).response.status === 500)
    const broken = await text(docs)
    expect(broken.body).toContain('src/pages/docs.html')
    expect(broken.body).toMatch(hmrScript)
    // Files of the last good build that are not pages stay available.
    expect((await text(`${base}/robots.txt`)).response.status).toBe(200)
    await writeFile(page, '<h1>Fixed</h1>')
    await waitFor(async () => (await text(docs)).body.includes('>Fixed</h1>'))
    // The error document connects after the repair. A connection from the repaired page stays idle.
    await waitFor(async () => (await handshake(base, broken.body)).startsWith('event: reload\n'))
    expect(await handshake(base, (await text(docs)).body)).toStartWith('event: hello\n')

    const cms = join(dir, '.pages.yml')
    await writeFile(cms, 'media:\n  input: ../outside\n')
    await waitFor(async () => (await text(docs)).body.includes('Invalid PagesCMS media.input'))
    await rm(cms)
    await waitFor(async () => (await text(docs)).body.includes('>Fixed</h1>'))
  }, 40_000)

  test('rebuilds a save made after the first build read its files and before the URL', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src', 'pages', 'docs.html')
    await writeFile(page, '<h1>First</h1>')
    // The first build runs in full, then stays open until the test has saved.
    const gate = await tempDir('snz-dev-gate-')
    await writeFile(
      join(gate, 'bun'),
      `#!/bin/sh
"${process.execPath}" "$@"
code=$?
if [ ! -e "${gate}/built" ]; then
  touch "${gate}/built"
  while [ ! -e "${gate}/release" ]; do sleep 0.02; done
fi
exit $code
`,
      { mode: 0o755 },
    )
    const dev = spawnDev(dir, { preload: await watchProbe(gate) })
    try {
      await waitFor(() => Bun.file(join(gate, 'built')).exists())
      expect(await Bun.file(join(dir, 'dist', 'docs', 'index.html')).text()).toContain('First')
      await writeFile(page, '<h1>Saved while building</h1>')
    } finally {
      await writeFile(join(gate, 'release'), '')
    }

    const docs = `${await dev.ready}/docs/`
    await waitFor(async () => (await text(docs)).body.includes('Saved while building'))
    await untilQuiet(dev)
    expect(dev.count('built ')).toBe(2)
  }, 40_000)

  test('rebuilds saves, renames and deletions when every watch event is lost', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src', 'pages', 'docs.html')
    await writeFile(page, '<h1>First</h1>')
    const stamp = new Date('2024-01-01')
    await utimes(page, stamp, stamp)
    const dev = spawnDev(dir, {
      preload: await watchProbe(),
      env: { DROP_EVENTS: '1', SLOW_SCAN: join(dir, 'src/pages') },
    })
    const base = await dev.ready
    await writeFile(page, '<h1>Later</h1>')
    await utimes(page, stamp, stamp)
    await waitFor(async () => (await text(`${base}/docs/`)).body.includes('Later'))

    await rename(page, join(dir, 'src', 'pages', 'guide.html'))
    await waitFor(async () => (await text(`${base}/guide/`)).body.includes('Later'))
    expect((await text(`${base}/docs/`)).response.status).toBe(404)
    await waitFor(async () => dev.output().includes('[slow scan]'))
    await rm(join(dir, 'src', 'pages', 'guide.html'))
    await waitFor(async () => (await text(`${base}/guide/`)).response.status === 404)
  }, 40_000)

  test('sees edits in a linked component directory even when no watch event arrives', async () => {
    const dir = await makeDevProject()
    const components = join(dir, 'src/components')
    const shared = join(dir, 'shared-components')
    await rename(components, shared)
    await symlink(shared, components, 'dir')
    const card = join(shared, 'Card.html')
    await writeFile(card, '<p>Version one</p>')
    await writeFile(join(dir, 'src/pages/docs.html'), '<h1>Docs</h1><Card />')
    const dev = spawnDev(dir, { preload: await watchProbe(), env: { DROP_EVENTS: '1' } })
    const docs = `${await dev.ready}/docs/`
    expect((await text(docs)).body).toContain('Version one')
    await writeFile(card, '<p>Version two</p>')
    await waitFor(async () => (await text(docs)).body.includes('Version two'))
  }, 40_000)

  test('tracks linked and configured hidden image sources without watching outside the project', async () => {
    const dir = await makeDevProject()
    const brand = join(dir, '.brand/dist/images')
    const uploads = join(dir, '.uploads')
    const images = join(dir, 'src/images')
    await mkdir(brand, { recursive: true })
    await mkdir(uploads)
    await symlink(brand, images, 'dir')
    await writeFile(join(dir, '.pages.yml'), 'media:\n  input: .uploads\n')
    const dev = spawnDev(dir, { preload: await watchProbe(), env: { DROP_EVENTS: '1' } })
    const base = await dev.ready
    for (const [name, source] of Object.entries({ logo: brand, photo: uploads })) {
      await writeFile(join(source, name + '.png'), PNG)
      await waitFor(async () => (await fetch(`${base}/assets/images/${name}.webp`)).ok)
    }

    const outside = await tempDir('snz-dev-outside-')
    await rm(images)
    await symlink(outside, images, 'dir')
    await waitFor(async () => (await text(base)).body.includes('Image source root escapes the project'))
    expect(dev.output()).toContain(`[opened] ${brand};`)
    expect(dev.output()).not.toContain(`[opened] ${outside}`)

    await rm(images)
    await symlink(brand, images, 'dir')
    const media = join(dir, 'media')
    await symlink(await tempDir('snz-dev-media-'), media, 'dir')
    await writeFile(join(dir, '.pages.yml'), 'media:\n  input: media\n')
    await waitFor(async () => (await text(base)).body.includes('Image source root escapes the project: media'))
    expect(dev.output()).not.toContain(`[watch] ${media};`)
  }, 40_000)

  test('never opens or lists an image folder that an outside link replaces during a scan', async () => {
    // Each folder, the media.input that names it, and the folder listed right before the swap.
    // src/uploads is also a source folder. The build does not use media here.
    const cases = [
      { name: 'src/images', linked: true },
      { name: 'src/images' },
      { name: 'src/images/nested', after: 'src/images' },
      { name: 'src/uploads', input: 'src/uploads' },
      { name: 'src/uploads', input: 'src/uploads/photos' },
      { name: 'src/uploads', input: 'src/uploads/photos', redirect: true },
      { name: 'assets', input: 'assets/photos', alias: 'src/assets' },
      { name: 'library', input: 'library/photos', alias: 'src/library', missing: true },
      { name: 'pictures', input: 'pictures', alias: 'src/portfolio', child: 'work' },
      { name: 'posts', input: 'posts', alias: 'content/posts' },
      { name: 'media' },
    ]
    await Promise.all(
      cases.map(async ({ name, linked, alias, missing, redirect, child = '', input = 'src/images', after = 'src' }) => {
        const dir = await makeDevProject()
        const target = join(dir, name)
        const outside = await tempDir('snz-dev-outside-')
        const subdir = input.startsWith(name + '/') ? input.slice(name.length + 1) : ''
        if (linked) {
          await mkdir(join(dir, 'shared'))
          await symlink(join(dir, 'shared'), target, 'dir')
        } else await mkdir(join(target, subdir), { recursive: true })
        if (alias) {
          if (alias.startsWith('content/')) await mkdir(join(dir, 'content'))
          if (child) await Promise.all([mkdir(join(target, child)), mkdir(join(outside, child))])
          await symlink(join(target, child), join(dir, alias), 'dir')
        }
        // A second link can put the media input outside its already external parent.
        if (redirect) await symlink(await tempDir('snz-dev-media-'), join(outside, subdir), 'dir')
        else if (subdir && !missing) await mkdir(join(outside, subdir))
        await symlink(dir, join(dir, 'src/project'), 'dir')
        await writeFile(join(dir, '.pages.yml'), `media:\n  input: ${input}\n`)
        const dev = spawnDev(dir, {
          preload: await watchProbe(),
          env: { DROP_EVENTS: '1', SWAP: `${join(dir, after)}|${target}|${outside}` },
        })
        const base = await dev.ready
        await writeFile(join(outside, 'go'), '')
        await waitFor(async () => (dev.output().split('[swapped]')[1] ?? '').split('[scan]').length > 2)
        expect(dev.output()).not.toContain(`[opened] ${outside};`)
        expect(dev.output()).not.toContain('[listed outside]')
        expect(dev.output()).not.toContain('[listed output]')

        await rm(target)
        await mkdir(join(target, subdir), { recursive: true })
        await writeFile(join(target, subdir, 'back.png'), PNG)
        if (name !== 'media') await waitFor(async () => (await fetch(`${base}/assets/images/back.webp`)).ok)
      }),
    )
  }, 40_000)

  test.each(['post edits', 'collection link', 'collection target', 'content link'])(
    'recovers a linked content collection after %s',
    async (change) => {
      const dir = await makeDevProject()
      const library = await tempDir('snz-dev-shared-posts-')
      const posts = join(library, 'posts')
      const content = join(dir, 'content')
      const collection = join(content, 'posts')
      await mkdir(posts)
      if (change === 'content link') await symlink(library, content, 'dir')
      else {
        await mkdir(content)
        await symlink(posts, collection, 'dir')
      }
      await mkdir(join(dir, 'src/templates'))
      await writeFile(join(dir, 'src/components/Section.html'), '<section>{{slot}}</section>')
      await writeFile(join(dir, 'src/templates/post.html'), '<h1>{{title}}</h1>{{body}}')
      const file = join(posts, 'hello.md')
      const post = '---\ntitle: Hello\ndescription: A post.\ndate: 2026-01-01\n---\n'
      await writeFile(file, post + 'First version')
      if (change !== 'post edits') {
        const moved = change === 'content link' ? content : change === 'collection link' ? collection : posts
        const dev = await swapDuringBuild(dir, moved)
        const base = await dev.ready
        await waitFor(async () => dev.count('built ') === 2)
        expect((await text(`${base}/feed.json`)).body).toContain('First version')
        return
      }
      const dev = spawnDev(dir, { preload: await watchProbe(), env: { DROP_EVENTS: '1' } })
      const base = await dev.ready
      expect((await text(`${base}/insights/hello/`)).body).toContain('First version')
      await writeFile(file, post + 'Next version')
      await waitFor(async () => (await text(`${base}/insights/hello/index.md`)).body.includes('Next version'))
    },
    40_000,
  )

  test.each(['src/lib', 'vendor/dist', 'node_modules/pkg/lib', 'packages/lib'])(
    'rebuilds imported modules through %s after a same-size replacement',
    async (folder) => {
      const dir = await makeDevProject()
      const lib = join(dir, folder)
      await mkdir(lib, { recursive: true })
      if (folder !== 'src/lib') await symlink(lib, join(dir, 'src/lib'), 'dir')
      const photos = join(lib, 'photos')
      await mkdir(photos)
      await writeFile(join(dir, '.pages.yml'), 'media:\n  input: src/lib/photos\n')
      const shared = join(dir, 'shared')
      await mkdir(shared)
      const more = join(lib, 'more')
      await symlink(shared, more, 'dir')
      await symlink(lib, join(lib, 'loop'), 'dir')
      const linked = join(shared, 'option.ts')
      await writeFile(linked, 'window.option = "before"')
      for (const option of ['ink', 'blue']) {
        await mkdir(join(lib, option))
        await writeFile(join(lib, option, 'option.ts'), `window.option = "${option}"`)
      }
      await writeFile(join(dir, 'src/app.ts'), 'import "./lib/value"; import "./lib/more/option"')
      const module = join(lib, 'value.ts')
      await writeFile(module, 'window.value = "first"')
      const base = await spawnDev(dir).ready
      const script = async () => {
        const match = (await text(base)).body.match(/src="(\/assets\/js\/app\.[a-f0-9]+\.js)"/)
        return match && (await text(base + match[1])).body
      }
      expect(await script()).toContain('first')
      await writeFile(module + '.next', 'window.value = "later"')
      await rename(module + '.next', module)
      await waitFor(async () => !!(await script())?.includes('later'))
      expect((await text(base + '/assets/js/lib/value.ts')).response.status).toBe(404)
      await writeFile(join(photos, 'inside.png'), PNG)
      await waitFor(async () => (await fetch(base + '/assets/images/inside.webp')).ok)
      await writeFile(linked, 'window.option = "edited"')
      await waitFor(async () => !!(await script())?.includes('edited'))
      expect((await text(base + '/assets/js/lib/more/option.ts')).response.status).toBe(404)
      for (const option of ['ink', 'blue']) {
        await symlink(join(lib, option), more + '.next', 'dir')
        await rename(more + '.next', more)
        await waitFor(async () => !!(await script())?.includes(option))
      }
    },
    40_000,
  )

  test('a steady stream of log events cannot postpone a real edit indefinitely', async () => {
    const dir = await makeDevProject()
    const dev = spawnDev(dir, { preload: await watchProbe(), env: { NOISY_WATCH: dir } })
    const base = await dev.ready
    await waitFor(async () => dev.output().includes('[streaming]'))
    await writeFile(join(dir, 'src/pages/docs.html'), '<h1>During log events</h1>')
    await waitFor(async () => (await text(`${base}/docs/`)).body.includes('During log events'))
  }, 40_000)

  test.each(['ignored file', 'source edit'])(
    'keeps the first retry prompt and backs off only on folder churn (%s)',
    async (change) => {
      const dir = await makeDevProject()
      const gate = await tempDir('snz-dev-churn-')
      await writeFile(
        join(gate, 'bun'),
        `#!/bin/sh
if [ "$2" = "--stage-page" ]; then exec "${process.execPath}" "$@"; fi
if [ ! -e src/pages/.first ]; then touch src/pages/.first
elif [ ! -e src/pages/.second ]; then
  touch src/pages/.second
  "${process.execPath}" "$@" || exit $?
  if [ "${change}" = "source edit" ]; then echo '<h1>Saved</h1>' > src/pages/docs.html; fi
  exit 0
else touch "${gate}/retry"
fi
exec "${process.execPath}" "$@"
`,
        { mode: 0o755 },
      )
      const dev = spawnDev(dir, {
        preload: await watchProbe(gate),
        env: {
          DROP_EVENTS: change === 'ignored file' ? '1' : '',
          TRACE_SCANS: join(dir, 'src/pages'),
        },
      })
      const base = await dev.ready
      await waitFor(async () => dev.count('built ') === 3)
      // Count scans before each build so a slow machine cannot fail a wall-clock deadline.
      const scans = dev
        .output()
        .split('built ', 3)
        .map((part) => part.split('[scan]').length - 1)
      if (change === 'source edit') {
        expect(scans).toEqual([1, 1, 1])
        expect((await text(base + '/docs/')).body).toContain('Saved')
      } else {
        expect(scans.slice(0, 2)).toEqual([1, 1])
        const second = Bun.file(join(dir, 'src/pages/.second')).lastModified
        expect(Bun.file(join(gate, 'retry')).lastModified - second).toBeGreaterThanOrEqual(1000)
      }
    },
    40_000,
  )

  test('builds a burst of saves together and stays idle without one', async () => {
    const dir = await makeDevProject()
    const page = join(dir, 'src', 'pages', 'docs.html')
    await writeFile(page, '<h1>First</h1>')
    // A project link can lead back to the output, including through its parent.
    await symlink(join(dir, 'dist'), join(dir, 'src/latest'), 'dir')
    await symlink(dir, join(dir, 'src/project'), 'dir')
    const cache = join(dir, 'node_modules/.cache/sttc')
    // The first build creates the cache alongside an existing dependency.
    await mkdir(join(dir, 'node_modules/pkg/photos'), { recursive: true })
    await writeFile(join(dir, 'node_modules/pkg/photos/photo.png'), PNG)
    await writeFile(join(dir, '.pages.yml'), 'media:\n  input: node_modules/pkg/photos\n')
    await symlink(cache, join(dir, 'src/cache'), 'dir')
    const dev = spawnDev(dir)
    const base = await dev.ready
    // Redirected dev output in the project root must not count as a change.
    await writeFile(join(dir, 'dev.log'), dev.output())
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'image.json'), '{}')
    await writeFile(join(dir, 'src/.draft'), '')
    await writeFile(join(dir, '.env.swp'), '')
    await symlink(join(dir, 'dist'), join(dir, 'src/current'), 'dir')
    await untilQuiet(dev)
    expect(dev.count('built ')).toBe(1)

    for (let save = 1; save <= 30; save++) await writeFile(page, `<h1>Save ${save}.</h1>`)
    await waitFor(async () => (await text(`${base}/docs/`)).body.includes('Save 30.'))
    await untilQuiet(dev)
    // One build can start inside the burst and one follows it.
    expect(dev.count('built ')).toBeLessThanOrEqual(3)
  }, 40_000)

  test('reports a watcher that cannot start and exits without a URL', async () => {
    const dir = await makeDevProject()
    const path = join(dir, 'src', 'pages')
    const dev = spawnDev(dir, { preload: await watchProbe(), env: { FAIL_WATCH: path } })
    await expect(dev.ready).rejects.toThrow(`watch failed for ${path}: fixture watch limit`)
    expect(await dev.exited).toBe(1)
    expect(dev.count('watch failed for')).toBe(1)
    expect(dev.output()).not.toContain('http://')
  }, 40_000)

  test('reports a watcher that fails later once and still rebuilds edits there', async () => {
    const dir = await makeDevProject()
    const files = join(dir, 'src', 'files')
    const dev = spawnDev(dir, { preload: await watchProbe(), env: { FAIL_WATCH: files } })
    const base = await dev.ready
    await mkdir(files)
    for (const name of ['one', 'two']) {
      await writeFile(join(files, `${name}.txt`), name)
      await waitFor(async () => (await text(`${base}/assets/files/${name}.txt`)).body === name)
    }
    // Drain both streams before counting attempts and checking for duplicate warnings.
    dev.kill()
    await dev.exited
    expect(dev.count(`[watch] ${files};`)).toBeGreaterThan(1)
    expect(dev.count(`watch failed for ${files}: fixture watch limit`)).toBe(1)
    expect(dev.count('Edits there rebuild on the next scan.')).toBe(1)
  }, 40_000)

  test.each(['intermediate link', 'external target', 'external alias', 'alias directory', 'linked parent'])(
    'restores a linked page directory after its %s moves',
    async (part) => {
      const dir = await makeDevProject()
      const pages = join(dir, 'src/pages')
      const internal = part === 'intermediate link'
      const sources = internal ? dir : await tempDir('snz-dev-library-')
      const library = join(sources, 'library')
      await rename(pages, library)
      const links = join(dir, 'links')
      const alias = join(links, 'library')
      if (part === 'linked parent') await symlink(sources, links, 'dir')
      else {
        await mkdir(links)
        await symlink(internal ? '../library' : library, alias, 'dir')
      }
      await symlink(alias, pages, 'dir')
      let moved = alias
      if (part === 'external target') moved = library
      if (part === 'alias directory' || part === 'linked parent') moved = links
      const dev = await swapDuringBuild(dir, moved)
      const home = await dev.ready
      await waitFor(async () => (await text(home)).body.includes('Before rebuild'))
      expect((await text(home)).response.status).toBe(200)
    },
    40_000,
  )

  test('recovers modules nested under a linked directory with no files of its own', async () => {
    const dir = await makeDevProject()
    const library = join(await tempDir('snz-dev-library-'), 'library')
    await mkdir(join(library, 'nested'), { recursive: true })
    await writeFile(join(library, 'nested/module.ts'), 'window.fromLibrary = 42')
    await symlink(library, join(dir, 'src/lib'), 'dir')
    await writeFile(join(dir, 'src/app.ts'), 'import "./lib/nested/module.ts"')
    const dev = await swapDuringBuild(dir, library)
    const home = await dev.ready
    await waitFor(async () => (await text(home)).body.includes('Before rebuild'))
    expect((await text(home)).response.status).toBe(200)
  }, 40_000)

  test('restores a nested route hidden for one successful build', async () => {
    const dir = await makeDevProject()
    const docs = join(dir, 'src/pages/guide/docs')
    await mkdir(docs, { recursive: true })
    await writeFile(join(docs, 'article.html'), '<h1>Restored route</h1>')
    const dev = await swapDuringBuild(dir, docs)
    const home = await dev.ready
    await waitFor(async () => dev.count('built ') === 2)
    expect((await text(`${home}/guide/docs/article/`)).body).toContain('Restored route')
  }, 40_000)

  test.each(['present', 'linked', 'indirect', 'missing'])(
    'restores a media folder that was %s before the failed build',
    async (state) => {
      const dir = await makeDevProject()
      const uploads = join(dir, 'assets', 'uploads')
      const photos = join(uploads, 'photos')
      const missing = state === 'missing'
      await mkdir(missing ? join(dir, 'assets') : photos, { recursive: true })
      if (!missing) await writeFile(join(photos, 'two.png'), PNG)
      const alias = join(dir, 'links', 'alias')
      if (state === 'indirect') {
        await mkdir(join(dir, 'links'))
        await symlink('../assets/uploads/photos', alias, 'dir')
        await symlink(alias, join(dir, 'src/images'), 'dir')
      } else if (state === 'linked') await symlink(photos, join(dir, 'src/images'), 'dir')
      else await writeFile(join(dir, '.pages.yml'), 'media:\n  input: assets/uploads/photos\n')
      const dev = await swapDuringBuild(dir, state === 'indirect' ? alias : uploads)
      const home = await dev.ready
      await waitFor(async () => dev.output().includes('Image source root escapes the project'))
      await waitFor(async () => (await text(home)).response.status === 200)
      expect((await fetch(`${home}/assets/images/two.webp`)).status).toBe(missing ? 404 : 200)
    },
    40_000,
  )

  test('follows replaced directories and nested PagesCMS media through config errors', async () => {
    const dir = await makeDevProject()
    const photos = join(dir, 'assets', 'uploads', 'photos')
    const secret = join(dir, '.private', 'uploads')
    const config = `media:
  - name: photos
    input: assets/uploads/photos
  - name: private
    input: .private/uploads
`
    await writeFile(join(dir, '.pages.yml'), config)
    await mkdir(secret, { recursive: true })
    const dev = spawnDev(dir, { preload: await watchProbe() })
    const base = await dev.ready
    const home = `${base}/`
    const status = async (name: string) => (await fetch(`${base}/assets/images/${name}.webp`)).status

    await mkdir(photos, { recursive: true })
    await writeFile(join(photos, 'one.png'), PNG)
    await waitFor(async () => (await status('one')) === 200)
    await waitFor(async () => dev.count(`[watch] ${photos};`) === 1)

    // The new directory is complete before it takes the old one's place.
    await mkdir(`${photos}-next`)
    await writeFile(join(`${photos}-next`, 'two.png'), PNG)
    await rename(photos, `${photos}-previous`)
    await rename(`${photos}-next`, photos)
    await waitFor(async () => (await status('two')) === 200 && (await status('one')) === 404)
    await waitFor(async () => dev.count(`[watch] ${photos};`) === 2)
    expect(dev.count(`[close] ${photos};`)).toBe(1)

    await writeFile(join(dir, '.pages.yml'), 'media:\n  input: ../outside\n')
    // An in-flight build can report the bad config before the watcher has rescanned it.
    await waitFor(
      async () =>
        dev.count(`[close] ${photos};`) === 2 && (await text(home)).body.includes('Invalid PagesCMS media.input'),
    )
    expect(await status('two')).toBe(200)
    await writeFile(join(dir, '.pages.yml'), config)
    await waitFor(async () => dev.count(`[watch] ${photos};`) === 3 && (await text(home)).response.status === 200)

    // The same config becomes invalid, then valid, through the directory alone.
    await rename(photos, `${photos}-next`)
    await symlink(await tempDir('snz-dev-outside-'), photos)
    await waitFor(async () => (await text(home)).body.includes('Image source root escapes the project'))
    await rm(photos)
    await rename(`${photos}-next`, photos)
    await waitFor(async () => (await text(home)).response.status === 200 && (await status('two')) === 200)

    await untilQuiet(dev)
    expect(dev.output()).not.toContain(`[watch] ${secret}`)
    expect(dev.output()).not.toContain('watch failed for')
  }, 40_000)

  test('serves built pages, refuses traversal, and 404s unknown routes', async () => {
    const { root, repo } = await makeBuiltSite()
    const { url: base, stop } = await startServer(root, repo, 'dev')
    stops.push(stop)

    const home = await text(`${base}/`)
    expect(home.response.status).toBe(200)
    expect(home.body).toContain('<main>')
    expect(home.body).toMatch(hmrScript)

    const notFoundPage = await text(`${base}/404/index.html`)
    expect(notFoundPage.response.status).toBe(200)
    expect(notFoundPage.body).toContain('Not found')
    expect(notFoundPage.body).toMatch(hmrScript)

    expect((await text(`${base}/routes/not-real.html`)).response.status).toBe(404)

    for (const url of [`${base}/docs/`, `${base}/docs`]) {
      const docs = await text(url)
      expect(docs.response.status).toBe(200)
      expect(docs.body).toMatch(hmrScript)
      expect(docs.body.replace(hmrScript, '')).toBe(await Bun.file(join(root, 'dist', 'docs', 'index.html')).text())
    }

    const notFound = await text(`${base}/not-real/`)
    expect(notFound.response.status).toBe(404)
    expect(notFound.body).toContain('Not found')
    expect(notFound.body).toMatch(hmrScript)

    await expectNotFound(base, root, (body) => body.replace(hmrScript, ''))
  }, 40_000)

  test('preview stays inside dist and serves the 404 page for unknown routes', async () => {
    const { root, repo } = await makeBuiltSite()
    const { url: base, stop } = await startServer(root, repo, 'preview')
    stops.push(stop)

    expect((await text(`${base}/`)).response.status).toBe(200)
    for (const url of [`${base}/docs/`, `${base}/docs`]) {
      expect((await text(url)).body).toBe(await Bun.file(join(root, 'dist', 'docs', 'index.html')).text())
    }
    await expectNotFound(base, root, (body) => body)

    const notFound = await text(`${base}/does-not-exist/`)
    expect(notFound.response.status).toBe(404)
    expect(notFound.body).toBe(await Bun.file(join(root, 'dist', '404', 'index.html')).text())
  }, 40_000)
})
