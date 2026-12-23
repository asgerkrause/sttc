import { mkdir, readdir, rm, writeFile } from 'fs/promises'
import { basename, dirname, join, posix, relative, resolve, sep } from 'path'
import { buildErrorAt, BuildError } from './errors'
import { cutRawElements } from './extract-js'
import { emitStyleFonts, fontFormat, fontMime, fontPreloadsFromCss, isFontFile } from './fonts'
import { assetHash } from './hash'
import { decodeEntities } from './html'
import { exists } from './paths'
import { htmlTokens, readAttr } from './tags'

const COMPONENTS_LINK = '<link rel="stylesheet" href="/assets/css/components.css">'
const COMPONENTS_MARKER = '<!-- @snz-components-css -->'
const PUBLIC_CSS_PREFIX = '/assets/css/'

// One grammar for every pass over CSS text, so comments, strings, and url() contents are never read as CSS.
const COMMENT = String.raw`/\*[^*]*(?:\*(?!/)[^*]*)*(?:\*/|$)`
const ESCAPE = String.raw`\\(?:\r\n|[\s\S])`
const STRING = String.raw`"(?:[^"\\\n\r\f]|${ESCAPE})*(?:"|(?=[\n\r\f]|$))|'(?:[^'\\\n\r\f]|${ESCAPE})*(?:'|(?=[\n\r\f]|$))`
const URL_TOKEN = String.raw`(?<![\w-])url\((?:\s*(?:${STRING})\s*|(?:[^"'()\\]|${ESCAPE})*)\)`
/** Up to the `;` of a statement; never into a block. */
const STATEMENT_REST = String.raw`(?:${COMMENT}|${URL_TOKEN}|${STRING}|[^;{}"'/]|/(?!\*))*`
const IMPORT = String.raw`@import(?![\w-])(?:\s|${COMMENT})*(${URL_TOKEN}|${STRING}|[^\s;"'(){}]+)(${STATEMENT_REST})(?:;|$)`
/** What may come before an @import. */
const PRELUDE = String.raw`(?:\s|${COMMENT}|@(?:charset|layer)(?![\w-])${STATEMENT_REST};)*`

