// Builds a throwaway project from a file map. Every key overrides one file of the minimal site.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { createBuildContext } from '../build/build-context'
import { build } from '../build/index'

export type SiteFiles = Record<string, string | Uint8Array>

const MINIMAL = {
  'src/site.json': JSON.stringify({
    name: 'Fixture',
    url: 'https://fixture.test',
    description: 'A small site for renderer tests.',
    locale: 'en',
    scroll: 'native',
  }),
  'src/shell.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <link rel="stylesheet" href="/assets/css/styles.css">
  <script src="/router.js" type="module"></script>
  <script src="/assets/js/app.js" type="module"></script>
</head>
<body>
  <main></main>
</body>
</html>
`,
  'src/styles.css': 'body{margin:0}\n',
  'src/app.ts': 'export {}\n',
  'src/pages/index.html': '<h1>Home</h1>\n',
  'src/pages/404.html': '<h1>Not found</h1>\n',
}

export type Site = {
  dir: string
  write: (files: SiteFiles) => Promise<void>
  /** Rejects with the BuildError of a failed build. */
  build: (flags?: string[]) => Promise<void>
  /** Reads one file from dist. */
  dist: (path: string) => Promise<string>
}

export async function withSite(files: SiteFiles, run: (site: Site) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'sttc-site-'))
  const site: Site = {
    dir,
    async write(next) {
      for (const [path, content] of Object.entries(next)) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), content)
      }
    },
    async build(flags = []) {
      const context = createBuildContext({ rootDir: dir, argv: ['bun', 'build', ...flags] })
      await build({ context, logger: { log: () => {}, warn: () => {} } })
    },
    dist: (path) => readFile(join(dir, 'dist', path), 'utf8'),
  }
  try {
    await site.write({ ...MINIMAL, ...files })
    await run(site)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
