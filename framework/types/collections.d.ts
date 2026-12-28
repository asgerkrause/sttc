/** A synchronous build-time loader. Return validated or derived fields to merge into the record. */
export type CollectionLoader<T extends Record<string, unknown> = Record<string, unknown>> = (context: {
  data: Readonly<Record<string, unknown>>
  invalid(field: string, message: string): never
  reference(field: string, collection: string): Readonly<Record<string, unknown>>
  select(field: string, rows: unknown): unknown[]
}) => T
