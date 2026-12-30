import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from '../../build/index'
import { createBuildContext } from '../../build/build-context'

export async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'sttc-browser-'))
  const repo = resolve(import.meta.dir, '../../..')
  async function write(path: string, content: string) {
    const target = join(root, 'src', path)
    await mkdir(resolve(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  try {
    for (const dir of ['images', 'videos', 'files', 'styles']) await mkdir(join(root, 'src', dir), { recursive: true })
    await write(
      'site.json',
      JSON.stringify({
        name: 'Browser fixture',
        url: 'https://example.com',
        description: 'Synthetic browser behavior fixture.',
        locale: 'en',
        scroll: 'lenis',
      }),
    )
    await write(
      'shell.html',
      `<!doctype html><html lang="en" data-scroll="{{scroll}}"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,">
<script src="/router.js" type="module"></script><script src="/assets/js/scroll.js" defer></script><script src="/assets/js/app.js" type="module"></script>
</head><body><Header /><main></main></body></html>`,
    )
    await write(
      'components/Header.html',
      `<header><button data-snz-agent aria-label="Menu" aria-controls="menu" aria-expanded="false">Menu</button><nav id="menu"><a data-snz-agent aria-label="Docs" href="/docs/">Docs</a><a href="#target">Jump</a></nav></header>
<script>el.dataset.mounts = String(Number(el.dataset.mounts || 0) + 1)</script>`,
    )
    await write(
      'components/Probe.html',
      `<article><button data-snz-track="Probe" data-snz-track-location="main">Track</button></article>
<script>el.dataset.mounts = String(Number(el.dataset.mounts || 0) + 1)</script>`,
    )
    for (const [path, title] of [
      ['index.html', 'Home'],
      ['docs.html', 'Docs'],
    ]) {
      await write(
        `pages/${path}`,
        `<section id="intro"><h1>${title}</h1><Probe /><a href="/">Home</a><a href="/docs/">Read docs</a><a href="#target">Go to target</a></section><section id="target"><h2>Target</h2></section>`,
      )
    }
    // Inner is the root of Outer, so one element carries both components.
    const mount = (name: string) =>
      `<script>el.dataset.${name} = String(Number(el.dataset.${name} || 0) + 1); return () => { el.dataset.${name} = 'cleaned' }</script>`
    await write('components/Inner.html', `<p>Shared root</p>\n${mount('inner')}`)
    await write('components/Outer.html', `<Inner />\n${mount('outer')}`)
    await write('pages/shared.html', '<section id="shared"><h1>Shared</h1><Outer /><Inner /></section>')
    await write('pages/404.html', '<section id="missing"><h1>Fixture not found</h1><a href="/">Home</a></section>')
    await write('app.ts', 'export {}\n')
    await write('app/agent.js', await readFile(join(repo, 'framework/runtime/agent.js'), 'utf8'))
    await write(
      'styles.css',
      ':root{color-scheme:light}body{margin:0}#intro{min-height:150vh}#target{min-height:100vh}html.js header button[aria-expanded="false"]+nav{display:none}',
    )
    for (const path of ['app/scroll.js', 'app/vendor/lenis.min.js', 'styles/lenis.css']) {
      await write(path, await readFile(join(repo, 'templates/default/src', path), 'utf8'))
    }
    await build({ context: createBuildContext({ rootDir: root }) })
    return { root, repo, remove: () => rm(root, { recursive: true, force: true }) }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

export async function startServer(root: string, repo: string, mode: 'preview' | 'dev') {
  const child = Bun.spawn([process.execPath, join(repo, 'framework', mode + '.ts')], {
    cwd: root,
    env: { ...Bun.env, PORT: '0', HOST: '127.0.0.1' },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  // Read the bound ephemeral port; no guessed port, sleep, or readiness polling.
  const reader = child.stdout.getReader()
  async function stop() {
    child.kill()
    try {
      // Prepared dev workers inherit stdout and can still use the site after the server exits.
      while (!(await reader.read()).done) continue
    } finally {
      reader.releaseLock()
      await child.exited
    }
  }
  const timeout = setTimeout(() => child.kill(), 15_000)
  try {
    let output = ''
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error(`${mode} exited before readiness: ${output}`)
      output += new TextDecoder().decode(chunk.value)
      const url = output.match(/^(?:preview )?(http:\/\/127\.0\.0\.1:\d+)$/m)?.[1]
      if (url) {
        const response = await fetch(url)
        if (!response.ok) throw new Error(`${mode} readiness HTTP ${response.status}`)
        return { url, stop }
      }
      if (output.length > 4096) output = '…' + output.slice(-4096)
    }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