const COMMENTS_RE = new RegExp(`((?:${COMMENT})+)|${URL_TOKEN}|${STRING}|${ESCAPE}`, 'gi')
const LINE_BREAKS_RE = new RegExp(String.raw`((?<!\s)\s*\n\s*)|${STRING}|${ESCAPE}`, 'g')
const IMPORTS_AND_URLS_RE = new RegExp(`${IMPORT}|(${URL_TOKEN})|${COMMENT}|${STRING}|${ESCAPE}`, 'gi')
const PRELUDE_START_RE = new RegExp(`^${PRELUDE}`, 'i')
const PRELUDE_ONLY_RE = new RegExp(`^${PRELUDE}$`, 'i')
const HOISTED = String.raw`/\*sttc-import-(\d+)\*/`
const HOISTED_RE = new RegExp(HOISTED, 'g')
const LAYERS_AND_HOISTED_RE = new RegExp(
  `${HOISTED}|@layer(?![\\w-])(${STATEMENT_REST})|([{}])|${COMMENT}|${URL_TOKEN}|${STRING}|${ESCAPE}`,
  'gi',
)
// Text on both sides of a removed comment, with a space between: these pairs would become one token.
const JOINED_TOKENS_RE = /(?:[\w\u0080-\uffff@#-] [\w\u0080-\uffff\\%(-]|(?<![\w-])\d+ \.|\/ \*)$/

/** Where the build copies each source folder, under /assets/. */
const COPIED_TO = new Map([
  ['styles', 'css'],
  ['app', 'js'],
  ['images', 'images'],
  ['videos', 'videos'],
  ['files', 'files'],
])

export type CssBlock = { source: string; css: string }
export type RouteCssAsset = { href: string; filename: string }
export type ProjectCssAsset = { filename: string; fontPreloads: string[] }

const COMPONENTS_LAYER = 'snz.components'
const PAGES_LAYER_ROOT = 'snz.pages'

function stripComments(css: string) {
  return css.replace(COMMENTS_RE, (token, comments: string | undefined, offset: number) => {
    if (comments === undefined) return token
    const around = `${css.slice(Math.max(0, offset - 16), offset)} ${css.charAt(offset + token.length)}`
    return JOINED_TOKENS_RE.test(around) ? ' ' : ''
  })
}

function minifyCss(css: string) {
  // Keep nesting intact — aggressive minify broke nested selectors in component bundles.
  return stripComments(css)
    .replace(LINE_BREAKS_RE, (token, breaks: string | undefined) => (breaks === undefined ? token : '\n'))
    .trim()
}

export type StyleBlocks = { html: string; css: string[] }

export function stripStyleBlocks(html: string): StyleBlocks {
  const css: string[] = []
  const cleaned = cutRawElements(html, ({ name, attrs, body }) => {
    if (name.toLowerCase() !== 'style') return false
    const text = body.trim()
    const media = decodeEntities(readAttr(attrs, 'media') ?? '').trim()
    if (text) css.push(!media || media.toLowerCase() === 'all' ? text : `@media ${media} {\n${text}\n}`)
    return true
  })
  return { html: cleaned, css }
}

export { prepareComponents } from './components'

export function rejectStyleInRoute(html: string, file: string) {
  for (const token of htmlTokens(html)) {
    if (token.kind !== 'raw' || token.name.toLowerCase() !== 'style') continue
    throw buildErrorAt(`<style> not allowed in routes`, html, token.index, {
      file,
      hint: 'Route <style> blocks are only allowed in authored static routes. Put content styles in component <style> blocks or src/styles.css.',
    })
  }
}

export function extractRouteStyleBlocks(html: string): StyleBlocks {
  return stripStyleBlocks(html)
}

function layerIdent(value: string) {
  const ident = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return /^[a-z_]/.test(ident) ? ident : `r-${ident || 'index'}`
}

export function routeCssLayer(slug: string) {
  return `${PAGES_LAYER_ROOT}.${layerIdent(slug === 'index' ? 'index' : slug)}`
}

function wrapLayer(layer: string, css: string) {
  return `@layer ${layer} {\n${css}\n}`
}

function resolveCssSpecifier(specifier: string, fromFile: string, stylesDir: string) {
  const spec = specifier.trim()
  if (!spec || /^(data:|https?:|\/\/)/i.test(spec)) return null
  if (spec.startsWith(PUBLIC_CSS_PREFIX)) return resolve(stylesDir, spec.slice(PUBLIC_CSS_PREFIX.length))
  if (spec.startsWith('/')) return null
  return resolve(dirname(fromFile), spec)
}

/** The address inside a url() or string token. */
function urlSpec(token: string) {
  return token.replace(/^url\(\s*|\s*\)$/gi, '').replace(/^(["'])([\s\S]*)\1$/, '$2')
}

type FlattenContext = {
  stylesDir: string
  distCssDir: string
  fonts: Map<string, string>
  /** External @import statements in source order. The flattened CSS holds a marker comment for each. */
  external: string[]
}

/** Points a url() of an inlined file at the copy the build made of its target. */
async function rebaseUrl(token: string, fromFile: string, context: FlattenContext) {
  const spec = urlSpec(token)
  const resolved = resolveCssSpecifier(spec, fromFile, context.stylesDir)
  if (!resolved) return token
  const font = context.fonts.get(resolved) ?? context.fonts.get(basename(resolved))
  if (font) return `url("./${font}")`
  if (isFontFile(resolved) || /\.(ttf|otf)$/i.test(resolved)) {
    throw new BuildError(`Missing font file "${spec}"`, {
      file: fromFile,
      hint: 'Point @font-face at a WOFF or WOFF2 file under src/styles.',
    })
  }

  const path = spec.replace(/[?#][\s\S]*$/, '')
  if (!path || path.startsWith('/')) return token
  const [folder, ...rest] = relative(dirname(context.stylesDir), resolve(dirname(fromFile), path)).split(sep)
  const copiedTo = COPIED_TO.get(folder)
  if (!copiedTo) return token
  const target = `${copiedTo === 'css' ? '.' : `../${copiedTo}`}/${rest.join('/')}`
  if (posix.normalize(target) === posix.normalize(path)) return token
  if (!(await exists(join(context.distCssDir, decodePath(target))))) return token
  const start = token.lastIndexOf(spec)
  return token.slice(0, start) + target + token.slice(start + path.length)
}

function decodePath(path: string) {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

async function flattenCss(
  entryFile: string,
  context: FlattenContext,
  stack: string[] = [],
  conditions: string[] = [],
): Promise<string> {
  const real = resolve(entryFile)
  if (stack.includes(real)) {
    throw new BuildError(`Circular CSS @import: ${[...stack, real].join(' -> ')}`, {
      file: entryFile,
      hint: 'Remove the cycle, or import the shared file from one parent only.',
    })
  }
  const source = await Bun.file(real)
    .text()
    .catch(() => null)
  if (source === null) {
    throw new BuildError(`Missing CSS import "${entryFile}"`, {
      file: stack.at(-1) ?? entryFile,
      hint: 'Point @import at a file under src/styles, or use @import "/assets/css/..." for that tree.',
    })
  }

  const parts: string[] = []
  let text = ''
  let cursor = 0
  let beforeRules = true
  for (const match of source.matchAll(IMPORTS_AND_URLS_RE)) {
    const [token, target, rest = '', url] = match
    if (target === undefined && url === undefined) continue
    text += source.slice(cursor, match.index)
    cursor = match.index + token.length
    if (url !== undefined) {
      text += await rebaseUrl(url, real, context)
      continue
    }
    beforeRules &&= PRELUDE_ONLY_RE.test(text)
    parts.push(text)
    text = ''
    const resolved = resolveCssSpecifier(urlSpec(target), real, context.stylesDir)
    const own = stripComments(rest).trim()
    if (resolved) {
      const nested = await flattenCss(resolved, context, [...stack, real], own ? [...conditions, own] : conditions)
      parts.push(wrapImportConditions(nested, own))
    } else if (beforeRules) {
      parts.push(`/*sttc-import-${context.external.length}*/`)
      context.external.push(externalImport(token, target, own, conditions, real))
    } else {
      parts.push(token) // Browsers ignore an import after a rule, so it stays where it has no effect.
    }
  }
  parts.push(text + source.slice(cursor))
  return parts.join('\n')
}

/**
 * An external import keeps its own conditions and gains those of the imports around it. One rule holds
 * one set, so a second set imports a `data:` sheet that holds the inner rule.
 */
function externalImport(token: string, target: string, own: string, conditions: string[], file: string) {
  let statement = token.endsWith(';') ? token : `${token};`
  let conditional = own !== ''
  for (const outer of conditions.toReversed()) {
    if (conditional && urlSpec(target).startsWith('/')) {
      throw new BuildError(`@import ${target} cannot be combined with "${outer}"`, {
        file,
        hint: 'Use a full https: URL, or import it from src/styles.css without a wrapping condition.',
      })
    }
    statement = conditional
      ? `@import url("data:text/css,${encodeURIComponent(statement)}") ${outer};`
      : `@import ${target} ${outer};`
    conditional = true
  }
  return statement
}

/**
 * Browsers drop an @import that follows a rule, so external imports move above the inlined rules, in order.
 * Layers rank by first appearance, so the layers of the rules an import moves over are declared before it.
 */
function hoistImports(css: string, external: string[]) {
  if (!external.length) return css
  const prelude = css.match(PRELUDE_START_RE)?.[0] ?? ''
  const rules = css.slice(prelude.length)
  const statements = [prelude.replace(HOISTED_RE, (_, index: string) => external[Number(index)])]
  let layersBefore = ''
  let depth = 0
  for (const [, index, layers, brace] of rules.matchAll(LAYERS_AND_HOISTED_RE)) {
    if (brace) depth += brace === '{' ? 1 : -1
    else if (index !== undefined) {
      statements.push(layersBefore + external[Number(index)])
      layersBefore = ''
    } else if (depth === 0 && layers?.trim())
      layersBefore += `@layer ${layers.trim()};
`
  }
  return [...statements, rules].join('\n')
}

/**
 * `@import "x.css" layer(name) supports(cond) media;` inlines as
 * `@media media { @supports cond { @layer name { … } } }`, the cascade the import rule would have
 * produced. Each part is optional; a bare `layer` gives an anonymous layer.
 */
function wrapImportConditions(css: string, conditions: string) {
  let rest = conditions
  let out = css
  const layer = rest.match(/^layer(?:\(([^)]*)\))?(?=\s|$)/)
  if (layer) {
    const name = layer[1]?.trim()
    out = `@layer ${name ? `${name} ` : ''}{\n${out}\n}`
    rest = rest.slice(layer[0].length).trim()
  }
  if (rest.startsWith('supports(')) {
    const end = matchingParen(rest, 'supports'.length)
    out = `@supports ${rest.slice('supports'.length, end + 1)} {\n${out}\n}`
    rest = rest.slice(end + 1).trim()
  }
  return rest ? `@media ${rest} {\n${out}\n}` : out
}

function matchingParen(text: string, open: number) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) return i
  }
  return text.length - 1
}

export async function bundleProjectCss(
  stylesFile: string,
  stylesDir: string,
  distCssDir: string,
): Promise<ProjectCssAsset | null> {
  for (const entry of await readdir(distCssDir).catch(() => [])) {
    if (/^styles(\.[a-f0-9]+)?\.css$/i.test(entry)) {
      await rm(join(distCssDir, entry), { force: true })
    }
  }
  if (!(await Bun.file(stylesFile).exists())) return null

  await mkdir(distCssDir, { recursive: true })
  const fonts = await emitStyleFonts(stylesDir, distCssDir)
  const external: string[] = []
  const flattened = await flattenCss(stylesFile, { stylesDir, distCssDir, fonts, external })
  const minified = minifyCss(
    hoistImports(flattened, external).replace(
      /url\("\.\/([^"]+\.woff2?)"\)\s*format\(\s*["'](?:truetype|opentype)["']\s*\)/gi,
      (_all, file: string) => `url("./${file}") format("${fontFormat(file)}")`,
    ),
  )
  const hash = assetHash(minified)
  const filename = `styles.${hash}.css`
  await writeFile(join(distCssDir, filename), minified)

  return { filename, fontPreloads: fontPreloadsFromCss(minified) }
}

export function injectFontPreloads(shellHtml: string, hrefs: string[]) {
  const stripped = shellHtml.replace(/\n?\s*<link rel="preload"[^>]*as="font"[^>]*>/g, '')
  if (!hrefs.length) return stripped
  const links = hrefs
    .map((href) => `  <link rel="preload" href="${href}" as="font" type="${fontMime(href)}" crossorigin>`)
    .join('\n')
  const styles = stripped.match(/\n\s*<link rel="stylesheet" href="\/assets\/css\/styles(\.[a-f0-9]+)?\.css">/)
  if (styles?.index !== undefined) {
    return `${stripped.slice(0, styles.index)}\n${links}${stripped.slice(styles.index)}`
  }
  return stripped.replace('</head>', `${links}\n</head>`)
}

/**
 * Bundles all component <style> blocks into dist/assets/css/components.{hash}.css.
 * Returns the hashed filename, or null when there are no styles to bundle.
 */
export async function bundleComponentCss(blocks: CssBlock[], distCssDir: string): Promise<string | null> {
  // Wipe any previous hashed components bundle so we don't leak stale files.
  for (const entry of await readdir(distCssDir).catch(() => [])) {
    if (/^components(\.[a-f0-9]+)?\.css$/i.test(entry)) {
      await rm(join(distCssDir, entry), { force: true })
    }
  }
  if (blocks.length === 0) return null

  const parts = blocks.map(({ source, css }) => `/* ${source} */\n${css}\n`)
  const layered = wrapLayer(COMPONENTS_LAYER, parts.join('\n'))
  const minified = minifyCss(layered)
  const hash = assetHash(minified)
  const filename = `components.${hash}.css`
  await mkdir(distCssDir, { recursive: true })
  await writeFile(join(distCssDir, filename), minified)
  return filename
}

export async function bundleRouteCss(
  slug: string,
  cssBlocks: string[],
  distCssDir: string,
): Promise<RouteCssAsset | null> {
  const css = cssBlocks
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n')
  if (!css) return null

  const layer = routeCssLayer(slug)
  const minified = minifyCss(wrapLayer(layer, css))
  const hash = assetHash(minified)
  const base = layerIdent(slug === 'index' ? 'index' : slug)
  const filename = `${base}.${hash}.css`
  const routesDir = join(distCssDir, 'routes')
  await mkdir(routesDir, { recursive: true })
  await writeFile(join(routesDir, filename), minified)
  return { href: `/assets/css/routes/${filename}`, filename }
}

export function routeCssLink(asset: RouteCssAsset) {
  return `<link rel="stylesheet" href="${asset.href}" data-snz-route-css>`
}

export function injectComponentStylesLink(shellHtml: string, hashedFilename: string | null) {
  let html = shellHtml.replace(COMPONENTS_LINK, '').replace(COMPONENTS_MARKER, '')
  html = html.replace(/<link rel="stylesheet" href="\/assets\/css\/components(\.[a-f0-9]+)?\.css">/g, '')

  if (!hashedFilename) return html

  const link = `  <link rel="stylesheet" href="/assets/css/${hashedFilename}">`

  if (shellHtml.includes(COMPONENTS_MARKER)) {
    return shellHtml.replace(COMPONENTS_MARKER, link)
  }

  if (html.match(/<link rel="stylesheet" href="\/assets\/css\/components/)) return html
  const stylesLink = html.match(/<link rel="stylesheet" href="\/assets\/css\/styles(\.[a-f0-9]+)?\.css">/)
  if (stylesLink) return html.replace(stylesLink[0], `${stylesLink[0]}\n${link}`)
  return html.replace('</head>', `${link}\n</head>`)
}

export function injectGlobalStylesLink(shellHtml: string, hashedFilename: string | null) {
  const withoutLink = shellHtml.replace(
    /\n?\s*<link rel="stylesheet" href="\/assets\/css\/styles(\.[a-f0-9]+)?\.css">/g,
    '',
  )
  if (!hashedFilename) return withoutLink
  const link = `  <link rel="stylesheet" href="/assets/css/${hashedFilename}">`
  return withoutLink.replace('</head>', `${link}\n</head>`)
}
