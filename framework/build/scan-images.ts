import { readFile } from 'fs/promises'
import { join } from 'path'
import { htmlTokens, parseAttrs } from './tags'
import { BuildError } from './errors'
import { exists } from './paths'

export const DEFAULT_IMAGE_MAX = 1200
export const DEFAULT_IMAGE_QUALITY = 82

export type ImageEncodeOptions = { max: number; quality: number }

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
  return { max, quality }
}

function mergeOptions(map: Map<string, ImageEncodeOptions>, name: string, max: number, quality: number) {
  const prev = map.get(name)
  if (!prev) {
    map.set(name, { max, quality })
    return
  }
  map.set(name, {
    max: Math.max(prev.max, max),
    quality: Math.max(prev.quality, quality),
  })
}

function scanHtml(html: string, map: Map<string, ImageEncodeOptions>) {
  for (const token of htmlTokens(html)) {
    if (token.kind !== 'open' || token.name !== 'Image') continue
    const attrs = parseAttrs(token.attrs)
    try {
      const { max, quality } = imageEncodeOptionsFromAttrs(attrs)
      mergeOptions(map, imageNameFromSrc(attrs.src ?? ''), max, quality)
    } catch {
      // Forwarded `{{attrs}}` and invalid values have no plan. Composition reports them where the tag renders.
    }
  }
}

async function readIfExists(path: string) {
  if (!(await Bun.file(path).exists())) return null
  return readFile(path, 'utf8')
}

async function scanHtmlDir(dir: string, map: Map<string, ImageEncodeOptions>) {
  if (!(await exists(dir))) return
  const glob = new Bun.Glob('**/*.html')
  for await (const rel of glob.scan({ cwd: dir, onlyFiles: true })) {
    const html = await readFile(join(dir, rel), 'utf8')
    scanHtml(html, map)
  }
}

/** Scan shell, routes, content templates, and components for <Image /> encode attrs. */
export async function scanImageEncodeOptions(
  srcDir: string,
  componentsDir: string,
): Promise<Record<string, ImageEncodeOptions>> {
  const map = new Map<string, ImageEncodeOptions>()

  const shell = await readIfExists(join(srcDir, 'shell.html'))
  if (shell) scanHtml(shell, map)

  await scanHtmlDir(join(srcDir, 'pages'), map)
  await scanHtmlDir(join(srcDir, 'templates'), map)
  await scanHtmlDir(componentsDir, map)

  return Object.fromEntries(map)
}
