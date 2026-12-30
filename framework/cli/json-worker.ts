import { isAbsolute, relative, sep } from 'path'
import { checkDiscoveryPaths } from '../build/audit'
import { vercelDefaults } from '../build/check'
import { auditPublication } from '../build/discovery-audit'
import { BuildError, jsonResult, repairSafety, type BuildErrorFrame } from '../build/errors'
import { buildForDiscovery, type LaunchReport } from '../build/index'
import { root } from '../build/paths'

const marker = process.env.STTC_VERIFY_MARKER
const send = process.send?.bind(process)
delete process.env.STTC_VERIFY_MARKER
delete process.env.SNZ_DEV

// Match only the fixed start of a check. Values, quoted source, nested errors and hints
// can all contain private data, even when the check itself is a warning.
const remedies = new Map([
  ['launch site.url', 'Set site.url to the public HTTPS origin.'],
  ['launch image missing', 'Set image to the social preview path.'],
  ['launch OG master', 'Replace the placeholder with a readable 1200×630 src/images/og.png.'],
  ['launch name', 'Replace the starter placeholder in site.name.'],
  ['launch description', 'Replace the starter placeholder in site.description.'],
  ['launch title', 'Replace the starter placeholder with a specific home page title.'],
  ['missing page title', 'Set a title on the route SEO directive.'],
  ['multiple page titles', 'Keep one title in the page head.'],
  ['duplicate page title', 'Give each page a distinct SEO title.'],
  ['missing meta description', 'Set a description on the route SEO directive.'],
  ['multiple meta descriptions', 'Keep one description in the page head.'],
  ['scaffold meta description', 'Replace the placeholder with a specific route summary.'],
  ['weak meta description', 'Write a specific summary of 50–160 characters.'],
  ['duplicate meta description', 'Give each route a distinct summary.'],
  ['missing H1', 'Add a visible h1 naming the page.'],
  ['multiple H1s', 'Keep one h1 and demote section headings.'],
  ['image missing alt', 'Add meaningful alt text or an empty alt for a decorative image.'],
  ['link has no accessible name', 'Add visible link text or an aria-label.'],
  ['vague link text', 'Describe the destination in the link text.'],
  ['duplicate id', 'Choose distinct IDs for sections and headings.'],
  ['product.path', 'Match the product path to a canonical page.'],
  ['author.url', 'Check the local profile path or confirm its redirect.'],
  ['public post has no author', 'Set a post author and matching site author.'],
  ['draft content emitted', 'Check draft flags and remove unexpected draft output at its source.'],
  ['private URL', 'Replace local and private URLs with public URLs.'],
  ['broken route', 'Correct the internal link or add the missing page.'],
  ['broken link', 'Correct the link or add the missing file.'],
  ['broken asset', 'Correct the asset link or add its source.'],
  ['missing public asset', 'Check the asset path and public media sources.'],
  ['unresolved template placeholder', 'Supply the missing attribute or template data.'],
  ['render-blocking script', 'Use a module, defer or async for head scripts.'],
  ['emitted CSS still contains @import', 'Bundle local styles before publishing.'],
  ['TTF and OTF fonts', 'Supply WOFF or WOFF2 fonts under src/styles.'],
  ['immutable Cache-Control', 'Limit immutable caching to hashed assets.'],
  ['discovery files', 'Give discovery files short Cache-Control headers with max-age=3600.'],
  ['media.input', 'Set the CMS image input to src/images.'],
  ['media.output', 'Set the CMS media output to /assets/images.'],
  ['missing {{title}} placeholder', 'Render the record title in the template.'],
  ['component script appears to run active work', 'Guard active work with snz.onActive or snz.onVisible.'],
])

function projectFile(path?: string) {
  if (!path || typeof path !== 'string') return
  const file = (isAbsolute(path) ? relative(root, path) : path).split(sep).join('/')
  if (
    /^(?:(?:src|dist|content)\/|vercel\.json$|\.pages\.yml$)/.test(file) &&
    !/[\p{Cc}\\:]/u.test(file) &&
    !file.split('/').includes('..')
  )
    return file
}

