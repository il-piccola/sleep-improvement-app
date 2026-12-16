export class SyncError extends Error {
  readonly kind: string
  constructor(kind: string) { super(kind); this.kind = kind }
}
