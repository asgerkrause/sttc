import { mkdirSync, writeFileSync } from 'fs'
import { mkdir, readdir, rm, writeFile } from 'fs/promises'
import { basename, dirname, join, posix, relative, resolve, sep } from 'path'
import { cssTokens, type CssToken } from './css-tokens'
import { buildErrorAt, BuildError } from './errors'
import { cutRawElements } from './extract-js'
import { emitFont, emitStyleFonts, fontFormat, fontMime, fontPreloadsFromCss, isFontFile } from './fonts'
import { assetHash } from './hash'
import { decodeEntities } from './html'
import { exists } from './paths'
import { rawElements, readAttr } from './tags'

const COMPONENTS_LINK = '<link rel="stylesheet" href="/assets/css/components.css">'
const COMPONENTS_MARKER = '<!-- @snz-components-css -->'
const PUBLIC_CSS_PREFIX = '/assets/css/'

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

const ANONYMOUS_LAYER_RE = /^layer(?![\w(-])/i
const LAYER_RE = /^@layer(?![\w-])/i
const COMPONENTS_LAYER = 'snz.components'
const PAGES_LAYER_ROOT = 'snz.pages'

const cssText = (tokens: CssToken[]) => tokens.map((token) => token.text).join('')

/** Drops comments, with a space where the tokens on both sides would become one. */
function withoutComments(css: string) {
  const kept: CssToken[] = []
  let commented = false
  for (const token of cssTokens(css)) {
    if (token.kind === 'comment') {
      commented = true
      continue
    }
    const before = commented ? kept.at(-1) : undefined
    commented = false
    if (before?.kind === 'space' && token.kind === 'space') {
      before.text += token.text
      continue
    }
    if (before && wouldJoin(before, token)) kept.push({ kind: 'space', text: ' ' })
    kept.push(token)
  }
  // Without its comment, a `url(` that was malformed may be one token.
  const broken = kept.some(({ text }, i) => text === '(' && kept[i - 1]?.text.toLowerCase() === 'url')
  return broken ? cssTokens(cssText(kept)) : kept
}

function stripComments(css: string) {
  return css.includes('/*') ? cssText(withoutComments(css)) : css
}

function wouldJoin(before: CssToken, after: CssToken) {
  if (before.text === '/') return after.text === '*'
  if (/^-?\d+$/.test(before.text) && after.text === '.') return true
  const open = before.kind === 'word' || before.kind === 'at' || before.text === '#' || before.text === '@'
  return open && (after.kind === 'word' || after.kind === 'url' || after.text === '(' || after.text === '%')
}

function minifyCss(css: string) {
  // Keep nesting intact — aggressive minify broke nested selectors in component bundles.
  return withoutComments(css)
    .map(({ kind, text }) => (kind === 'space' && text.includes('\n') ? '\n' : text))
    .join('')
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
  for (const token of rawElements(html)) {
    if (token.name.toLowerCase() !== 'style') continue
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
  onStyle?: (file: string) => void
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
  // The font scan skips symlinks, so a font behind one is copied when the CSS names it.
  if (!context.fonts.has(resolved) && isFontFile(resolved) && resolved.startsWith(context.stylesDir + sep)) {
    if (await exists(resolved)) context.fonts.set(resolved, await emitFont(resolved, context.distCssDir))
  }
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
  // The name of a folder can hold characters that end an unquoted url().
  const address = target.replace(/[\t\n\f\r "'()\\]/g, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`)
  return token.slice(0, start) + address + token.slice(start + path.length)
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
  beforeRules = true,
): Promise<string> {
  const real = resolve(entryFile)
  context.onStyle?.(real)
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

  if (!/@import|url\(/i.test(source)) return source

  const tokens = cssTokens(source)
  const parts: string[] = []
  let text = ''
  let statementStart = 0
  let imported = false
  let notImportsBefore = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const end = i >= notImportsBefore && isAt(token, 'import') ? statementEnd(tokens, i) : 0
    const statement = end ? readImport(tokens.slice(i, end + 1)) : undefined
    if (!statement) {
      text += token.kind === 'url' ? await rebaseUrl(token.text, real, context) : token.text
      notImportsBefore = Math.max(notImportsBefore, end)
      continue
    }
    beforeRules &&= isPrelude(tokens.slice(statementStart, i), imported)
    imported = true
    i = end
    statementStart = end + 1
    parts.push(text)
    text = ''
    const { target } = statement
    const own = stripComments(statement.rest).trim()
    const resolved = resolveCssSpecifier(urlSpec(target), real, context.stylesDir)
    if (resolved) {
      // External imports inside an anonymous layer leave the file, and can only stay in its layer by name.
      const count = context.external.length
      const named = own.replace(ANONYMOUS_LAYER_RE, () => `layer(sttc-import-${count})`)
      const around = named ? [...conditions, named] : conditions
      const nested = await flattenCss(resolved, context, [...stack, real], around, beforeRules)
      parts.push(wrapImportConditions(nested, context.external.length > count ? named : own))
    } else if (beforeRules) {
      parts.push(`/*sttc-import-${context.external.length}*/`)
      context.external.push(externalImport(statement.text, target, own, conditions, real))
    } else {
      parts.push(statement.text) // Browsers ignore an import after a rule, so it stays where it has no effect.
    }
  }
  parts.push(text)
  return parts.join('\n')
}

function isAt(token: CssToken | undefined, name: string) {
  return token?.kind === 'at' && token.text.toLowerCase() === `@${name}`
}

/** Index of the `;` that ends a statement, of the brace that shows it is a block, or the end. */
function statementEnd(tokens: CssToken[], from: number) {
  let end = from
  while (end < tokens.length && !(tokens[end].kind === 'char' && /[;{}]/.test(tokens[end].text))) end++
  return end
}

/** Splits an @import with its `;` into the address and the conditions. Undefined when it is not a valid statement. */
function readImport(tokens: CssToken[]) {
  const last = tokens.at(-1)
  if (last?.text === '{' || last?.text === '}') return undefined
  const body = tokens.slice(1, last?.text === ';' ? -1 : undefined)
  const start = body.findIndex(({ kind }) => kind !== 'space' && kind !== 'comment')
  if (start < 0) return undefined
  const bare = body
    .slice(start)
    .findIndex(({ kind, text }) => /^(?:space|comment|string|url)$/.test(kind) || /^[()]$/.test(text))
  const stop =
    body[start].kind === 'string' || body[start].kind === 'url' ? start + 1 : bare < 0 ? body.length : start + bare
  if (stop === start) return undefined
  return { text: cssText(tokens), target: cssText(body.slice(start, stop)), rest: cssText(body.slice(stop)) }
}

/** Whether an @import may follow: only @charset and, before the first one, @layer statements may come before it. */
function isPrelude(tokens: CssToken[], imported: boolean) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind === 'space' || tokens[i].kind === 'comment') continue
    if (!isAt(tokens[i], 'charset') && (imported || !isAt(tokens[i], 'layer'))) return false
    i = statementEnd(tokens, i)
    if (tokens[i]?.text !== ';') return false
  }
  return true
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
  const tokens = cssTokens(css)
  const importAt = (token: CssToken) => external[Number(token.text.match(/^\/\*sttc-import-(\d+)\*\/$/)?.[1])]
  const last = tokens.findLastIndex((token) => importAt(token) !== undefined)
  if (last < 0) return css

  // Imports that already come first stay as they are, with the @charset and @layer statements before them.
  let head = 0
  let imported = false
  for (let i = 0; i <= last; i++) {
    const end = statementEnd(tokens, i)
    if (importAt(tokens[i]) !== undefined) imported = true
    else if (isPrelude([tokens[i]], true)) continue
    else if (!imported && isPrelude(tokens.slice(i, end + 1), false)) i = end
    else break
    head = i + 1
  }
  const statements = [
    cssText(tokens.slice(0, head).map((token) => ({ ...token, text: importAt(token) ?? token.text }))),
  ]

  // `layers` holds the layers seen in a block since the last import, each inside the blocks around it.
  const blocks = [{ prelude: '', layers: '' }]
  let start = head
  for (let i = head; i <= last; i++) {
    const { kind, text } = tokens[i]
    const block = blocks[blocks.length - 1]
    const statement = importAt(tokens[i])
    if (statement !== undefined) {
      let layers = ''
      for (const open of blocks.toReversed()) {
        layers = open.layers + layers
        if (layers && open.prelude) layers = `${open.prelude}{${layers}}`
        open.layers = ''
      }
      statements.push(declareLayers(layers, imported) + statement)
      imported = true
    } else if (kind === 'char' && /[;{}]/.test(text)) {
      let prelude = stripComments(cssText(tokens.slice(start, i))).trim()
      if (text === ';' && LAYER_RE.test(prelude)) block.layers += `${prelude};`
      if (text === '{') {
        if (/^@layer$/i.test(prelude)) {
          // Nothing can refer to an anonymous layer, so it gets a name here.
          prelude = `@layer sttc-anonymous-${i}`
          tokens[i] = { kind, text: ` sttc-anonymous-${i} {` }
        }
        blocks.push({ prelude, layers: '' })
      } else if (text === '}' && blocks.length > 1) {
        blocks.pop()
        if (block.layers || LAYER_RE.test(block.prelude))
          blocks[blocks.length - 1].layers += `${block.prelude}{${block.layers}}`
      }
    } else continue
    start = i + 1
  }
  return [...statements, cssText(tokens.slice(head))].join('\n')
}

/** Between two imports only another import may stand, so there the declarations go into a `data:` sheet. */
function declareLayers(layers: string, imported: boolean) {
  const statements = layers.replaceAll('{}', ';')
  if (!layers || (!imported && !statements.includes('{'))) return statements && `${statements}\n`
  return `@import url("data:text/css,${encodeURIComponent(layers)}");\n`
}

/**
 * `@import "x.css" layer(name) supports(cond) media;` inlines as
 * `@media media { @supports cond { @layer name { … } } }`, the cascade the import rule would have
 * produced. Each part is optional; a bare `layer` gives an anonymous layer.
 */
function wrapImportConditions(css: string, conditions: string) {
  let rest = conditions
  let out = css
  const layer = rest.match(/^layer(?:\(([^)]*)\)|(?![\w(-]))/i)
  if (layer) {
    const name = layer[1]?.trim()
    out = `@layer ${name ? `${name} ` : ''}{\n${out}\n}`
    rest = rest.slice(layer[0].length).trim()
  }
  if (/^supports\(/i.test(rest)) {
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
  onStyle?: (file: string) => void,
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
  const flattened = await flattenCss(stylesFile, { stylesDir, distCssDir, fonts, external, onStyle })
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
export async function bundleComponentCss(
  blocks: CssBlock[],
  distCssDir: string,
  write: (path: string, contents: string) => Promise<void> = writeFile,
): Promise<string | null> {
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
  await write(join(distCssDir, filename), minified)
  return filename
}

export async function bundleRouteCss(
  slug: string,
  cssBlocks: string[],
  distCssDir: string,
  write: (path: string, contents: string) => void = writeFileSync,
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
  mkdirSync(routesDir, { recursive: true })
  write(join(routesDir, filename), minified)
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