function checkFinding(raw: string, frames?: Map<string | undefined, BuildErrorFrame>) {
  if (raw.startsWith('draft leak check skipped')) {
    const record = /^draft leak check skipped for ([^:\r\n]+): /.exec(raw)?.[1]
    return new BuildError('draft leak check skipped', {
      file: projectFile(record),
      hint: 'Check draft records and resolve conflicting route ownership.',
    })
  }
  const match = /^((?:[A-Za-z]:)?[^:\r\n]+)(?::(\d+))?: (.*)/.exec(raw)
  const reason = match?.[3] ?? raw
  const target = /^broken (?:route|asset|link) (.+)$/.exec(reason)?.[1]
  const source = target ? frames?.get(target) : undefined
  const file = projectFile(source?.file) ?? projectFile(match?.[1])
  const line = source?.line ?? (match?.[2] ? Number(match[2]) : undefined)
  if (file === 'vercel.json') {
    if (reason.startsWith('invalid JSON'))
      return new BuildError('invalid JSON', { file, hint: 'Correct JSON syntax and check deployment settings.' })
    for (const [key, , label] of vercelDefaults()) {
      if (reason.startsWith(key + ' should be '))
        return new BuildError(key + ' setting', {
          file,
          hint: 'Set ' + key + ' to ' + label + ' for static deployment.',
        })
    }
  }
  const sheets = /^\d+ render-blocking stylesheets/.exec(reason)?.[0]
  if (sheets)
    return new BuildError(sheets, {
      file,
      hint: 'Consolidate head stylesheets or mark route CSS with data-snz-route-css.',
    })
  if (reason.startsWith('image ') && reason.includes(' sizes="'))
    return new BuildError('image sizes', {
      file,
      line,
      hint: 'Use a nonnegative CSS length matching the displayed width.',
    })
  const author = /^authors\[\d+\]\.url/.exec(reason)?.[0]
  if (author) return new BuildError(author, { file, line, hint: remedies.get('author.url') })
  for (const [message, hint] of remedies) {
    if (reason.startsWith(message)) return new BuildError(message, { file, line, hint })
  }
  return new BuildError('Launch check finding', {
    file,
    line,
    hint: 'Inspect sttc check --launch locally for details before handoff.',
  })
}

function buildFinding(error: unknown) {
  const file = error instanceof BuildError ? projectFile(error.file) : undefined
  const line = error instanceof BuildError && Number.isSafeInteger(error.line) ? error.line : undefined
  if (file === 'src/site.json')
    return new BuildError('Invalid site configuration', {
      file,
      line,
      hint: 'Check JSON syntax and required site settings.',
    })
  if (file?.startsWith('content/') || file?.startsWith('src/collections/'))
    return new BuildError('Collection build failed', {
      file,
      line,
      hint: 'Check record syntax, fields and the collection loader.',
    })
  return new BuildError('Production build failed', {
    file,
    line,
    hint: 'Inspect sttc check --launch locally and correct the source.',
  })
}

function describe(item: { file?: string; line?: number; message: string; hint?: string; route?: string }) {
  const location = item.file && item.line ? item.file + ':' + item.line : item.file
  return [item.route, location, item.message, item.hint].filter(Boolean).join(' · ')
}

async function verifyLaunch() {
  const launch: LaunchReport = { published: false, lockCleanupFailed: false }
  const warnings: BuildError[] = []
  const errors: (BuildError | ReturnType<typeof auditPublication>[number])[] = []
  let discovery: { routes: number; posts: number } | undefined
  const logger = {
    log() {},
    warn() {
      if (!launch.checks)
        warnings.push(new BuildError('Build warning', { hint: 'Inspect sttc check locally for details.' }))
    },
  }
  try {
    checkDiscoveryPaths()
  } catch {
    return { errors: [new BuildError('Launch preflight failed', { hint: repairSafety })], warnings, published: false }
  }
  try {
    await buildForDiscovery(
      { logger, launch: true, allowBrokenLinks: false },
      (publication) => {
        // A comparison failure must not throw through the build lock and roll back a checked publication.
        try {
          for (const finding of auditPublication(publication)) errors.push(finding)
          discovery = { routes: publication.routes.length, posts: publication.posts.length }
        } catch {
          errors.push(
            new BuildError('Discovery comparison failed', {
              hint: 'Inspect published files and rerun verification.',
            }),
          )
        }
      },
      launch,
    )
  } catch (error) {
    if (!launch.checks?.errors.length) errors.push(buildFinding(error))
  }
  if (launch.checks) {
    const frames = new Map(launch.checks.frames?.map((frame) => [frame.label, frame]))
    for (const error of launch.checks.errors) errors.push(checkFinding(error, frames))
    for (const warning of launch.checks.warnings) warnings.push(checkFinding(warning))
  }
  if (launch.lockCleanupFailed)
    errors.push(
      new BuildError('Build lock cleanup failed', {
        file: '.snz/build.lock',
        hint: 'Confirm no build is active and inspect the lock contents and permissions before retrying.',
      }),
    )
  return { errors, warnings, published: launch.published, discovery: launch.published ? discovery : undefined }
}

const { errors, warnings, published, discovery } = await verifyLaunch()
const sttcResult = jsonResult(
  'verify',
  errors.map((error) => (error instanceof BuildError ? error.toJSON() : error)),
  warnings,
  undefined,
  undefined,
  undefined,
  discovery ? { published: true, discovery } : { published },
)
const discoveryText = [
  published ? 'Checked output published to dist/.' : 'Launch failed. No new output remains in dist/.',
  ...(discovery ? [`Discovery: ${discovery.routes} routes, ${discovery.posts} public posts`] : []),
  ...errors.map((error) => 'error: ' + describe(error)),
  ...warnings.map((warning) => 'warning: ' + describe(warning)),
].join('\n')
send?.({ marker, sttcResult, discoveryText })
if (errors.length) process.exitCode = 1
