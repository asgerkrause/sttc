import { existsSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const repo = resolve(import.meta.dir, '../../..')

export async function snapshot(root: string, dest: string) {
  for (const name of ['src', 'content'])
    if (existsSync(join(root, name))) await cp(join(root, name), join(dest, name), { recursive: true })
}

export async function rebuild(root: string, allowBrokenLinks = false) {
  const command = [
    process.execPath,
    join(repo, 'framework/build/index.ts'),
    ...(allowBrokenLinks ? ['--allow-broken-links'] : []),
  ]
  const proc = Bun.spawn(command, {
    cwd: root,
    env: { ...Bun.env, SNZ_DEV: undefined },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  await Bun.write(join(root, 'stdout.txt'), stdout)
  await Bun.write(join(root, 'stderr.txt'), stderr)
  const evidence = JSON.stringify({ command, exitCode, stdout: 'stdout.txt', stderr: 'stderr.txt' })
  await Bun.write(join(root, 'build.json'), evidence)
  return { exitCode, evidence, stderr, stdout }
}
