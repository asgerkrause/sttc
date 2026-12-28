import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { outputStamp } from '../build/incremental'

let dir: string
let file: string
let other: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sttc-stamp-'))
  mkdirSync(join(dir, 'docs'))
  file = join(dir, 'docs/index.html')
  other = join(dir, 'index.html')
  writeFileSync(file, 'docs')
  writeFileSync(other, 'home')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('refreshing replacements and their directories matches a fresh scan', () => {
  const stamp = outputStamp(dir)
  const before = stamp()
  writeFileSync(join(dir, 'new'), 'next')
  renameSync(join(dir, 'new'), file)
  writeFileSync(other, 'updated')
  const after = stamp(['/docs/index.html', 'index.html'])
  expect(after).not.toBe(before)
  expect(after).toBe(outputStamp(dir)())
})

test('detects a hidden addition, deletion and a swap of equal-size files', () => {
  const before = outputStamp(dir)()
  const temp = join(dir, '.temp')
  writeFileSync(temp, 'test')
  const added = outputStamp(dir)()
  expect(added).not.toBe(before)
  rmSync(temp)
  const removed = outputStamp(dir)()
  expect(removed).not.toBe(added)
  renameSync(file, temp)
  renameSync(other, file)
  renameSync(temp, other)
  expect(outputStamp(dir)()).not.toBe(removed)
})

test('detects same-size writes even with restored mtime', async () => {
  utimesSync(file, 100, 100)
  const before = outputStamp(dir)()
  await Bun.sleep(10)
  writeFileSync(file, 'edit')
  utimesSync(file, 100, 100)
  expect(statSync(file).mtimeMs).toBe(100000)
  expect(outputStamp(dir)()).not.toBe(before)
})

test('rejects linked files and directories', () => {
  rmSync(file)
  symlinkSync(other, file)
  expect(() => outputStamp(dir)).toThrow('Linked output')
  rmSync(join(dir, 'docs'), { recursive: true })
  symlinkSync(dir, join(dir, 'docs'), 'dir')
  expect(() => outputStamp(dir)).toThrow('Linked output')
})
