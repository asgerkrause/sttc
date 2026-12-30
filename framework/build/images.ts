import type { BuildLogger } from './build-context'
import { lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { mkdir, readdir, readFile, realpath, stat, unlink } from 'fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import { BuildError } from './errors'
import { escapeHtml } from './html'
import { CPU_CONCURRENCY, mapConcurrent } from './concurrency'
import {
  DEFAULT_IMAGE_MAX,
  DEFAULT_IMAGE_QUALITY,
  imageEncodeOptionsFromAttrs,
  imageNameFromSrc,
  parsePositiveImageInteger,
  type ImageEncodeOptions,
} from './scan-images'

const RASTER_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp'])
const FIT = { fit: 'inside' as const, withoutEnlargement: true }
const HUGE_DIMENSION = 4000
const DEFAULT_MEDIA_INPUT = 'src/images'

type ImageVariant = { file: string; width: number }
export type ImageMeta = { preview?: string; width: number; height: number; sizes?: number[]; variants?: ImageVariant[] }
export type ImageSourceRoot = { dir: string; label: string }

type EncodeSidecar = {
  previewV2?: string | null
  srcMtime: number
  srcHash?: string
  outHash?: string
  max: number
  quality: number
  width?: number
  height?: number
  sizes?: number[]
  variants?: ImageVariant[]
}

const RESPONSIVE_BREAKPOINTS = [320, 640, 1024]

function isLazy(attrs: Record<string, string>) {
  return (attrs.loading ?? 'lazy') !== 'eager'
}

function stripYamlScalar(value: string) {
  return value
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^["']|["']$/g, '')
}

function parsePagesCmsMediaField(yaml: string, field: 'input' | 'output'): string[] {
  const values: string[] = []
  let inMedia = false

  for (const line of yaml.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = line.match(/^\s*/)?.[0].length ?? 0
    if (indent === 0 && /^[\w-]+:/.test(trimmed)) {
      inMedia = trimmed.startsWith('media:')
      continue
    }
    if (!inMedia) continue

    const match = trimmed.match(new RegExp(`^${field}:\\s*(.+)$`))
    if (!match) continue
    const value = stripYamlScalar(match[1])
    if (value) values.push(value)
  }

  return [...new Set(values)]
}

function normalizePagesCmsMediaInput(input: string) {
  const rel = input.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/g, '')
  const parts = rel.split('/').filter(Boolean)
  if (!parts.length || rel.startsWith('/') || /^[A-Za-z]:\//.test(rel) || parts.includes('..') || parts.includes('.')) {
    throw new BuildError(`Invalid PagesCMS media.input "${input}"`, {
      file: '.pages.yml',
      hint: 'Use a safe repo-relative media path like src/images. Absolute paths and traversal are not allowed.',
    })
  }
  return parts.join('/')
}

export function parsePagesCmsMediaInputs(yaml: string): string[] {
  return parsePagesCmsMediaField(yaml, 'input').map(normalizePagesCmsMediaInput)
}

export function parsePagesCmsMediaOutputs(yaml: string): string[] {
  return parsePagesCmsMediaField(yaml, 'output')
}

async function pagesCmsMediaInputs(projectRoot = process.cwd()): Promise<string[]> {
  const path = join(projectRoot, '.pages.yml')
  if (!(await Bun.file(path).exists())) return [DEFAULT_MEDIA_INPUT]
  const inputs = parsePagesCmsMediaInputs(await readFile(path, 'utf8'))
  return inputs.length ? inputs : [DEFAULT_MEDIA_INPUT]
}

function sourceRoot(projectRoot: string, rel: string, label = rel): ImageSourceRoot {
  return { dir: resolve(projectRoot, rel), label }
}

function uniqueRoots(roots: ImageSourceRoot[]) {
  const seen = new Set<string>()
  const out: ImageSourceRoot[] = []
  for (const root of roots) {
    const key = resolve(root.dir)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(root)
  }
  return out
}

/** Every image root the project names, before checking that it exists and stays inside the project. */
export async function configuredImageRoots(projectRoot: string): Promise<ImageSourceRoot[]> {
  const mediaRoots = (await pagesCmsMediaInputs(projectRoot)).map((input) => sourceRoot(projectRoot, input, input))
  return uniqueRoots([sourceRoot(projectRoot, 'src/images'), ...mediaRoots])
}

export async function imageSourceRoots(projectRoot = process.cwd()): Promise<ImageSourceRoot[]> {
  const roots = await configuredImageRoots(projectRoot)
  const projectReal = await realpath(projectRoot)

  for (const root of roots) {
    let rootReal: string
    try {
      rootReal = await realpath(root.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const rel = relative(projectReal, rootReal)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new BuildError(`Image source root escapes the project: ${root.label}`, {
        file: root.label,
        hint: 'Keep src/images and every PagesCMS media.input directory inside the project. Do not use an external symlink.',
      })
    }
  }

  return roots
}

export function sourceOgImagePath(projectRoot = process.cwd()) {
  return resolve(projectRoot, 'src/images/og.png')
}

export function assertImageApi() {
  if (typeof Bun.Image !== 'function') {
    throw new Error('STTC requires Bun >= 1.4.4. Run: bun upgrade')
  }
}

function buildSrcset(name: string, sizes: number[] | undefined, variants: ImageVariant[] | undefined): string {
  const sources = variants?.length
    ? variants.map((variant) => ({ src: `/assets/images/${variant.file}`, width: variant.width }))
    : (sizes ?? []).map((width) => ({ src: `/assets/images/${name}-${width}.webp`, width }))
  const unique = [...new Map(sources.map((source) => [source.width, source])).values()]
  if (unique.length <= 1) return ''
  return unique.map((source) => `${source.src} ${source.width}w`).join(', ')
}

function escapeImageAttr(value: string) {
  return escapeHtml(value)
}

export function resolveImageAttrs(meta: Record<string, ImageMeta>, attrs: Record<string, string>) {
  const name = imageNameFromSrc(attrs.src ?? '')
  imageEncodeOptionsFromAttrs(attrs)
  if (attrs.preview !== undefined && attrs.preview !== 'true' && attrs.preview !== 'false') {
    throw new BuildError('Image preview must be "true" or "false"')
  }
  if (attrs.alt === undefined) {
    throw new BuildError(`Image "${name}" requires alt="…"`, {
      hint: 'Add useful alt text, or alt="" for decorative images.',
    })
  }

  const dims = meta[name]
  if (!dims) {
    throw new BuildError(`Image "${name}": add an image master named ${name}.{jpg,png,webp} and rebuild`, {
      hint: `Add src/images/${name}.jpg, .png, or .webp; or upload ${name} through PagesCMS media.input.`,
    })
  }

  const src = `/assets/images/${name}.webp`
  const alt = attrs.alt
  // Use the master's intrinsic dimensions as integer HTML attributes so the browser
  // reserves the correct aspect-ratio box pre-load. CSS still scales the rendered size
  // to fill the wrapper via .media img { width: 100%; height: 100% }.
  const width = String(parsePositiveImageInteger(attrs.width, 'width') ?? dims.width)
  const height = String(parsePositiveImageInteger(attrs.height, 'height') ?? dims.height)
  const aspectWidth = String(dims.width)
  const aspectHeight = String(dims.height)
  const loading = attrs.loading ?? 'lazy'
  const responsive = attrs.responsive !== 'false'
  const srcset = responsive ? buildSrcset(name, dims.sizes, dims.variants) : ''
  const sizesAttr = attrs.sizes ?? (srcset ? '100vw' : '')
  const background =
    attrs.preview === 'true' && dims.preview
      ? ` style="background: url(${escapeImageAttr(dims.preview)}) center / cover no-repeat"`
      : ''
  const srcsetMarkup = srcset ? ` srcset="${srcset}"` : ''
  const sizesMarkup = sizesAttr ? ` sizes="${escapeImageAttr(sizesAttr)}"` : ''

  const priority = isLazy(attrs) ? '' : ' fetchpriority="high"'
  return {
    src,
    alt,
    aspectWidth,
    aspectHeight,
    width,
    height,
    loading,
    imgTmp: '',
    imgMain: `<img src="${src}"${srcsetMarkup}${sizesMarkup} alt="${escapeImageAttr(alt)}" width="${escapeImageAttr(width)}" height="${escapeImageAttr(height)}" loading="${escapeImageAttr(loading)}" decoding="async"${priority}${background} />`,
  }
}

function encodeOpts(name: string, options: Record<string, ImageEncodeOptions>): ImageEncodeOptions {
  return options[name] ?? { max: DEFAULT_IMAGE_MAX, quality: DEFAULT_IMAGE_QUALITY }
}

/** Sidecars live outside dist/ so the public output never ships them. */
function sidecarPath(cacheDir: string, name: string) {
  return join(cacheDir, `${name}.json`)
}

function unsafeCache(path: string): never {
  throw new BuildError('Unsafe image cache entry.', {
    file: relative(process.cwd(), path),
    hint: 'Stop cache writers. Inspect the path and any links before retrying. Move the unexpected entry aside and leave link targets intact.',
  })
}

// Check from the common project or staging directory down, even when the cache is missing.
// Ancestors above it (such as a system temp directory) can themselves be links.
function cacheDirectory(dir: string, distDir: string): boolean {
  const parent = dirname(dir)
  const shared = dir === distDir || distDir.startsWith(dir + sep)
  if (!shared && parent !== dir && !cacheDirectory(parent, distDir)) return false
  const entry = lstatSync(dir, { throwIfNoEntry: false })
  if (!entry) return false
  if (!entry.isDirectory()) unsafeCache(dir)
  return true
}

function checkSidecar(path: string, distDir: string) {
  if (!cacheDirectory(dirname(path), distDir)) return false
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return false
  if (!entry.isFile() || entry.nlink !== 1) unsafeCache(path)
  return true
}

async function readSidecar(path: string, distDir: string): Promise<EncodeSidecar | null> {
  if (!checkSidecar(path, distDir)) return null
  try {
    return JSON.parse(await readFile(path, 'utf8')) as EncodeSidecar
  } catch {
    return null
  }
}

function sourceHash(bytes: Uint8Array) {
  return new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
}

/**
 * Fingerprint of encoded files as they are on disk, or undefined when one is missing. A sidecar vouches
 * only for the files it was written with: a failed or interrupted build can leave a newer sidecar next to older files.
 */
async function outputHash(dir: string, files: string[]) {
  const hasher = new Bun.CryptoHasher('sha256')
  for (const file of files) {
    const bytes = await readFile(join(dir, file)).catch(() => undefined)
    if (!bytes) return undefined
    hasher.update(file).update(bytes)
  }
  return hasher.digest('hex')
}

/** `hero-640.webp`, or a name no master owns when another master is itself called hero-640. */
function variantFile(name: string, edge: number, masters: Set<string>) {
  let variant = `${name}-${edge}`
  while (masters.has(variant)) variant += 'w'
  return `${variant}.webp`
}

function imageName(file: string) {
  return basename(file, extname(file))
}

function writeSidecar(sidecar: string, distDir: string, data: EncodeSidecar) {
  const dir = dirname(sidecar)
  if (!cacheDirectory(dir, distDir)) mkdirSync(dir, { recursive: true })
  // Replace the directory entry without ever opening the destination for truncation.
  const temp = join(dir, `.${crypto.randomUUID()}.tmp`)
  writeFileSync(temp, JSON.stringify(data), { flag: 'wx' })
  try {
    checkSidecar(sidecar, distDir)
    renameSync(temp, sidecar)
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
}

function warnHugeMaster(file: string, width: number, height: number, logger: BuildLogger) {
  if (width <= HUGE_DIMENSION && height <= HUGE_DIMENSION) return
  logger.warn(`  images: large master ${relative(process.cwd(), file)} (${width}×${height}) — consider resizing source`)
}

/**
 * Remove outputs no current master accounts for. Filenames are never parsed back into logical
 * names (a master called photo-2024 must survive); the sidecars say which files belong to whom.
 */
export async function pruneStaleImages(distDir: string, cacheDir: string, currentNames: Iterable<string>) {
  const names = new Set(currentNames)
  const keep = new Set<string>()
  for (const name of names) {
    keep.add(`${name}.webp`)
    for (const variant of (await readSidecar(sidecarPath(cacheDir, name), distDir))?.variants ?? [])
      keep.add(variant.file)
  }
  const entries = await readdir(distDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isFile() || !/\.webp$/i.test(entry.name) || keep.has(entry.name)) continue
    await unlink(join(distDir, entry.name))
  }
  if (!cacheDirectory(cacheDir, distDir)) return
  for (const file of readdirSync(cacheDir)) {
    if (!file.endsWith('.json') || names.has(basename(file, '.json'))) continue
    const path = join(cacheDir, file)
    if (checkSidecar(path, distDir)) unlinkSync(path)
  }
}

async function rasterFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await rasterFiles(path)))
      continue
    }
    if (!entry.isFile()) continue
    if (!RASTER_EXT.has(extname(entry.name).toLowerCase())) continue
    out.push(path)
  }
  return out
}

