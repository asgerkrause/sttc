import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }

// Discovery metadata reports package identity as its generator.
export const GENERATOR_NAME = '@byak/sttc'
export const GENERATOR_VERSION = pkg.version ?? '0.0.0'
