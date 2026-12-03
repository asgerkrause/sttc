export const IO_CONCURRENCY = 8
export const CPU_CONCURRENCY = 4

export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results: R[] = []
  let cursor = 0
  let firstFailure: { index: number; reason: unknown } | undefined
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      try {
        results[index] = await run(items[index]!, index)
      } catch (error) {
        if (!firstFailure || index < firstFailure.index) firstFailure = { index, reason: error }
      }
    }
  })
  await Promise.all(workers)
  if (firstFailure) throw firstFailure.reason
  return results
}
