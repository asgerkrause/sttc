import { expect, test } from 'bun:test'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { site } from '../benchmarks/astro-edit/site'
import { compare } from '../benchmarks/incremental/site'
import { startServer, type Diagnostic } from '../benchmarks/performance/process'

const repo = join(import.meta.dir, '../..')

test('checked CSS saves preserve documents, companions and the next page edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sttc-css-'))
  const path = (name: string) => join(root, name)
  const write = (name: string, value: string) => writeFileSync(path(name), value)
  const css = 'src/styles.css'
  const catalog = '.snz/components-catalog.md'
  const messages: Diagnostic[] = []
  const expected: string[] = []
  try {
    await site(root, 4, 'sttc')
    write(
      'src/pages/docs.html',
      '<script type="application/json" data-snz src=".notice.json"></script><section id="docs"><h1>{{label}}</h1><Notice /></section><style>h1{margin:0}</style>',
    )
    write('src/components/Notice.html', '<aside>Notice</aside><style>aside{padding:1px}</style>')
    cpSync(join(repo, 'templates/default/src/images'), path('src/images'), { recursive: true })
    write('src/files/raw.html', '<p>Raw</p>')
    mkdirSync(path('src/data'))
    write('src/data/.notice.json', '{"label":"Before"}')
    write('src/styles/local.css', 'body{color:green}')
    const reserved = ['components.CSS', 'Components.deadbeef.Css', 'Styles.abc.CSS']
    const neighbor = 'components.theme.CSS'
    for (const name of [...reserved, neighbor]) write('src/styles/' + name, 'aside{color:teal}')
    write('src/styles/test.woff2', 'font')
    write(css, '@import "./styles/local.css";')
    mkdirSync(path('outside'))
    write('outside/value.ts', 'export const value = 1')
    write('src/app.ts', 'import {value} from "../outside/value"; console.log(value)')
    const server = await startServer(root, repo, 'dev', messages)
    try {
      const response = await fetch(server.url + '/__snz/events', { signal: AbortSignal.timeout(30000) })
      if (!response.body) throw new Error('Missing stream')
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      const next = async () => (await reader.read()).value
      expect(await next()).toContain('hello')
      async function save(kind: string, change: () => void, error?: string) {
        const ref = mkdtempSync(join(tmpdir(), 'sttc-clean-'))
        try {
          if (error) cpSync(path('dist'), join(ref, 'prior'), { recursive: true })
          change()
          const event = await next()
          for (const dir of ['src', 'outside']) cpSync(path(dir), join(ref, dir), { recursive: true })
          for (const dir of ['content', '.pages.yml'])
            if (lstatSync(path(dir), { throwIfNoEntry: false })) cpSync(path(dir), join(ref, dir), { recursive: true })
          const build = Bun.spawn([process.execPath, join(repo, 'framework/build/index.ts')], {
            cwd: ref,
            env: { ...process.env, SNZ_DEV: '1' },
            stdout: 'ignore',
            stderr: 'pipe',
          })
          const stderr = await new Response(build.stderr).text()
          const docs = await fetch(server.url + '/docs/')
          if (error) {
            expect(await build.exited).not.toBe(0)
            expect(stderr).toContain(error)
            expect(event).toContain('build-error')
            expect(docs.status).toBe(500)
            expect(await docs.text()).toContain(error)
            cpSync(path('dist'), join(ref, 'failed'), { recursive: true })
            rmSync(join(ref, 'failed/__build-error.html'))
            compare(join(ref, 'failed'), join(ref, 'prior'))
            return
          }
          expect(await build.exited).toBe(0)
          expect(event).toContain('reload')
          expect(docs.status).toBe(200)
          compare(path('dist'), join(ref, 'dist'))
          expect(readFileSync(path(catalog), 'utf8')).toBe(readFileSync(join(ref, catalog), 'utf8'))
          expected.push(kind)
        } finally {
          rmSync(ref, { recursive: true, force: true })
        }
      }
      const full = '5 routes'
      const fast = 'styles'
      async function checkStylesheets() {
        for (const name of reserved) expect((await fetch(server.url + '/assets/css/' + name)).status).toBe(404)
        const kept = await fetch(server.url + '/assets/css/' + neighbor)
        expect(kept.status).toBe(200)
        expect(await kept.text()).toBe('aside{color:teal}')
      }
      await checkStylesheets()
      write('src/data/.notice.json', '{"label":"After"}')
      await save(full, () => write(css, 'body{color:salmon}'))
      write('dist/llms-full.txt', 'tampered')
      await save(full, () => write(css, 'body{color:red}'))
      rmSync(path('dist/404.html'))
      await save(full, () => write(css, 'body{color:blue}'))
      rmSync(path('dist/llms-full.txt'))
      symlinkSync(path('outside/value.ts'), path('dist/llms-full.txt'))
      await save(full, () => write(css, 'body{color:orange}'))
      expect(readFileSync(path('outside/value.ts'), 'utf8')).toBe('export const value = 1')
      write('outside/value.ts', 'export const value = 2')
      await save(full, () => write(css, '@import "./styles/local.css";'))
      rmSync(path(catalog))
      write('outside/extra.css', 'body{color:salmon}')
      await save(fast, () => write(css, '@import "../outside/extra.css";'))
      await checkStylesheets()
      write('outside/extra.css', 'body{color:gold}')
      await save(fast, () => write(css, '@import "../outside/extra.css"; @import "./styles/local.css";'))
      await checkStylesheets()
      write('src/images/.gitkeep', 'changed')
      await save(full, () => write(css, '@import "./styles/local.css";'))
      rmSync(path('src/images/.gitkeep'))
      symlinkSync(path('outside/value.ts'), path('src/images/.gitkeep'))
      await save(full, () => write(css, '@import "./styles/local.css";body{margin:0}'))
      rmSync(path('src/images/.gitkeep'))
      write('src/images/.gitkeep', '')
      await save(full, () => write(css, '@import "./styles/local.css";body{margin:1px}'))
      const old = lstatSync(path('dist/llms-full.txt')).ino
      await save(fast, () => write('src/styles/local.css', 'body{color:purple}'))
      expect(lstatSync(path('dist/llms-full.txt')).ino).not.toBe(old)
      const face = '@font-face{font-family:Test;src:url("./styles/test.woff2") format("woff2")}'
      await save(full, () => write(css, face))
      await save(fast, () => write(css, face + 'body{margin:0}'))
      await save(full, () => write('src/styles/test.woff2', 'changed font'))
      await save(fast, () => write(css, face + 'body{margin:1px}'))
      await save('1 route', () =>
        write('src/pages/rooms.html', readFileSync(path('src/pages/rooms.html'), 'utf8').replace('eight', 'nine')),
      )
      await save(full, () => write(css, 'p{padding:0}'))
      await save(full, () => renameSync(path('src/styles/local.css'), path('src/styles/other.css')))
      await save(full, () => {
        write('src/components/Notice.html', '<aside>Changed</aside>')
        write(css, 'p{margin:0}')
      })
      await save('', () => write(css, '@import "./missing.css";'), 'Missing CSS import')
      await save(full, () => write(css, 'body{margin:1px}'))
      await save('', () => write(css, 'p{background:url("/assets/files/missing.png")}'), 'missing public asset')
      await save(full, () => write(css, 'body{margin:2px}'))
      symlinkSync(path('outside/value.ts'), path('src/.linked'))
      await save(full, () => write(css, 'body{margin:3px}'))
      rmSync(path('src/.linked'))
      mkdirSync(path('content'))
      await save(full, () => write(css, 'body{margin:4px}'))
      await save(full, () => write(css, 'body{margin:5px}'))
      rmSync(path('content'), { recursive: true })
      await save(full, () => write('.pages.yml', 'media:\n  input: media'))
      await save(full, () => write(css, 'body{margin:9px}'))
      rmSync(path('.pages.yml'))
      await save(full, () => {
        write('src/images/logo.svg', '<svg/>')
        write(css, 'body{margin:6px}')
      })
      await save(full, () => write(css, 'body{margin:7px}'))
      await reader.cancel()
    } finally {
      await server.stop()
    }
    expect(Array.from(messages[0].stdout.matchAll(/built (styles|\d+ routes?) in/g), (m) => m[1]).slice(1)).toEqual(
      expected,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 40000)

test('directory swaps roll back, reject post-swap edits and discard superseded CSS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sttc-css-fault-'))
  const project = join(root, 'project')
  const dist = join(project, 'dist')
  const marker = join(project, '.staged')
  try {
    await site(project, 4, 'sttc')
    cpSync(join(repo, 'framework'), join(root, 'framework'), { recursive: true })
    cpSync(join(repo, 'package.json'), join(root, 'package.json'))
    const index = join(root, 'framework/build/index.ts')
    writeFileSync(
      index,
      readFileSync(index, 'utf8')
        .replace(
          'backupDir = await publishStagedDist(context, stageDir)',
          `$&
        if (await Bun.file('.tamper').exists()) {
          unlinkSync('.tamper')
          const doc = join(context.distDir, 'rooms/1/index.html')
          writeFileSync(doc, readFileSync(doc,'utf8').replace('Breakfast starts at eight','Breakfast starts at seven'))
        }`,
        )
        .replace(
          'await rename(stageDir, context.distDir)',
          `if (await Bun.file('.fail').exists()) throw new Error('test rename failure')
        await rename(stageDir, context.distDir)`,
        )
        .replace(
          'if (styled) snapshot = styled.snapshot',
          `if (styled) {
        snapshot = styled.snapshot
        if (await Bun.file('.pause').exists()) {
          await Bun.write('.staged','ready')
          for(let i=0;i<1000 && await Bun.file('.pause').exists();i++) await Bun.sleep(5)
        }
      }`,
        ),
    )
    const server = await startServer(project, root, 'dev', [])
    try {
      const events = await fetch(server.url + '/__snz/events', { signal: AbortSignal.timeout(15000) })
      if (!events.body) throw new Error('Missing stream')
      const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
      const next = async () => (await reader.read()).value
      expect(await next()).toContain('hello')
      const save = (color: string) => writeFileSync(join(project, 'src/styles.css'), 'body{color:' + color + '}')
      cpSync(dist, join(root, 'prior'), { recursive: true })
      writeFileSync(join(project, '.fail'), '1')
      save('red')
      expect(await next()).toContain('build-error')
      expect(await (await fetch(server.url)).text()).toContain('test rename failure')
      cpSync(dist, join(root, 'failed'), { recursive: true })
      rmSync(join(root, 'failed/__build-error.html'))
      compare(join(root, 'failed'), join(root, 'prior'))
      rmSync(join(project, '.fail'))
      save('green')
      expect(await next()).toContain('reload')
      // After a full build and after a CSS build, the next save must discard
      // external writes made between the directory swap and the snapshot IPC.
      const doc = join(dist, 'rooms/1/index.html')
      for (const [color, repair] of [
        ['blue', 'salmon'],
        ['yellow', 'orange'],
      ]) {
        writeFileSync(join(project, '.tamper'), '1')
        if (color === 'blue') writeFileSync(join(project, 'src/components/Notice.html'), '<aside>Updated</aside>')
        save(color)
        expect(await next()).toContain('reload')
        expect(readFileSync(doc, 'utf8')).toContain('Breakfast starts at seven')
        save(repair)
        expect(await next()).toContain('reload')
        expect(readFileSync(doc, 'utf8')).toContain('Breakfast starts at eight')
      }
      writeFileSync(join(project, '.pause'), '1')
      save('pink')
      for (let i = 0; i < 1000 && !(await Bun.file(marker).exists()); i++) await Bun.sleep(5)
      expect(await Bun.file(marker).exists()).toBe(true)
      writeFileSync(join(project, 'src/components/Notice.html'), '<aside>Newer write</aside>')
      rmSync(join(project, '.pause'))
      expect(await next()).toContain('reload')
      expect(await (await fetch(server.url)).text()).toContain('Newer write')
      await reader.cancel()
    } finally {
      await server.stop()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20000)

for (const swap of ['file', 'directory']) {
  test(
    'CSS saves discard transient hidden data from a restored ' + swap,
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'sttc-css-data-'))
      const project = join(root, 'site')
      const data = join(project, 'src/data/nested')
      const input = join(data, '.notice.json')
      const docs = join(project, 'dist/docs/index.html')
      const messages: Diagnostic[] = []
      try {
        await site(project, 4, 'sttc')
        mkdirSync(data, { recursive: true })
        writeFileSync(input, '{"label":"Authored"}')
        writeFileSync(
          join(project, 'src/pages/docs.html'),
          '<script type="application/json" data-snz src="nested/.notice.json"></script><section id="docs"><h1>{{label}}</h1></section>',
        )
        cpSync(join(repo, 'framework'), join(root, 'framework'), { recursive: true })
        cpSync(join(repo, 'package.json'), join(root, 'package.json'))
        const index = join(root, 'framework/build/index.ts')
        // Change what composition reads, then restore the original bytes and, for
        // the directory case, even the original file and directory inodes.
        writeFileSync(join(project, '.once'), swap)
        writeFileSync(
          index,
          readFileSync(index, 'utf8')
            .replace(
              'const routeScripts = await mapConcurrent',
              `const transient = await Bun.file('.once').exists()
          if (transient) {
            if ('${swap}' === 'directory') {
              await rename('src/data/nested','.saved')
              mkdirSync('src/data/nested')
            }
            writeFileSync('src/data/nested/.notice.json','{"label":"Temporary"}')
          }
          $&`,
            )
            .replace(
              'scriptBlocks.push(...routeScripts.flat())',
              `$&
          if (transient) {
            if ('${swap}' === 'directory') {
              await rename('src/data/nested','.temporary')
              await rename('.saved','src/data/nested')
            } else writeFileSync('src/data/nested/.notice.json','{"label":"Authored"}')
            unlinkSync('.once')
          }`,
            ),
        )
        const server = await startServer(project, root, 'dev', messages)
        try {
          expect(readFileSync(docs, 'utf8')).toContain('Temporary')
          expect(readFileSync(input, 'utf8')).toContain('Authored')
          const events = await fetch(server.url + '/__snz/events', { signal: AbortSignal.timeout(15000) })
          if (!events.body) throw new Error('Missing stream')
          const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
          expect((await reader.read()).value).toContain('hello')
          for (const color of ['salmon', 'navy']) {
            const css = join(project, 'src/styles.css')
            writeFileSync(join(project, '.edit'), 'body{color:' + color + '}')
            renameSync(join(project, '.edit'), css)
            expect((await reader.read()).value).toContain('reload')
            expect(await (await fetch(server.url + '/docs/')).text()).toContain('Authored')
            for (const file of ['docs/index.md', 'routes/docs.md', 'llms-full.txt'])
              expect(readFileSync(join(project, 'dist', file), 'utf8')).toContain('Authored')
          }
          await reader.cancel()
        } finally {
          await server.stop()
        }
        expect(messages[0].stdout.match(/built styles/g)).toHaveLength(1)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    20000,
  )
}

