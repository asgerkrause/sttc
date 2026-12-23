// Marks stand in for a slot, or say where a component tag was written, while a page composes. compose()
// removes every one from the output and BuildError from its text. The random key keeps author text from matching.

import { randomUUID } from 'crypto'

const MARK = `sttc-${randomUUID()}-`
// The `~` ends a component name cut off right before a mark, as in `<Ca<Badge />`.
const LINE = `~${MARK}line`
export const SLOT_MARK_RE = new RegExp(`${MARK}slot(\\d+)_`, 'g')
const LINE_MARK_RE = new RegExp(`${LINE}(\\d+)(?:by(\\d+))?_`, 'g')
const LINE_MARK_END_RE = new RegExp(`${LINE_MARK_RE.source}$`)
const LINE_MARK_MAX = LINE.length + 40

export function slotMark(index: number) {
  return `${MARK}slot${index}_`
}

export function lineMark(line: number) {
  return `${LINE}${line}_`
}

/** Adds to each line mark which source it counts in. */
export function signLines(marked: string, source: number) {
  return marked.replace(LINE_MARK_RE, `${LINE}$1by${source}_`)
}

export function dropLines(marked: string) {
  return marked.replace(LINE_MARK_RE, '')
}

/** The signed mark right before `index`. */
export function readLine(marked: string, index: number) {
  const m = marked.slice(Math.max(0, index - LINE_MARK_MAX), index).match(LINE_MARK_END_RE)
  return m?.[2] === undefined ? undefined : { line: Number(m[1]), source: Number(m[2]) }
}
