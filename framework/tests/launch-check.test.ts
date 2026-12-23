import { afterEach, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { checkEmitContracts } from '../build/check'

const packageRoot = join(import.meta.dir, '..')
const starterSrc = join(packageRoot, '..', 'templates', 'default', 'src')
const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeProject(body: string, site: Record<string, unknown> = {}, head = '') {
  const dir = await mkdtemp(join(tmpdir(), 'snz-launch-'))
  tempDirs.push(dir)
  await mkdir(join(dir, 'src', 'components'), { recursive: true })
  await mkdir(join(dir, 'src', 'pages'), { recursive: true })
  await mkdir(join(dir, 'src', 'images'), { recursive: true })
  // The starter ships a 1×1 placeholder; upscale it so launch fixtures have a real-sized OG master.
  await new Bun.Image(join(starterSrc, 'images', 'og.png'))
    .resize(1200, 630, { fit: 'fill' })
    .png()
    .write(join(dir, 'src', 'images', 'og.png'))

  await writeFile(
    join(dir, 'src', 'site.json'),
    JSON.stringify({
      name: 'Launch Site',
      url: 'https://launch.example.org',
      description: 'Launch-ready fixture for semantic quality checks.',
      locale: 'en',
      image: '/assets/og.webp',
      ...site,
    }),
  )
  await writeFile(
    join(dir, 'src', 'shell.html'),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="/assets/css/styles.css">
  <script src="/router.js" type="module"></script>${head}
</head>
<body><main></main></body>
</html>
`,
  )
  await writeFile(join(dir, 'src', 'styles.css'), 'body{font-family:system-ui}\n')
  await writeFile(join(dir, 'src', 'pages', 'index.html'), body)
  await writeFile(
    join(dir, 'src', 'pages', '404.html'),
    `<head>
  <SEO title="Not found" description="The page you requested does not exist on this launch fixture site." />
</head>
<h1>Not found</h1>
`,
  )
  return dir
}

async function runCli(dir: string, ...args: string[]) {
  const proc = Bun.spawn(['bun', join(packageRoot, 'cli', 'sttc.ts'), ...args], {
    cwd: dir,
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

async function runDoctorLaunch(dir: string) {
  return runCli(dir, 'doctor', '--launch')
}

describe('launch doctor gate', () => {
  test('passes launch-ready semantic fixture and accepts decorative alt', async () => {
    const dir = await makeProject(`<head>
  <SEO title="Home" description="Launch fixture home page with specific helpful description for visitors." />
</head>
<h1>Launch fixture</h1>
<p><a href="/">Return to launch fixture home</a></p>
<img src="/assets/og.webp" alt="">
`)

    const result = await runDoctorLaunch(dir)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('launch check ok')
    expect(result.stderr).not.toContain('image missing alt')
  })

  test('rejects a failed build at launch until a fresh build replaces the last good output', async () => {
    const home = '<h1>Home</h1>'
    const dir = await makeProject(home)
    const source = join(dir, 'src/pages/index.html')
    const marker = join(dir, 'dist/__build-error.html')
    expect((await runDoctorLaunch(dir)).code).toBe(0)
    const output = await readFile(join(dir, 'dist/index.html'), 'utf8')
    await writeFile(source, home + '<a href="/missing/">Broken</a>')
    expect((await runCli(dir, 'build')).code).toBe(1)
    expect(await Bun.file(marker).exists()).toBe(true)
    expect(await readFile(join(dir, 'dist/index.html'), 'utf8')).toBe(output)

    const args = ['check', '--skip-build', '--launch', '--allow-broken-links']
    const stale = await runCli(dir, ...args)
    expect(stale.code).toBe(1)
    expect(stale.stderr).toContain('dist/__build-error.html')
    const json = await runCli(dir, ...args, '--json')
    expect(json.code).toBe(1)
    expect(JSON.parse(json.stdout)).toMatchObject({ version: 1, command: 'check', outcome: 'failure' })
    expect(json.stdout).toContain('dist/__build-error.html')
    await writeFile(source, home)
    expect((await runDoctorLaunch(dir)).code).toBe(0)
    expect(await Bun.file(marker).exists()).toBe(false)
  })

  test('distinguishes untouched scaffold descriptions from short authored copy at launch', async () => {
    const dir = await makeProject('<head><SEO description="..." /></head><h1>Home</h1>')
    const page = join(dir, 'src/pages/post.html')
    await writeFile(page, '<head><SEO description="TODO" /></head><h1>Post</h1>')
    expect((await runCli(dir, 'check')).code).toBe(0)
    const stubs = await runDoctorLaunch(dir)
    expect(stubs.code).toBe(1)
    expect(stubs.stderr.match(/scaffold meta description/g)).toHaveLength(2)
    await writeFile(page, '<head><SEO description="Field notes." /></head><h1>Post</h1>')
    await writeFile(join(dir, 'src/pages/index.html'), '<h1>Home</h1>')
    const short = await runDoctorLaunch(dir)
    expect(short.code).toBe(0)
    expect(short.stderr).toContain('weak meta description')
  })

  test('reports both locations of duplicate IDs at launch, including generated headings', async () => {
    const dir = await makeProject(`<h1>Home</h1>
<section id="services"><h2>Services</h2></section>
<p id="work">Work</p><a id="&#119;ork" href="/">Home</a>
<!-- <i id="services"></i> -->
<template><i id="services"></i></template><template><a id="work">Work</a></template>`)
    const plain = await runCli(dir, 'check', '--json')
    expect(plain.code).toBe(0)
    expect(plain.stdout).not.toContain('duplicate id')
    const result = await runCli(dir, 'check', '--json', '--launch')
    expect(result.code).toBe(0)
    const warnings: { message: string }[] = JSON.parse(result.stdout).warnings
    const duplicates = warnings.filter((item) => item.message.includes('duplicate id'))
    expect(duplicates).toHaveLength(2)
    expect(duplicates[0].message).toMatch(/index\.html:\d+: duplicate id "services".*line \d+/)
    expect(duplicates[1].message).toContain('duplicate id "work"')
  })

  test('reports stale discovery paths while allowing external authors and unlisted pages', async () => {
    const dir = await makeProject('<h1>Home</h1>', {
      product: { path: '/guide/', name: 'Guide', description: 'Field guide.' },
      authors: [
        { name: 'Ada', url: '/guide/#ada' },
        { name: 'Sue', url: 'https://authors.example.org/sue/' },
        { name: 'Max', url: 'https://launch.example.org/guide/?ref=max' },
      ],
    })
    const stale = await runDoctorLaunch(dir)
    expect(stale.code).toBe(0)
    expect(stale.stderr).toContain('product.path')
    expect(stale.stderr).toContain('authors[0].url')
    expect(stale.stderr).toContain('authors[2].url')
    expect(stale.stderr).not.toContain('authors[1].url')
    await writeFile(join(dir, 'src/pages/guide.html'), '<head><SEO unlisted /></head><h1>Guide</h1>')
    const repaired = await runDoctorLaunch(dir)
    expect(repaired.code).toBe(0)
    expect(repaired.stderr).not.toContain('product.path')
    expect(repaired.stderr).not.toContain('authors[')

    const single = await makeProject('<h1>Home</h1>', { author: { name: 'Sam', url: '/missing/' } })
    expect((await runDoctorLaunch(single)).stderr).toContain('author.url')
  })

  test('keeps normal check free of launch-only blockers', async () => {
    const dir = await makeProject(
      `<head>
  <SEO title="Home" description="Short." />
</head>
<p><a href="http://localhost:3000/contact/">click here</a></p>
<img src="/assets/og.webp">
`,
      { url: 'http://localhost:3000', image: '' },
    )

    const result = await runCli(dir, 'check')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('check ok')
    expect(result.stderr).not.toContain('launch site.url')
  })

  test('fails on missing alt, missing H1, private URL, and placeholder site config', async () => {
    const dir = await makeProject(
      `<head>
  <SEO title="Home" description="Short." />
</head>
<p><a href="http://localhost:3000/contact/">click here</a></p>
<img src="/assets/og.webp">
`,
      { url: 'http://localhost:3000', image: '' },
    )

    const result = await runDoctorLaunch(dir)

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('src/site.json: launch site.url must be a public https URL')
    expect(result.stderr).toContain('src/site.json: launch image missing')
    expect(result.stderr).toContain('missing H1')
    expect(result.stderr).toContain('image missing alt')
    expect(result.stderr).toContain('private URL in output')
    expect(result.stderr).toContain('vague link text "click here"')
    expect(result.stderr).toContain('weak meta description')
  })

  test('reports duplicate titles/descriptions and icon-only links', async () => {
    const dir = await makeProject(`<head>
  <SEO title="Shared" description="Shared route description with enough detail for a launch check." />
</head>
<h1>Home</h1>
<p><a href="/about/" aria-label="About the launch fixture"><svg aria-hidden="true"></svg></a></p>
`)
    await writeFile(
      join(dir, 'src', 'pages', 'about.html'),
      `<head>
  <SEO title="Shared" description="Shared route description with enough detail for a launch check." />
</head>
<h1>About</h1>
<p><a href="/"><svg aria-hidden="true"></svg></a></p>
`,
    )

    const result = await runDoctorLaunch(dir)

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('duplicate page title')
    expect(result.stderr).toContain('duplicate meta description')
    expect(result.stderr).toContain('link has no accessible name')
  })

  test('fails on placeholder OG master and starter copy', async () => {
    const starterSite = JSON.parse(await readFile(join(starterSrc, 'site.json'), 'utf8'))
    const dir = await makeProject(await readFile(join(starterSrc, 'pages', 'index.html'), 'utf8'), {
      name: starterSite.name,
      description: starterSite.description,
    })
    await cp(join(starterSrc, 'components'), join(dir, 'src', 'components'), { recursive: true })
    await cp(join(starterSrc, 'images', 'og.png'), join(dir, 'src', 'images', 'og.png'))

    const result = await runDoctorLaunch(dir)

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('launch OG master is 1×1; needs at least 600×315')
    expect(result.stderr).toContain(`launch name is the starter's placeholder "${starterSite.name}"`)
    expect(result.stderr).toContain(`launch description is the starter's placeholder "${starterSite.description}"`)
    expect(result.stderr).toContain("src/pages/index.html: launch title is the starter's placeholder")
  })

  async function makeDraftProject() {
    const dir = await makeProject(`<head>
  <SEO title="Home" description="Launch fixture home page with specific helpful description for visitors." />
</head>
<h1>Launch fixture</h1>
`)
    await mkdir(join(dir, 'src', 'templates'), { recursive: true })
    await mkdir(join(dir, 'content', 'posts'), { recursive: true })
    await writeFile(join(dir, 'src', 'templates', 'post.html'), '<h1>{{title}}</h1>{{body}}')
    await writeFile(
      join(dir, 'content', 'posts', 'secret.md'),
      '---\ntitle: Secret\ndescription: Unpublished draft.\ndate: 2026-05-01\ndraft: true\n---\nSecret draft.',
    )
    return dir
  }

  test('fails only when a draft post is emitted to dist', async () => {
    const dir = await makeDraftProject()

    const clean = await runDoctorLaunch(dir)
    expect(clean.code).toBe(0)
    expect(clean.stderr).not.toContain('draft content emitted')

    await mkdir(join(dir, 'dist', 'insights', 'secret'), { recursive: true })
    await mkdir(join(dir, 'dist', 'routes', 'insights'), { recursive: true })
    await writeFile(join(dir, 'dist', 'insights', 'secret', 'index.html'), '<h1>Secret</h1>')
    await writeFile(join(dir, 'dist', 'routes', 'insights', 'secret.json'), '{}')
    const result = await runCli(dir, 'check', '--launch', '--skip-build')

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('content/posts/secret.md: draft content emitted to dist/insights/secret/index.html')
    expect(result.stderr).toContain(
      'content/posts/secret.md: draft content emitted to dist/routes/insights/secret.json',
    )
  })

  test('ignores a draft whose slug a published page owns', async () => {
    const dir = await makeDraftProject()
    await mkdir(join(dir, 'src', 'pages', 'insights'), { recursive: true })
    await writeFile(
      join(dir, 'src', 'pages', 'insights', 'secret.html'),
      `<head>
  <SEO title="Published secret" description="A published page that owns the same slug as an unpublished draft post." />
</head>
<h1>Published secret</h1>
`,
    )

    const result = await runDoctorLaunch(dir)

    expect(result.code).toBe(0)
    expect(result.stderr).not.toContain('draft content emitted')
  })

  test('keeps author warnings when a draft duplicates a published slug', async () => {
    const dir = await makeDraftProject()
    await writeFile(join(dir, 'src', 'templates', 'posts-index.html'), '<h1>Insights</h1>')
    await writeFile(
      join(dir, 'content', 'posts', 'hello.md'),
      '---\ntitle: Hello\ndescription: Published post without an author.\ndate: 2026-05-01\n---\nHello.',
    )
    await writeFile(
      join(dir, 'content', 'posts', 'hello-v2.md'),
      '---\ntitle: Hello again\ndescription: Draft rewrite.\ndate: 2026-05-02\nslug: hello\ndraft: true\n---\nHello again.',
    )

    const result = await runDoctorLaunch(dir)

    expect(result.stderr).toContain('content/posts/hello.md: public post has no author')
    expect(result.stderr).toContain('draft leak check skipped')
  })

  test('fails on missing OG master', async () => {
    const dir = await makeProject(`<head>
  <SEO title="Home" description="Launch fixture home page with specific helpful description for visitors." />
</head>
<h1>Launch fixture</h1>
`)
    await rm(join(dir, 'src', 'images', 'og.png'))

    const result = await runDoctorLaunch(dir)

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('launch OG master missing')
  })

  test('emit callbacks retain warning and error order within a page', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sttc-emit-order-'))
    tempDirs.push(dir)
    await writeFile(
      join(dir, 'index.html'),
      `<head><template><script src="/router.js"></script></template>
        <script src="/plain.js"></script><script src="/router.js"></script>
        <script defer src="&#9;/rou&#10;ter.js "></script></head>`,
    )
    const messages: string[] = []
    await checkEmitContracts(
      dir,
      dir,
      (message) => messages.push('error ' + message),
      (message) => messages.push('warning ' + message),
    )
    expect(messages).toEqual([
      expect.stringMatching(/^warning .*render-blocking script \/plain\.js/),
      expect.stringMatching(/^error .*unhashed \/router\.js/),
      expect.stringMatching(/^warning .*render-blocking script \/router\.js/),
      expect.stringMatching(/^error .*unhashed \/router\.js/),
    ])
  })

  test('head emit contracts pass check and warn under --launch', async () => {
    const dir = await makeProject(
      `<head>
  <SEO title="Home" description="Launch fixture home page with specific helpful description for visitors." />
</head>
<h1>Launch fixture</h1>
`,
      {},
      `
  <link rel="stylesheet" href="/assets/files/a.css">
  <link rel="stylesheet" href="/assets/files/b.css">
  <script src="/assets/files/plain.js"></script>`,
    )
    await mkdir(join(dir, 'src', 'files'))
    for (const file of ['a.css', 'b.css']) await writeFile(join(dir, 'src', 'files', file), '@import "x.css";\n')
    await writeFile(join(dir, 'src', 'files', 'plain.js'), '')

    const check = await runCli(dir, 'check')
    expect(check.code).toBe(0)
    expect(check.stderr).not.toContain('render-blocking')

    const launch = await runDoctorLaunch(dir)
    expect(launch.code).toBe(0)
    expect(launch.stderr).toContain('render-blocking stylesheets')
    expect(launch.stderr).toContain('render-blocking script /assets/files/plain.js')
  })

  test('check --launch runs launch checks without CSS audit', async () => {
    const dir = await makeProject(`<head>
  <SEO title="Home" description="Launch fixture home page with specific helpful description for visitors." />
</head>
<h1>Launch fixture</h1>
<p><a href="/">Return to launch fixture home</a></p>
`)

    const result = await runCli(dir, 'check', '--launch')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('launch check ok')
    expect(result.stdout).not.toContain('CSS ownership audit')
  })
})
