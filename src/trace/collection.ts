/** Limits apply before allocating transcript buffers. Omitted evidence is never a pass. */
export const SESSION_BYTES = 8 * 1024 * 1024;
export const COLLECTION_BYTES = 32 * 1024 * 1024;
export class CollectionError extends Error {
  readonly isCollectionError = true;
  constructor(
    readonly code: string,
    readonly stage: string,
    message: string,
  ) {
    super(`${code} [${stage}]: ${message}`);
  }
}
export function collectionFailure(e: unknown): e is CollectionError {
  return !!e && typeof e === 'object' && 'isCollectionError' in e;
}
/** Keep native failure identity without leaking file paths or raw error messages. */
export function collectionIOError(
  code: string,
  stage: string,
  cause: unknown,
): CollectionError {
  const native = cause as NodeJS.ErrnoException | undefined;
  const identity = native?.code ?? native?.name ?? typeof cause;
  return new CollectionError(
    code,
    stage,
    `Session evidence unavailable (native=${identity}); omitted.`,
  );
}

export function collectionBudget(
  limits: { bytes?: number; files?: number; ms?: number } = {},
) {
  const started = performance.now();
  let bytes = 0,
    files = 0;
  const maxBytes = limits.bytes ?? COLLECTION_BYTES;
  const maxFiles = limits.files ?? 1000;
  const maxMs = limits.ms ?? 15_000;
  return {
    check() {
      if (performance.now() - started >= maxMs)
        throw new CollectionError(
          'COLLECTION_TIME_LIMIT',
          'collection.discovery',
          'Discovery time budget exhausted; evidence is incomplete.',
        );
    },
    file() {
      this.check();
      if (++files > maxFiles)
        throw new CollectionError(
          'COLLECTION_FILE_LIMIT',
          'collection.discovery',
          'Discovery file budget exhausted; evidence is incomplete.',
        );
    },
    consume(count: number) {
      this.check();
      if (bytes + count > maxBytes)
        throw new CollectionError(
          'COLLECTION_BYTE_LIMIT',
          'collection.discovery',
          'Discovery byte budget exhausted; evidence is incomplete.',
        );
      bytes += count;
    },
    snapshot() {
      return {
        files,
        bytes,
        elapsedMs: performance.now() - started,
        maxFiles,
        maxBytes,
        maxMs,
      };
    },
  };
}
export type CollectionBudget = ReturnType<typeof collectionBudget>;
