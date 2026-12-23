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

/**
 * Adds the static options of every <Image> to `plan`. Names that can also render with the defaults, because a
 * placeholder or block fills in the tag, go to `defaults`; '' there stands for every image.
 */
function scanHtml(html: string, plan: Map<string, ImageEncodeOptions>, defaults: Set<string>) {
  for (const token of htmlTokens(html)) {
    if (token.kind !== 'open' || token.name !== 'Image') continue
    const attrs = parseAttrs(token.attrs)
    const { src = '', max = '', quality = '' } = attrs
    if (src.includes('{')) defaults.add('')
    else if ((max + quality + token.attrs.replace(/"[^"]*"/g, '')).includes('{')) defaults.add(src)
    try {
      const options = imageEncodeOptionsFromAttrs(attrs)
      mergeOptions(plan, imageNameFromSrc(src), options.max, options.quality)
    } catch {
      // Forwarded and invalid values have no plan. Composition reports them where the tag renders.
    }
  }
}

async function readAll(dir: string, pattern: string) {
  if (!(await exists(dir))) return []
  const files = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: true }))
  return Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')))
}

/** Scan shell, routes, content templates, Markdown, and the components they use for <Image /> encode attrs. */
export async function scanImageEncodeOptions(
  srcDir: string,
  contentDir: string,
  components: Map<string, string>,
): Promise<Record<string, ImageEncodeOptions>> {
  const plan = new Map<string, ImageEncodeOptions>()
  const defaults = new Set<string>()
  const unused = new Map(components)
  const markdown = await readAll(contentDir, '**/*.md')
  const html = [
    ...(await readAll(srcDir, 'shell.html')),
    ...(await readAll(join(srcDir, 'pages'), '**/*.html')),
    ...(await readAll(join(srcDir, 'templates'), '**/*.html')),
  ]
  const useComponents = (source: string) => {
    for (const [name, template] of unused) {
      if (!source.includes(`<${name}`)) continue
      unused.delete(name)
      html.push(template)
    }
  }

  for (const source of markdown) {
    useComponents(source)
    // Code samples look like tags here, so Markdown never raises a value above the defaults.
    if (!source.includes('<Image')) continue
    for (const [, name] of source.matchAll(/\ssrc="([^"]+)"/g)) defaults.add(name)
  }
  // Grows while it runs: a used component can use others.
  for (const source of html) {
    useComponents(source)
    scanHtml(source, plan, defaults)
  }

  // A planned size below the defaults would be too small for a render without max or quality.
  for (const name of defaults.has('') ? plan.keys() : defaults) {
    if (plan.has(name)) mergeOptions(plan, name, DEFAULT_IMAGE_MAX, DEFAULT_IMAGE_QUALITY)
  }
  return Object.fromEntries(plan)
}