function normalizeImageRoot(root: string | ImageSourceRoot): ImageSourceRoot {
  return typeof root === 'string' ? { dir: root, label: relative(process.cwd(), root) || root } : root
}

export async function assertUniqueImageNames(...roots: Array<string | ImageSourceRoot>) {
  const sourceRoots = roots.map(normalizeImageRoot)
  const byName = new Map<string, string[]>()
  for (const root of sourceRoots) {
    for (const file of await rasterFiles(root.dir)) {
      const name = imageName(file)
      if (name === 'og') continue
      const files = byName.get(name) ?? []
      files.push(file)
      byName.set(name, files)
    }
  }

  const duplicates = [...byName.entries()].filter(([, files]) => files.length > 1)
  if (!duplicates.length) return

  const details = duplicates
    .map(([name, files]) => [`- ${name}`, ...files.map((file) => `  - ${relative(process.cwd(), file)}`)].join('\n'))
    .join('\n')
  const scope = sourceRoots.map((root) => root.label).join(', ')

  throw new BuildError(`Duplicate image logical names found. Rename one master before build.\n${details}`, {
    hint: `Image logical names are file basenames. Keep each basename unique across ${scope}.`,
  })
}

export async function masterNames(roots: ImageSourceRoot[]) {
  return new Set((await Promise.all(roots.map((root) => rasterFiles(root.dir)))).flat().map(imageName))
}