for (const kind of ['post', 'draft', 'media']) {
  test(
    'CSS saves discard temporary ' + kind + ' inputs consumed during a full build',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'sttc-css-content-'))
      const project = join(root, 'site')
      const messages: Diagnostic[] = []
      try {
        await site(project, 4, 'sttc')
        const pending = join(root, 'pending')
        const input = kind === 'media' ? '.pages.yml' : 'content'
        if (kind === 'media') writeFileSync(pending, 'media:\n  input: uploads')
        else {
          mkdirSync(join(project, 'src/templates'))
          writeFileSync(
            join(project, 'src/templates/post.html'),
            '<head><SEO title="{{title}}" description="{{description}}" /></head><article><h1>{{title}}</h1>{{body}}</article>',
          )
          writeFileSync(
            join(project, 'src/templates/posts-index.html'),
            '<section id="posts"><h1>Posts</h1>{{items}}</section>',
          )
          mkdirSync(join(pending, 'posts'), { recursive: true })
          writeFileSync(
            join(pending, 'posts/ghost.md'),
            '---\ntitle: Temporary\ndescription: Some post\ndate: 2026-01-01\ndraft: ' +
              (kind === 'draft') +
              '\n---\n\nTransient',
          )
        }
        cpSync(join(repo, 'framework'), join(root, 'framework'), { recursive: true })
        cpSync(join(repo, 'package.json'), join(root, 'package.json'))
        const index = join(root, 'framework/build/index.ts')
        // Both source scans see no CMS. Only the initial build reads the temporary input.
        writeFileSync(
          index,
          readFileSync(index, 'utf8')
            .replace(
              'const imageRoots = await imageSourceRoots',
              `const temporary = lstatSync('../pending',{throwIfNoEntry:false})
          if(temporary) await rename('../pending','${input}')
          $&`,
            )
            .replace(
              'const contentByslug = new Map',
              `if(temporary) await rename('${input}','../consumed')
          $&`,
            ),
        )
        const server = await startServer(project, root, 'dev', messages)
        try {
          const status = async () => (await fetch(server.url + '/insights/ghost/')).status
          expect(await status()).toBe(kind === 'media' ? 404 : 200)
          expect(lstatSync(join(root, 'consumed'))).toBeDefined()
          const events = await fetch(server.url + '/__snz/events', { signal: AbortSignal.timeout(15000) })
          if (!events.body) throw new Error('Missing stream')
          const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
          expect((await reader.read()).value).toContain('hello')
          for (const color of ['salmon', 'navy']) {
            const clean = join(root, color)
            cpSync(join(project, 'src'), join(clean, 'src'), { recursive: true })
            const css = 'body{color:' + color + '}'
            writeFileSync(join(clean, 'src/styles.css'), css)
            const build = Bun.spawn([process.execPath, join(repo, 'framework/build/index.ts')], {
              cwd: clean,
              env: { ...process.env, SNZ_DEV: '1' },
              stdout: 'ignore',
              stderr: 'inherit',
            })
            expect(await build.exited).toBe(0)
            writeFileSync(join(project, 'src/styles.css'), css)
            expect((await reader.read()).value).toContain('reload')
            compare(join(project, 'dist'), join(clean, 'dist'))
            expect(await status()).toBe(404)
          }
          await reader.cancel()
        } finally {
          await server.stop()
        }
        expect(messages[0].stdout.match(/built styles/g)).toHaveLength(1)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    20000,
  )
}

