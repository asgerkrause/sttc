import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function job(name: string) {
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(join(import.meta.dir, '../../.github/workflows/release.yml'), 'utf8'),
  )
  if (!record(workflow) || !record(workflow.jobs)) throw new Error('Missing workflow jobs')
  const job = workflow.jobs[name]
  if (!record(job) || !Array.isArray(job.steps) || !job.steps.every(record)) throw new Error(`Invalid job: ${name}`)
  return { needs: job.needs, steps: job.steps }
}

const verify = job('verify')
const publish = job('publish')

test('both jobs require the same notes before npm publish and release the extracted file', () => {
  expect(publish.needs).toBe('verify')
  const preflight = verify.steps.find((step) => step.name === 'Extract release notes')
  if (!preflight) throw new Error('Missing release notes preflight')
  expect(preflight).not.toHaveProperty('if')
  expect(preflight).not.toHaveProperty('continue-on-error')
  const notes = publish.steps.findIndex((step) => step.name === 'Extract release notes')
  const npm = publish.steps.findIndex((step) => typeof step.run === 'string' && step.run.includes('npm publish'))
  expect(notes).toBeGreaterThanOrEqual(0)
  expect(notes).toBeLessThan(npm)
  expect(publish.steps[notes]).toEqual(preflight)
  expect(
    publish.steps
      .slice(npm + 1)
      .some((step) => typeof step.run === 'string' && step.run.includes('--notes-file "$RUNNER_TEMP/notes.md"')),
  ).toBe(true)
})

test('only the reviewed upstream action commits run with publish permissions', () => {
  expect(publish.steps.flatMap((step) => (step.uses ? [step.uses] : []))).toEqual([
    'actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
    'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
  ])
})

function extract(changelog: string) {
  const script = verify.steps.find((step) => step.name === 'Extract release notes')?.run
  if (typeof script !== 'string') throw new Error('Missing release notes preflight')
  const cwd = mkdtempSync(join(tmpdir(), 'sttc-notes-'))
  try {
    writeFileSync(join(cwd, 'CHANGELOG.md'), changelog)
    const result = Bun.spawnSync(['bash', '-e', '-c', script], {
      cwd,
      env: { PATH: '/usr/bin:/bin', GITHUB_REF_NAME: 'v1.2.3', RUNNER_TEMP: cwd },
    })
    return result.exitCode === 0 ? readFileSync(join(cwd, 'notes.md'), 'utf8') : null
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test('rejects absent, near-match, duplicate, empty and whitespace-only notes', () => {
  for (const section of [
    '',
    '## 1x2x3\nWrong',
    '## 1.2.30\nWrong',
    '## 1.2.3\nFirst\n## 1.2.3\nSecond',
    '## 1.2.3',
    '## 1.2.3\n \t\n  ',
  ]) {
    expect(extract(`${section}\n## 1.2.2\nOlder notes\n`)).toBeNull()
  }
})

test('keeps multiline Markdown and stops at the next version', () => {
  const notes = '\n### Changes\n\n- One\n- Two\n\n'
  expect(extract(`## Unreleased\nLater\n## 1.2.3\n${notes}## 1.2.2\nOlder\n`)).toBe(notes)
})