export async function processImageSources(
  roots: ImageSourceRoot[],
  distDir: string,
  cacheDir: string,
  options: Record<string, ImageEncodeOptions> = {},
  logger: BuildLogger = console,
): Promise<Record<string, ImageMeta>> {
  const meta: Record<string, ImageMeta> = {}
  const masters = await masterNames(roots)
  for (const root of roots) {
    Object.assign(meta, await processImages(root.dir, distDir, cacheDir, options, logger, masters))
  }
  return meta
}

/** Keep only the opaque lossy frame. Bun copies the full ICC profile even into a 10px thumbnail. */
async function previewUrl(source: Buffer) {
  const webp = await new Bun.Image(source).resize(10, 10, FIT).webp({ quality: 50 }).buffer()
  for (let offset = 12; offset + 8 <= webp.length;) {
    const size = webp.readUInt32LE(offset + 4)
    const end = offset + 8 + size + (size % 2)
    if (end > webp.length) break
    if (webp.toString('ascii', offset, offset + 4) === 'VP8 ') {
      const simple = Buffer.concat([webp.subarray(0, 12), webp.subarray(offset, end)])
      simple.writeUInt32LE(simple.length - 8, 4)
      return 'data:image/webp;base64,' + simple.toString('base64')
    }
    offset = end
  }
  throw new BuildError('Image preview is missing the WebP frame')
}

