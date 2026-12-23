import { stat } from 'fs/promises'
import { join, sep } from 'path'

/** Decoded request path without its trailing slash. Malformed escapes stay as sent and name no file. */
export function requestPath(req: Request) {
  const { pathname } = new URL(req.url)
  let path = pathname
  try {
    path = decodeURIComponent(pathname)
  } catch {}
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

/** The file under `dist` that a request path names, or null. Never resolves outside `dist`. */
export async function findDistFile(dist: string, path: string) {
  const filePath = path === '/' ? '/index.html' : path
  const candidates = filePath.endsWith('.html') ? [filePath] : [filePath, `${filePath}.html`, `${filePath}/index.html`]
  for (const candidate of candidates) {
    const abs = join(dist, candidate)
    if (!abs.startsWith(dist + sep)) return null
    // NUL bytes and over-long names reject here, before Bun.file() would throw on them.
    const isFile = await stat(abs).then(
      (entry) => entry.isFile(),
      () => false,
    )
    if (isFile) return { path: candidate, file: Bun.file(abs) }
  }
  return null
}