for (const kind of ['CSS', 'text']) {
  test(
    kind + ' saves discard reads from a temporarily replaced output directory',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'sttc-dist-'))
      const project = join(root, 'site')
      const dist = join(project, 'dist')
      const temporary = join(root, 'temporary')
      const css = kind === 'CSS'
      try {
        const files = await site(project, 4, 'sttc')
        cpSync(join(repo, 'framework'), join(root, 'framework'), { recursive: true })
        cpSync(join(repo, 'package.json'), join(root, 'package.json'))
        const module = join(root, 'framework/build', css ? 'styles-edit.ts' : 'incremental.ts')
        const read = css ? 'const bytes = readFileSync(source)' : "const full = read('llms-full.txt').toString()"
        // Only the reused read sees the replacement. Both scans see the original inode and mtime.
        const before = "renameSync('dist','../saved'); renameSync('../temporary','dist')"
        const after = "renameSync('dist','../used'); renameSync('../saved','dist')"
        const swapped = css
          ? `if (path === join('rooms','1','index.html')) { ${before} }; $&; if (path === join('rooms','1','index.html')) { ${after} }`
          : `${before}; $&; ${after}`
        writeFileSync(
          module,
          (css ? "import { renameSync } from 'fs'\n" : '') + readFileSync(module, 'utf8').replace(read, swapped),
        )
        const server = await startServer(project, root, 'dev', [])
        try {
          const events = await fetch(server.url + '/__snz/events', { signal: AbortSignal.timeout(15000) })
          if (!events.body) throw new Error('Missing stream')
          const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
          expect((await reader.read()).value).toContain('hello')
          cpSync(dist, temporary, { recursive: true })
          const stale = join(temporary, css ? 'rooms/1/index.html' : 'llms-full.txt')
          writeFileSync(stale, readFileSync(stale, 'utf8').replace('Breakfast starts at eight', 'Temporary paragraph'))
          if (css) writeFileSync(join(project, 'src/styles.css'), 'body{color:salmon}')
          else
            writeFileSync(
              files.page,
              readFileSync(files.page, 'utf8').replace('Breakfast starts at eight', 'Breakfast starts at nine'),
            )
          expect((await reader.read()).value).toContain('reload')
          await reader.cancel()
          expect(lstatSync(join(root, 'used')).isDirectory()).toBe(true)
          const clean = join(root, 'clean')
          cpSync(join(project, 'src'), join(clean, 'src'), { recursive: true })
          const build = Bun.spawn([process.execPath, join(repo, 'framework/build/index.ts')], {
            cwd: clean,
            env: { ...process.env, SNZ_DEV: '1' },
            stdout: 'ignore',
            stderr: 'inherit',
          })
          expect(await build.exited).toBe(0)
          compare(dist, join(clean, 'dist'))
        } finally {
          await server.stop()
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    20000,
  )
}