function variantEdges(canonicalEdge: number) {
  return [
    ...new Set(
      [...RESPONSIVE_BREAKPOINTS.filter((edge) => edge < canonicalEdge), canonicalEdge]
        .filter((edge) => edge > 0)
        .sort((a, b) => a - b),
    ),
  ]
}

async function opaquePreview(bytes: Buffer) {
  // VP8X also carries color profiles. Only its alpha flag rules out a background.
  // V1 previews could include the source ICC profile. Cache only the new format, or null for alpha.
  const transparent = bytes.toString('ascii', 12, 16) === 'VP8X' && (bytes[20] & 0x10) !== 0
  return transparent ? null : previewUrl(bytes)
}

// A custom Image can omit imgMain. Resolve its input before the template branches,
// using only published files and the source inventory, never the build cache.
export function publishedImageMeta(root: string, dist: string) {
  const meta: Record<string, ImageMeta> = {}
  let inventory: Promise<Set<string>> | undefined
  const dir = join(dist, 'assets/images')
  const read = async (file: string) => {
    const path = join(dir, file)
    if (!lstatSync(path).isFile()) throw new BuildError('Expected a published image file')
    return readFile(path)
  }
  return async (src: string) => {
    const name = imageNameFromSrc(src)
    if (Object.hasOwn(meta, name)) return meta
    const masters = await (inventory ??= imageSourceRoots(root).then(masterNames))
    if (!masters.has(name) || name === 'og' || !cacheDirectory(dir, dist))
      throw new BuildError(`Cannot verify published image "${name}"`)
    const bytes = await read(name + '.webp')
    const { width, height } = await new Bun.Image(bytes).metadata()
    if (!width || !height) throw new BuildError(`Missing dimensions for published image "${name}"`)
    const variants: ImageVariant[] = []
    for (const edge of variantEdges(Math.max(width, height))) {
      const file = variantFile(name, edge, masters)
      const variant = await new Bun.Image(await read(file)).metadata()
      if (variant.width) variants.push({ file, width: variant.width })
    }
    meta[name] = { width, height, variants, preview: (await opaquePreview(bytes)) ?? undefined }
    return meta
  }
}

