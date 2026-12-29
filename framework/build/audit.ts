import { BuildError, diagnostic, jsonResult } from './errors'
import { build } from './index'
import { budgets, checkBuildPaths, measure } from './performance-audit'
import { loadSiteConfig } from './site-config'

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
