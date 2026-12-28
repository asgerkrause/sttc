import assert from 'node:assert/strict'
import { dirname, delimiter, join } from 'node:path'

export interface Diagnostic {
  mode: 'build' | 'dev' | 'preview'
  exitCode: number
  stdout: string
  stderr: string
}

export function childPath(path = process.env.PATH ?? '') {
  const result = dirname(process.execPath) + delimiter + path
  assert.equal(Bun.which('bun', { PATH: result }), process.execPath, 'child Bun differs from benchmark Bun')
  return result
}

function launch(root: string, repo: string, mode: Diagnostic['mode']) {
  const file = mode === 'build' ? 'cli/sttc.ts' : mode + '.ts'
  return Bun.spawn([process.execPath, join(repo, 'framework', file), ...(mode === 'build' ? ['build'] : [])], {
    cwd: root,
    env: { ...Bun.env, PATH: childPath(), HOST: '127.0.0.1', PORT: '0' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

export async function build(root: string, repo: string, diagnostics: Diagnostic[]) {
  const start = performance.now()
  const child = launch(root, repo, 'build')
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const wall = performance.now() - start
  diagnostics.push({ mode: 'build', exitCode, stdout, stderr })
  assert.equal(exitCode, 0, stderr)
  const internal = Number(stdout.match(/built \d+ routes in (\d+)ms/)?.[1])
  assert.ok(Number.isFinite(internal), stdout)
  return { wall, internal }
}

export async function startServer(root: string, repo: string, mode: 'preview' | 'dev', diagnostics: Diagnostic[]) {
  const child = launch(root, repo, mode)
  const stderr = new Response(child.stderr).text()
  const ready = Promise.withResolvers<string>()
  const output = async () => {
    let stdout = ''
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      stdout += chunk
      const url = stdout.match(/^(?:preview )?(http:\/\/127\.0\.0\.1:\d+)$/m)?.[1]
      if (url) ready.resolve(url)
    }
    ready.reject(new Error(mode + ' exited before readiness'))
    return stdout
  }
  const stdout = output()
  async function stop(checkExit = true) {
    const exited = child.exitCode !== null
    child.kill()
    const result = { mode, exitCode: await child.exited, stdout: await stdout, stderr: await stderr }
    diagnostics.push(result)
    if (checkExit) assert.ok(!exited, mode + ' exited unexpectedly')
  }
  const timeout = setTimeout(() => ready.reject(new Error(mode + ' readiness timeout')), 15000)
  try {
    const url = await ready.promise
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
    assert.ok(response.ok, mode + ' readiness HTTP ' + response.status)
    return { url, stop }
  } catch (error) {
    await stop(false)
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