/** One webp per master — Bun.Image resize + webp at build */
export async function processImages(
  srcDir: string,
  distDir: string,
  cacheDir: string,
  options: Record<string, ImageEncodeOptions> = {},
  logger: BuildLogger = console,
  masters = new Set<string>(),
): Promise<Record<string, ImageMeta>> {
  assertImageApi()
  const meta: Record<string, ImageMeta> = {}
  try {
    if (!(await stat(srcDir)).isDirectory()) return meta
  } catch {
    return meta
  }

  await mkdir(distDir, { recursive: true })

  const files = (await rasterFiles(srcDir)).filter((file) => imageName(file) !== 'og')
  await mapConcurrent(files, CPU_CONCURRENCY, async (file) => {
    const name = imageName(file)
    const { max, quality, preview } = encodeOpts(name, options)
    const out = join(distDir, `${name}.webp`)
    const sourceBytes = await readFile(file)
    const srcHash = sourceHash(sourceBytes)
    const srcMtime = (await stat(file)).mtimeMs
    const { width = 0, height = 0 } = await new Bun.Image(sourceBytes).metadata()
    warnHugeMaster(file, width, height, logger)

    const canonicalEdge = Math.min(max, Math.max(width, height))
    const responsiveSizes = variantEdges(canonicalEdge)

    const files = [`${name}.webp`, ...responsiveSizes.map((edge) => variantFile(name, edge, masters))]
    const sidecar = sidecarPath(cacheDir, name)
    let sidecarData = await readSidecar(sidecar, distDir)
    const fresh =
      sidecarData?.srcMtime === srcMtime &&
      sidecarData.srcHash === srcHash &&
      sidecarData.max === max &&
      sidecarData.quality === quality &&
      sidecarData.outHash !== undefined &&
      sidecarData.outHash === (await outputHash(distDir, files))

    if (!sidecarData || !fresh) {
      const encode = async (edge: number) => {
        const bytes = await new Bun.Image(sourceBytes).resize(edge, edge, FIT).webp({ quality }).bytes()
        const meta = await new Bun.Image(bytes).metadata()
        return { bytes, width: meta.width ?? width, height: meta.height ?? height }
      }
      const canonical = await encode(max)
      await Bun.write(out, canonical.bytes)

      const variants: ImageVariant[] = []
      for (const edge of responsiveSizes) {
        const filename = variantFile(name, edge, masters)
        const variant = edge === max ? canonical : await encode(edge)
        await Bun.write(join(distDir, filename), variant.bytes)
        variants.push({ file: filename, width: variant.width })
      }
      sidecarData = {
        srcMtime,
        srcHash,
        outHash: await outputHash(distDir, files),
        max,
        quality,
        width: canonical.width,
        height: canonical.height,
        sizes: responsiveSizes,
        variants,
      }
      logger.log(`  image ${relative(srcDir, file)} → ${basename(out)} + ${responsiveSizes.length} sizes (q${quality})`)
    }

    const needsPreview =
      preview &&
      sidecarData.previewV2 !== null &&
      !/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(sidecarData.previewV2 ?? '')
    if (needsPreview) {
      const bytes = await readFile(out)
      sidecarData.previewV2 = await opaquePreview(bytes)
    }
    if (!fresh || needsPreview) writeSidecar(sidecar, distDir, sidecarData)

    meta[name] = {
      preview: preview ? (sidecarData.previewV2 ?? undefined) : undefined,
      width: sidecarData.width ?? width,
      height: sidecarData.height ?? height,
      sizes: sidecarData.sizes,
      variants: sidecarData.variants,
    }
  })

  return meta
}