for (const target of ['llms-full.txt', 'rooms/1/index.html', 'component CSS', 'extra file']) {
  test(
    'CSS saves discard staged changes to ' + target,
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'sttc-stage-'))
      const project = join(root, 'site')
      const messages: Diagnostic[] = []
      try {
        await site(project, 4, 'sttc')
        writeFileSync(
          join(project, 'src/components/Notice.html'),
          '<aside>Check in at noon</aside><style>aside{color:red}</style>',
        )
        cpSync(join(repo, 'framework'), join(root, 'framework'), { recursive: true })
        cpSync(join(repo, 'package.json'), join(root, 'package.json'))
        const index = join(root, 'framework/build/index.ts')
        writeFileSync(
          index,
          readFileSync(index, 'utf8').replace(
            'await failOnReport(report, logger)',
            `$&
          if(await Bun.file('.once').exists()){
            unlinkSync('.once')
            const path = '${target}' === 'component CSS' ? Array.from(new Bun.Glob('assets/css/components.*.css').scanSync(stageDir))[0] : '${target}'
            writeFileSync(join(stageDir,path),'External edit',{flag:'a'})
          }`,
          ),
        )
        const initial = target === 'llms-full.txt'
        if (initial) writeFileSync(join(project, '.once'), '')
        const server = await startServer(project, root, 'dev', messages)
        try {
          const events = await fetch(server.url + '/__snz/events', { signal: AbortSignal.timeout(15000) })
          if (!events.body) throw new Error('Missing stream')
          const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
          expect((await reader.read()).value).toContain('hello')
          if (!initial) {
            writeFileSync(join(project, '.once'), '')
            writeFileSync(join(project, 'src/styles.css'), 'body{color:blue}')
            expect((await reader.read()).value).toContain('reload')
          }
          for (const color of ['salmon', 'navy']) {
            writeFileSync(join(project, 'src/styles.css'), 'body{color:' + color + '}')
            expect((await reader.read()).value).toContain('reload')
            const clean = join(root, color)
            cpSync(join(project, 'src'), join(clean, 'src'), { recursive: true })
            const build = Bun.spawn([process.execPath, join(repo, 'framework/build/index.ts')], {
              cwd: clean,
              env: { ...process.env, SNZ_DEV: '1' },
              stdout: 'ignore',
              stderr: 'inherit',
            })
            expect(await build.exited).toBe(0)
            compare(join(project, 'dist'), join(clean, 'dist'))
          }
          await reader.cancel()
        } finally {
          await server.stop()
        }
        expect(messages[0].stdout.match(/built styles/g)).toHaveLength(initial ? 1 : 2)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    20000,
  )
}

