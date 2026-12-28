import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises'
import { cpus, loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { $ } from 'bun'
import { chromium, type Page } from 'playwright-core'
import { observe } from '../incremental/observe'
import { summarize } from '../performance/checks'
import { childPath } from '../performance/process'
import { check, checkBuild, notice, original, site, type Stack } from './site'

const repo = resolve(import.meta.dir, '../../..')
const dir = await mkdtemp(join(tmpdir(), 'astro-edit-'))
console.log(dir)
const log = (data: Record<string, unknown>) => appendFile(join(dir, 'raw.jsonl'), JSON.stringify(data) + '\n')
const pairs = process.argv.includes('--smoke') ? 1 : 30
const env = {
  ...process.env,
  PATH: childPath(),
  ASTRO_TELEMETRY_DISABLED: '1',
  SNZ_DEV: undefined,
  HOST: '127.0.0.1',
  PORT: '0',
  NO_COLOR: '1',
}
const child = Bun.spawnSync(['bun', '--version'], { env }).stdout.toString().trim()
assert.equal(child, Bun.version)
const astro = join(dir, 'node_modules/astro')
const samples = new Map<string, number[]>()

function launch(root: string, stack: Stack, mode: 'build' | 'dev') {
  const command =
    stack === 'astro'
      ? [
          join(astro, 'bin/astro.mjs'),
          mode,
          ...(mode === 'dev' ? ['--ignore-lock', '--host', '127.0.0.1', '--port', '0'] : []),
        ]
      : mode === 'dev'
        ? [join(repo, 'framework/dev.ts')]
        : [join(repo, 'framework/cli/sttc.ts'), mode]
  return Bun.spawn([process.execPath, ...command], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
}

// Calibrate before launch on about:blank and before each save, including across reloads.
async function clock(page: Page) {
  let roundTripMs = Infinity
  let offset = 0
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    const epoch = await page.evaluate(() => performance.timeOrigin + performance.now())
    const end = performance.now()
    if (end - start < roundTripMs) {
      roundTripMs = end - start
      offset = epoch - (start + end) / 2
    }
  }
  return { roundTripMs, offset }
}

async function sample(page: Page, size: number, pair: number, stack: Stack, order: number) {
  const id = { size, pair, stack, order }
  const root = await mkdtemp(join(dir, stack + '-'))
  let phase = 'build'
  let stdout = ''
  let stderr = ''
  async function record(ms: number, details: Record<string, unknown>) {
    assert.ok(ms > 0)
    const key = [size, stack, phase].join('/')
    const values = samples.get(key) ?? []
    values.push(ms)
    samples.set(key, values)
    await log({ ...id, phase, ms, ...details })
  }
  try {
    await log({ ...id, load: loadavg() })
    await site(join(root, 'production'), size, stack)
    const production = join(root, 'production')
    const start = performance.now()
    const build = launch(production, stack, 'build')
    const [exit, out, err] = await Promise.all([
      build.exited,
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
    ])
    const wall = performance.now() - start
    stdout = out
    stderr = err
    assert.equal(exit, 0, err)
    checkBuild(production, size)
    await record(wall, { checked: size })

    phase = 'ready'
    const dev = join(root, 'dev')
    const files = await site(dev, size, stack)
    await page.addInitScript(observe)
    const ready = Promise.withResolvers<string>()
    const calibration = await clock(page)
    stdout = ''
    const launched = performance.now()
    const server = launch(dev, stack, 'dev')
    const errors = new Response(server.stderr).text()
    const output = (async () => {
      for await (const chunk of server.stdout.pipeThrough(new TextDecoderStream())) {
        stdout += chunk
        const url = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
        if (url) ready.resolve(url)
      }
      ready.reject(new Error('server exited'))
    })()
    const timeout = setTimeout(() => ready.reject(new Error('server timeout')), 30000)
    try {
      const url = (await ready.promise) + '/rooms/'
      const response = await page.goto(url)
      assert.ok(response?.ok())
      let paragraph = original
      let shared = notice
      async function frame(text: string, since: number, timing: Awaited<ReturnType<typeof clock>>, before?: number) {
        const handle = await page.waitForFunction((value) => {
          const epoch = window.editFrames?.get(value)
          return epoch && { epoch, origin: performance.timeOrigin }
        }, text)
        const result = await handle.jsonValue()
        assert.ok(result)
        const ms = result.epoch - timing.offset - since
        assert.equal(page.url(), url)
        assert.deepEqual(await page.locator('#rooms > h1, #rooms > p, #rooms > aside').allInnerTexts(), [
          'Rooms',
          paragraph,
          shared,
        ])
        const fresh = await fetch(url, { signal: AbortSignal.timeout(10000) })
        assert.ok(fresh.ok)
        check(await fresh.text(), 'rooms', paragraph, shared)
        if (phase === 'shared') {
          const childRoute = await fetch(url + '1/', { signal: AbortSignal.timeout(10000) })
          assert.ok(childRoute.ok)
          check(await childRoute.text(), 'rooms/1', original, shared)
        }
        await record(ms, {
          text,
          roundTripMs: timing.roundTripMs,
          update: before === undefined ? 'navigation' : before === result.origin ? 'patch' : 'reload',
        })
      }
      await frame(original, launched, calibration)
      for (const [kind, path, next] of [
        ['first', files.page, 'Breakfast starts at nine'],
        ['warm', files.page, 'Breakfast starts at ten'],
        ['shared', files.component, 'Check in at two'],
      ]) {
        phase = kind
        const previous = kind === 'shared' ? shared : paragraph
        const source = readFileSync(path, 'utf8')
        assert.equal(source.split(previous).length, 2)
        const edited = source.replace(previous, next)
        if (kind === 'shared') shared = next
        else paragraph = next
        const before = await page.evaluate(() => performance.timeOrigin)
        const timing = await clock(page)
        const save = performance.now()
        writeFileSync(path, edited)
        await frame(next, save, timing, before)
        assert.equal(server.exitCode, null, 'dev exited unexpectedly')
      }
    } finally {
      clearTimeout(timeout)
      server.kill()
      await server.exited
      await output
      stderr = await errors
    }
    await rm(root, { recursive: true })
  } catch (error) {
    await log({ ...id, phase, root, stdout, stderr, failure: String(error) })
    throw error
  }
}

for (const file of ['package.json', 'bun.lock'])
  await cp(join(import.meta.dir, '../marketing/sites/astro', file), join(dir, file))
await $`bun install --frozen-lockfile`.cwd(dir).env(env)
const version = (await Bun.file(join(astro, 'package.json')).json()).version
assert.equal(version, '7.5.3')
const browser = await chromium.launch()
try {
  await log({
    revision: (await $`git rev-parse HEAD`.cwd(repo).text()).trim(),
    bun: Bun.version,
    child,
    astro: version,
    chromium: browser.version(),
    cpu: cpus()[0].model,
    pairs,
  })
  for (const size of [4, 1000]) {
    for (let pair = 1; pair <= pairs; pair++) {
      const stacks: Stack[] = ['sttc', 'astro']
      if (pair % 2 === 0) stacks.reverse()
      for (const [order, stack] of stacks.entries()) {
        const page = await browser.newPage()
        try {
          await sample(page, size, pair, stack, order)
        } finally {
          await page.close()
        }
      }
    }
  }
  const summary = Object.fromEntries(
    Array.from(samples, ([key, values]) => [key, { n: values.length, ...summarize(values) }]),
  )
  await log({ summary })
  console.log(JSON.stringify(summary))
  await rm(join(dir, 'node_modules'), { recursive: true })
} finally {
  await browser.close()
}