export async function processOgImage(
  srcPath: string,
  distDir: string,
  cacheDir: string,
  logger: BuildLogger = console,
) {
  assertImageApi()
  const sidecar = sidecarPath(cacheDir, 'og')
  if (!(await Bun.file(srcPath).exists())) {
    checkSidecar(sidecar, distDir)
    logger.warn(`images: no OG source at ${srcPath} — skipped`)
    return
  }

  const webp = join(distDir, 'og.webp')
  const png = join(distDir, 'og.png')
  const sourceBytes = await readFile(srcPath)
  const srcMtime = (await stat(srcPath)).mtimeMs
  const srcHash = sourceHash(sourceBytes)
  const previous = await readSidecar(sidecar, distDir)
  const fresh =
    previous?.srcMtime === srcMtime &&
    previous.srcHash === srcHash &&
    previous.outHash !== undefined &&
    previous.outHash === (await outputHash(distDir, ['og.webp', 'og.png']))
  if (fresh) return

  await mkdir(distDir, { recursive: true })
  await new Bun.Image(sourceBytes).resize(1200, 630, FIT).webp({ quality: 82 }).write(webp)
  await new Bun.Image(sourceBytes).resize(1200, 630, FIT).png({ compressionLevel: 6 }).write(png)
  const outHash = await outputHash(distDir, ['og.webp', 'og.png'])
  writeSidecar(sidecar, distDir, { srcMtime, srcHash, outHash, max: 1200, quality: 82 })
  logger.log('  image og → og.webp, og.png')
}