test('a separate renderer package change invalidates the prepared child before CSS reuse', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sttc-generator-'))
  const project = join(root, 'site')
  const renderer = join(root, 'renderer')
  const pkg = join(renderer, 'package.json')
  const messages: Diagnostic[] = []
  try {
    await site(project, 4, 'sttc')
    mkdirSync(join(project, 'src/pages/docs'))
    writeFileSync(join(project, 'src/pages/docs/index.html'), '<section id="docs"><h1>Docs</h1></section>')
    cpSync(join(repo, 'framework'), join(renderer, 'framework'), { recursive: true })
    const metadata = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
    const manifest = (version: string) => JSON.stringify({ ...metadata, version })
    writeFileSync(pkg, manifest('1.0.0'))
    writeFileSync(join(project, 'package.json'), '{"version":"9.9.9"}')
    const server = await startServer(project, renderer, 'dev', messages)
    try {
      const events = await fetch(server.url + '/__snz/events', { signal: AbortSignal.timeout(20000) })
      if (!events.body) throw new Error('Missing stream')
      const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
      expect((await reader.read()).value).toContain('hello')
      const version = () => JSON.parse(readFileSync(join(project, 'dist/site.manifest.json'), 'utf8')).generator.version
      expect(version()).toBe('1.0.0')
      for (const [next, color] of [
        ['1.0.1', 'salmon'],
        ['1.0.2', 'navy'],
      ]) {
        if (next === '1.0.1') writeFileSync(pkg, manifest(next))
        else {
          writeFileSync(pkg + '.next', manifest(next))
          renameSync(pkg + '.next', pkg)
        }
        for (const margin of [0, 1]) {
          writeFileSync(join(project, 'src/styles.css'), 'body{color:' + color + ';margin:' + margin + 'px}')
          expect((await reader.read()).value).toContain('reload')
          expect(version()).toBe(next)
          expect((await fetch(server.url + '/docs/')).status).toBe(200)
          const clean = join(root, next + '-' + margin)
          cpSync(join(project, 'src'), join(clean, 'src'), { recursive: true })
          cpSync(join(project, 'package.json'), join(clean, 'package.json'))
          const build = Bun.spawn([process.execPath, join(renderer, 'framework/build/index.ts')], {
            cwd: clean,
            env: { ...process.env, SNZ_DEV: '1' },
            stdout: 'ignore',
            stderr: 'inherit',
          })
          expect(await build.exited).toBe(0)
          compare(join(project, 'dist'), join(clean, 'dist'))
        }
      }
      await reader.cancel()
    } finally {
      await server.stop()
    }
    expect(messages[0].stdout.match(/built styles/g)).toHaveLength(2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 25000)
