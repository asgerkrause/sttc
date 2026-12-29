import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const pages = [
  {
    path: '/',
    file: 'index',
    title: 'Phase Fold',
    copy: 'We make moving identities for record labels and independent venues.',
  },
  {
    path: '/orbit/',
    file: 'orbit',
    title: 'Orbit Radio',
    copy: 'Fifteen loops turn a single note into a station ident for Orbit Radio.',
  },
]
export const before = 'Case study'
export const after = 'Orbit Radio'
const cli = join(import.meta.dir, '../../cli/sttc.ts')

function time(cwd: string, ...args: string[]) {
  const start = performance.now()
  const proc = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', SNZ_DEV: undefined },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  assert.equal(proc.exitCode, 0, args.join(' '))
  return Math.round(performance.now() - start)
}

export function prepare(root: string, stack: 'sttc' | 'astro') {
  const sttc = stack === 'sttc'
  const dir = join(root, stack)
  mkdirSync(dir)
  if (sttc) {
    time(root, cli, 'create', stack)
    rmSync(join(dir, 'src/app.ts'))
  } else {
    for (const name of ['package.json', 'bun.lock'])
      copyFileSync(join(import.meta.dir, '../marketing/sites/astro', name), join(dir, name))
  }
  const installMs = sttc ? null : time(dir, 'install', '--frozen-lockfile')
  const files: Record<string, number> = {}
  function write(path: string, source: string) {
    writeFileSync(join(dir, path), source)
    files[path] = Buffer.byteLength(source)
  }
  const assets = sttc ? 'src/files' : 'public/assets/files'
  mkdirSync(join(dir, assets), { recursive: true })
  mkdirSync(join(dir, 'src/pages'), { recursive: true })
  for (const [source, path] of [
    ['studio.css', 'src/styles.css'],
    ['booking.js', 'src/app.js'],
    ['orbit.svg', 'src/files/orbit.svg'],
  ])
    write(sttc ? path : assets + '/' + source, readFileSync(join(import.meta.dir, source), 'utf8'))
  if (sttc)
    write(
      'src/site.json',
      JSON.stringify({
        name: 'Phase Fold',
        url: 'https://studio.invalid',
        description: pages[0].copy,
        locale: 'en',
        scroll: 'native',
      }),
    )
  const layout = sttc ? 'src/shell.html' : 'src/Layout.astro'
  write(
    layout,
    `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${sttc ? '<script src="/router.js" type="module"></script><script src="/assets/js/app.js" type="module"></script>' : '<title>{Astro.props.title}</title><link rel="stylesheet" href="/assets/files/studio.css"><script is:inline type="module" src="/assets/files/booking.js"></script>'}
</head><body>
<nav><a href="/">Phase Fold</a><a href="/orbit/">${before}</a></nav>
<main>${sttc ? '' : '<slot />'}</main>
</body></html>`,
  )
  for (const { file, title, copy } of pages) {
    const body = `<img width="640" height="560" src="/assets/files/orbit.svg" alt="Ink loops around a cream disc on vermilion">
<div><h1>${title}</h1><p>${copy}</p>
<form action="/booking" method="post">
<label for="email">Email for a 20-minute studio call</label>
<input id="email" name="email" type="email" autocomplete="email" required>
<button disabled>Book a call</button><output tabindex="-1"></output>
</form></div>`
    write(
      'src/pages/' + file + (sttc ? '.html' : '.astro'),
      sttc
        ? `<head><SEO title="${title}" description="${copy}" /></head>\n${body}`
        : `---\nimport Layout from '../Layout.astro'\n---\n<Layout title="${title}">${body}</Layout>`,
    )
  }
  function build(label: string) {
    if (label === after) {
      const initial = readFileSync(join(dir, layout), 'utf8')
      assert.equal(initial.split(before).length, 2)
      writeFileSync(join(dir, layout), initial.replace(before, after))
    }
    return time(dir, sttc ? cli : 'node_modules/astro/bin/astro.mjs', 'build')
  }
  return { dir, files, installMs, build }
}
