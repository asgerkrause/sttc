import type { DependencyCapture } from './dependencies'
import { readFileSync } from 'fs'
import { readdir, readFile } from 'fs/promises'
import { join } from 'path'
import { htmlTokens, parseAttrs } from './tags'
import { BuildError } from './errors'
import { discoverSourceRoutes } from './source-files'

export const DEFAULT_IMAGE_MAX = 1200
export const DEFAULT_IMAGE_QUALITY = 82

export type ImageEncodeOptions = { max: number; quality: number; preview?: boolean }

export function imageNameFromSrc(value: string) {
  if (!value) {
    throw new BuildError(`Image requires src="name" (no extension)`, {
      hint: 'Use a logical image name without a path or extension, e.g. <Image src="hero" alt="..." />.',
    })
  }
  if (
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    /\.(jpe?g|png|webp)$/i.test(value) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
  ) {
    throw new BuildError(`Image src must be a logical name without a path or extension (got "${value}")`, {
      hint: 'Use the image master basename only, e.g. src="hero" for src/images/hero.jpg.',
    })
  }
  return value
}

export function parsePositiveImageInteger(value: string | undefined, key: string): number | undefined {
  if (value === undefined) return undefined
  if (!/^[1-9]\d*$/.test(value)) {
    throw new BuildError(`Image ${key} must be a positive integer (got "${value}")`)
  }
  const number = Number(value)
  if (!Number.isSafeInteger(number)) {
    throw new BuildError(`Image ${key} is too large (got "${value}")`)
  }
  return number
}

export function imageEncodeOptionsFromAttrs(attrs: Record<string, string>): ImageEncodeOptions {
  const max = parsePositiveImageInteger(attrs.max, 'max') ?? DEFAULT_IMAGE_MAX
  const quality = parsePositiveImageInteger(attrs.quality, 'quality') ?? DEFAULT_IMAGE_QUALITY
  if (quality > 100) throw new BuildError('Image quality must be 1–100')
  return { max, quality, preview: attrs.preview === 'true' }
}

/** Content templates as the content loader reads them: by name, also through a symlink. */
async function readTemplates(srcDir: string) {
  const dir = join(srcDir, 'templates')
  const files = (await readdir(dir).catch(() => [])).filter((file) => file.endsWith('.html'))
  // The loader reports a template it cannot read; one that no collection uses may stay broken.
  return Promise.all(
    files.map(async (file) => ({
      file: 'src/templates/' + file,
      source: await readFile(join(dir, file), 'utf8').catch(() => undefined),
    })),
  )
}

export type WrittenImage = ImageEncodeOptions & { name: string }

/** Every <Image src="name"> written out in the shell, routes, content templates, and components. */
export async function scanWrittenImages(
  srcDir: string,
  components: Map<string, string>,
  dependencies?: DependencyCapture,
): Promise<WrittenImage[]> {
  const written: WrittenImage[] = []
  const routes = await discoverSourceRoutes({ srcDir })
  function scan(file: string, source: string) {
    dependencies?.known.add(file)
    if (!dependencies && !source.includes('<Image')) return
    for (const token of htmlTokens(source)) {
      const attrs = token.kind === 'open' && token.name === 'Image' ? parseAttrs(token.attrs) : undefined
      dependencies?.token(file, token, attrs)
      if (!attrs) continue
      try {
        written.push({ name: imageNameFromSrc(attrs.src ?? ''), ...imageEncodeOptionsFromAttrs(attrs) })
      } catch {
        // Forwarded and invalid values are not written out. Composition reports them where the tag renders.
      }
    }
  }
  scan('src/shell.html', await readFile(join(srcDir, 'shell.html'), 'utf8'))
  for (const route of routes) scan(route.sourceRel, readFileSync(route.sourcePath, 'utf8'))
  for (const { file, source } of await readTemplates(srcDir)) if (source !== undefined) scan(file, source)
  for (const [name, source] of components) scan('src/components/' + name + '.html', source)
  return written
}
