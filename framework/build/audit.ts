import { lstatSync, readdirSync } from 'fs'
import { BuildError, diagnostic, jsonResult } from './errors'
import { auditPublication } from './discovery-audit'
import { build, buildForDiscovery } from './index'
import { budgets, checkBuildPaths, measure } from './performance-audit'
import { loadSiteConfig } from './site-config'

if (import.meta.main) {
  if (process.argv.includes('--discovery')) await discoveryAudit()
  else await performanceAudit()
}

// Discovery also rejects hard links. Check each directory before descending.
export function checkDiscoveryPaths() {
  function visit(path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(path + '/' + name)
    } else if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe discovery input')
  }
  for (const path of ['node_modules', 'node_modules/.cache']) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error('Unsafe cache directory')
  }
  for (const path of ['src', 'content', 'dist', '.snz', 'node_modules/.cache/sttc']) visit(path)
  for (const path of ['vercel.json', '.pages.yml']) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe project configuration')
  }
}

async function discoveryAudit() {
  delete process.env.SNZ_DEV
  const warnings: string[] = []
  const logger = {
    log() {},
    warn() {
      warnings.push('Build warning. Inspect sttc check locally for details.')
    },
  }
  let phase = 'preflight'
  try {
    checkDiscoveryPaths()
    phase = 'build'
    const { errors, discovery } = await buildForDiscovery({ logger }, (publication) => {
      phase = 'comparison'
      return {
        errors: auditPublication(publication),
        discovery: { routes: publication.routes.length, posts: publication.posts.length },
      }
    })
    const sttcResult = jsonResult('audit', errors, warnings, undefined, undefined, undefined, { discovery })
    const discoveryText = [
      'Discovery: ' + discovery.routes + ' routes, ' + discovery.posts + ' public posts, ' + errors.length + ' errors',
      ...errors.map((error) => [error.route, error.file, error.message, error.hint].join(' · ')),
      ...warnings,
    ].join('\n')
    process.send?.({ sttcResult, discoveryText })
    if (errors.length) process.exitCode = 1
  } catch {
    const message = 'Discovery ' + phase + ' failed.'
    const hint =
      phase === 'preflight'
        ? 'Inspect project paths for unsafe links before rebuilding.'
        : phase === 'build'
          ? 'Run sttc check locally and fix build errors before retrying.'
          : 'Inspect published files and rerun the discovery audit.'
    const sttcResult = jsonResult('audit', [{ name: 'Error', message, hint }], warnings)
    process.send?.({ sttcResult, discoveryText: [message + ' ' + hint, ...warnings].join('\n') })
    process.exitCode = 1
  }
}

async function performanceAudit() {
  const warnings: string[] = []
  const send = process.argv.includes('--json') && process.send
  try {
    const evaluate = budgets()
    checkBuildPaths()
    const result = await build({ logger: { log: () => {}, warn: (message) => warnings.push(message) } })
    const site = await loadSiteConfig('src/site.json')
    const { errors, performance } = evaluate(measure(result.routes, site.url))
    if (send) send(jsonResult('audit', errors.map(diagnostic), warnings, undefined, undefined, performance))
    else {
      console.log(performance.scope)
      console.log('Bun', performance.bunVersion)
      for (const route of performance.routes) {
        console.log(route.path, JSON.stringify(route.bytes))
        for (const file of route.files)
          console.log(
            '  ',
            file.path,
            file.raw,
            file.gzip === undefined ? '' : 'gzip ' + file.gzip,
            file.shared ? 'shared' : '',
            file.deferred ? 'deferred' : '',
            file.responsive ? 'responsive' : '',
          )
        for (const unknown of route.unknown) console.log('  unknown:', unknown)
      }
      if (performance.comparison) console.log('Changes:', JSON.stringify(performance.comparison))
      for (const error of errors) console.error(error.toPretty())
    }
    if (errors.length) process.exitCode = 1
  } catch (error) {
    if (send) send(jsonResult('audit', [diagnostic(error)], warnings))
    else console.error(error instanceof BuildError ? error.toPretty() : error)
    process.exitCode = 1
  }
  if (!send) for (const warning of warnings) console.warn(warning)
}
