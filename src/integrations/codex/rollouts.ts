import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  opendirSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import * as zlib from 'node:zlib';
import {
  CollectionError,
  SESSION_BYTES,
  collectionFailure,
  collectionIOError,
  type CollectionBudget,
} from '../../trace/collection.ts';

export function logicalRollout(path: string): string {
  return path.endsWith('.jsonl.zst') ? path.slice(0, -4) : path;
}

/** Codex briefly keeps both representations while publishing or resuming a thread. */
export function* rolloutPaths(
  root: string,
  depth = 3,
  budget?: CollectionBudget,
): Generator<string> {
  const seen = new Set<string>();
  function* walk(dir: string, left: number): Generator<string> {
    budget?.check();
    let entries;
    try {
      entries = opendirSync(dir);
    } catch (e) {
      if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return;
      throw collectionIOError(
        'COLLECTION_DIRECTORY_READ_FAILED',
        'collection.discovery.enumerate',
        e,
      );
    }
    try {
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
        budget?.file();
        const path = join(dir, entry.name);
        if (entry.isDirectory() && left > 0) yield* walk(path, left - 1);
        if (!entry.isFile() || !/^rollout-.*\.jsonl(?:\.zst)?$/.test(entry.name))
          continue;
        const key = logicalRollout(path);
        if (!seen.has(key)) {
          seen.add(key);
          yield physicalRollout(path);
        }
      }
    } catch (e) {
      if (collectionFailure(e)) throw e;
      if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? ''))
        throw collectionIOError(
          'COLLECTION_DIRECTORY_READ_FAILED',
          'collection.discovery.enumerate',
          e,
        );
    } finally {
      try {
        entries.closeSync();
      } catch {
        /* Bun can defer ENOENT until readSync. */
      }
    }
  }
  yield* walk(root, depth);
}

/** Array form for callers that explicitly need a complete bounded listing. */
export function rolloutFiles(
  root: string,
  depth = 3,
  budget?: CollectionBudget,
): string[] {
  return [...rolloutPaths(root, depth, budget)];
}

export function decodeRollout(bytes: Buffer): Buffer {
  if (typeof zlib.zstdDecompressSync !== 'function')
    throw new CollectionError(
      'COLLECTION_ZSTD_UNAVAILABLE',
      'collection.decode',
      'This runtime needs Zstandard support to read compressed Codex sessions.',
    );
  // Bound allocation even if a damaged frame advertises a much larger output.
  if (bytes.length > SESSION_BYTES)
    throw new CollectionError(
      'COLLECTION_INPUT_LIMIT',
      'collection.read',
      'Compressed session exceeds 8 MiB; omitted.',
    );
  try {
    return zlib.zstdDecompressSync(bytes, { maxOutputLength: SESSION_BYTES });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE')
      throw new CollectionError(
        'COLLECTION_DECODE_LIMIT',
        'collection.decode',
        'Decoded session exceeds 8 MiB; omitted.',
      );
    throw new CollectionError(
      'COLLECTION_DECODE_FAILED',
      'collection.decode',
      `Invalid compressed session (${code ?? 'ZSTD_ERROR'}); omitted.`,
    );
  }
}

function readRegular(path: string): Buffer | undefined {
  let fd;
  try {
    if (!lstatSync(path).isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    if (stat.size > SESSION_BYTES)
      throw new CollectionError(
        'COLLECTION_INPUT_LIMIT',
        'collection.read',
        'Session exceeds 8 MiB; omitted.',
      );
    const bytes = Buffer.alloc(Math.min(stat.size + 1, SESSION_BYTES + 1));
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, used);
      if (!n) break;
      used += n;
    }
    if (used > SESSION_BYTES || used > stat.size)
      throw new CollectionError(
        'COLLECTION_FILE_CHANGED',
        'collection.read',
        'Session grew while reading; omitted.',
      );
    return bytes.subarray(0, used);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (collectionFailure(err)) throw err;
    if (code !== 'ENOENT' && code !== 'ELOOP')
      throw collectionIOError('COLLECTION_FILE_UNAVAILABLE', 'collection.read', err);
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Resolve a registered path after Codex compresses or resumes it. */
export function physicalRollout(path: string): string {
  const plain = logicalRollout(path);
  for (const candidate of [plain, plain + '.zst']) {
    try {
      if (lstatSync(candidate).isFile()) return candidate;
    } catch {
      /* try other representation */
    }
  }
  return path;
}

/** Re-resolve the pair if the file changed format between discovery and use. */
export function readRollout(path: string): string {
  const plain = logicalRollout(path);
  const current = readRegular(plain);
  if (current) return current.toString('utf8');
  const packed = readRegular(plain + '.zst');
  if (packed) return decodeRollout(packed).toString('utf8');
  const resumed = readRegular(plain);
  if (resumed) return resumed.toString('utf8');
  throw new CollectionError(
    'COLLECTION_FILE_UNAVAILABLE',
    'collection.read',
    'Codex session file is unavailable.',
  );
}

export function rolloutIdentity(path: string, text: string) {
  const stem = basename(logicalRollout(path), '.jsonl');
  const fallback =
    /-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(stem)?.[1] ?? stem;
  for (const line of text.slice(0, 131072).split(/\r?\n/)) {
    try {
      const item = JSON.parse(line);
      if (item?.type !== 'session_meta') continue;
      const meta = item.payload;
      return {
        sessionId: typeof meta?.id === 'string' ? meta.id : fallback,
        cwd: typeof meta?.cwd === 'string' ? meta.cwd : undefined,
      };
    } catch {
      // Skip malformed lines, as the session reader does.
    }
  }
  return { sessionId: fallback, cwd: undefined };
}
