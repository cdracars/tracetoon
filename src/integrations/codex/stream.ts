import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import {
  CollectionError,
  collectionFailure,
  collectionIOError,
  COLLECTION_BYTES,
} from '../../trace/collection.ts';

export const RECORD_BYTES = 1024 * 1024;
export const STREAM_GAP = Symbol('collection-window-gap');
type Issue = (error: CollectionError) => void;

/** Fixed-size reads against the size observed when the descriptor was opened.
 * Appends do not extend this invocation. Large files contribute both their
 * beginning and their recent evidence without a full historical scan.
 */
export function* plainRolloutLines(
  path: string,
  issue: Issue,
): Generator<string | typeof STREAM_GAP> {
  let fd: number | undefined;
  const started = performance.now();
  let stage = 'collection.read.open';
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    stage = 'collection.read.stat';
    const stat = fstatSync(fd);
    if (!stat.isFile())
      throw new CollectionError(
        'COLLECTION_FILE_TYPE',
        'collection.read.open',
        'Session is not a regular file.',
      );
    const half = COLLECTION_BYTES / 2;
    const windows =
      stat.size > COLLECTION_BYTES
        ? [
            [0, half],
            [stat.size - half, stat.size],
          ]
        : [[0, stat.size]];
    if (windows.length > 1)
      issue(
        new CollectionError(
          'COLLECTION_WINDOWED',
          'collection.read.window',
          `Read the first and last ${half} bytes of ${stat.size} bytes. The intervening evidence was not read.`,
        ),
      );
    const buffer = Buffer.alloc(64 * 1024);
    let warned = false;
    for (const [start, end] of windows) {
      if (start! > 0) yield STREAM_GAP;
      let offset = start!,
        carry = Buffer.alloc(0),
        skipping = start! > 0;
      while (offset < end!) {
        if (performance.now() - started >= 15_000)
          throw new CollectionError(
            'COLLECTION_READ_TIME_LIMIT',
            'collection.read.stream',
            'Session reading reached its time budget; retained evidence is incomplete.',
          );
        stage = 'collection.read.stream';
        const count = readSync(
          fd,
          buffer,
          0,
          Math.min(buffer.length, end! - offset),
          offset,
        );
        if (!count)
          throw new CollectionError(
            'COLLECTION_FILE_CHANGED',
            'collection.read.stream',
            'Session shortened while reading; retained evidence is incomplete.',
          );
        offset += count;
        let at = 0;
        while (at < count) {
          const newline = buffer.indexOf(10, at);
          const stop = newline >= 0 && newline < count ? newline : count;
          const part = buffer.subarray(at, stop);
          if (!skipping) {
            if (carry.length + part.length > RECORD_BYTES) {
              carry = Buffer.alloc(0);
              skipping = true;
              // The omitted record might contain a context change or a call.
              // Invalidate parser provenance even when the warning was emitted
              // for an earlier oversized record in the same session.
              yield STREAM_GAP;
              if (!warned) {
                issue(
                  new CollectionError(
                    'COLLECTION_RECORD_LIMIT',
                    'collection.read.line',
                    `A JSONL record exceeds ${RECORD_BYTES} bytes; that record was omitted, while later records remain eligible.`,
                  ),
                );
                warned = true;
              }
            } else carry = Buffer.concat([carry, part]);
          }
          if (stop < count) {
            if (!skipping) yield carry.toString('utf8').replace(/\r$/, '');
            carry = Buffer.alloc(0);
            skipping = false;
          }
          at = stop + 1;
        }
      }
      // A window's trailing fragment is not a complete record. At a genuine
      // snapshot EOF, a final JSONL record need not have a newline.
      if (carry.length && !skipping && end === stat.size) yield carry.toString('utf8');
    }
    stage = 'collection.read.snapshot';
    const after = fstatSync(fd);
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      issue(
        new CollectionError(
          'COLLECTION_FILE_CHANGED',
          'collection.read.snapshot',
          'Session changed during the bounded snapshot; subsequent changes were not collected.',
        ),
      );
  } catch (error) {
    throw collectionFailure(error)
      ? error
      : collectionIOError('COLLECTION_STREAM_READ_FAILED', stage, error);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (error) {
        issue(
          collectionIOError('COLLECTION_CLOSE_FAILED', 'collection.read.close', error),
        );
      }
    }
  }
}

/** Read only the metadata prefix, independently of the total plain-file size. */
export function plainRolloutHeader(path: string, issue: Issue): string {
  let fd: number | undefined;
  let stage = 'collection.discovery.metadata.open';
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    stage = 'collection.discovery.metadata.stat';
    const stat = fstatSync(fd);
    if (!stat.isFile())
      throw new CollectionError(
        'COLLECTION_FILE_TYPE',
        'collection.discovery.metadata',
        'Session is not a regular file.',
      );
    const bytes = Buffer.alloc(Math.min(131072, stat.size));
    let used = 0;
    while (used < bytes.length) {
      stage = 'collection.discovery.metadata.read';
      const n = readSync(fd, bytes, used, bytes.length - used, used);
      if (!n) break;
      used += n;
    }
    return bytes.subarray(0, used).toString('utf8');
  } catch (error) {
    throw collectionFailure(error)
      ? error
      : collectionIOError('COLLECTION_METADATA_FAILED', stage, error);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (error) {
        issue(
          collectionIOError(
            'COLLECTION_CLOSE_FAILED',
            'collection.discovery.metadata.close',
            error,
          ),
        );
      }
    }
  }
}
