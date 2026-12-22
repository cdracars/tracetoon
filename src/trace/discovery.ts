/** Incremental discovery metadata, not a copy of the transcript. mtime is only a hint:
 * Windows writers can append to an open file without advancing its last-write time. */
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readLocal, writeLocal } from '../util/localJson.ts';
import { mentionsAnyRoot } from './pathMatch.ts';
import type { DiscoverQuery } from './types.ts';
import {
  collectionBudget,
  CollectionError,
  collectionFailure,
  collectionIOError,
  SESSION_BYTES,
} from './collection.ts';

type Entry = {
  size: number;
  ctime: number;
  edge: string;
  anchor: string;
  fileId: string;
  recent: number;
  match: boolean;
  rootMatch: boolean;
  commits: string[];
  tail: string;
  windowed?: boolean;
  omitted?: { code: string; stage: string; message: string };
};
type Index = { v: 3; entries: Record<string, Entry> };
const memory = new Map<string, Index>();

export function discoveryIndex(query: DiscoverQuery, agent: string) {
  const budget = query.collection ?? collectionBudget();
  const hexNeedles = (query.needles ?? []).every((n) => /^[a-f0-9]{7}$/i.test(n));
  const hash = (text: string) =>
    createHash('sha256').update(text.toLowerCase()).digest('hex');
  const windowedIssue = () =>
    query.onOmission?.(
      new CollectionError(
        'COLLECTION_DISCOVERY_WINDOWED',
        'collection.discovery.window',
        'Discovery searched bounded beginning/end windows; the intervening evidence was not searched.',
      ),
    );
  const matches = (entry: Entry) => ({
    recent: entry.recent,
    match:
      entry.rootMatch ||
      (hexNeedles
        ? (query.needles ?? []).some((n) => entry.commits.includes(hash(n)))
        : entry.match),
  });
  const key = createHash('sha256')
    .update(
      JSON.stringify([3, agent, query.roots, hexNeedles ? [] : query.needles, query.all]),
    )
    .digest('hex');
  const path = query.cacheDir ? join(query.cacheDir, `${agent}-${key}.json`) : undefined;
  let cached: Index | undefined;
  try {
    if (path && statSync(path).size <= SESSION_BYTES) cached = readLocal<Index>(path);
  } catch {
    /* optional cache */
  }
  const index =
    cached?.v === 3 ? cached : (memory.get(key) ?? { v: 3 as const, entries: {} });
  let changed = false;
  return {
    inspect(
      file: string,
      decode?: (bytes: Buffer) => Buffer,
    ): { recent: number; match: boolean } | undefined {
      budget.file();
      let fd: number | undefined;
      let stage = 'collection.discovery.open';
      let physical:
        Pick<Entry, 'size' | 'ctime' | 'edge' | 'anchor' | 'fileId'> | undefined;
      try {
        fd = openSync(
          file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        stage = 'collection.discovery.stat';
        const stat = fstatSync(fd);
        if (!stat.isFile())
          throw new CollectionError(
            'COLLECTION_FILE_TYPE',
            'collection.discovery.read',
            'Session is not a regular file; omitted.',
          );
        if (decode && stat.size > SESSION_BYTES)
          throw new CollectionError(
            'COLLECTION_INPUT_LIMIT',
            'collection.discovery.read',
            'Session exceeds 8 MiB; omitted.',
          );
        const edge = Buffer.alloc(Math.min(512, stat.size));
        stage = 'collection.discovery.read.edge';
        readSync(fd, edge, 0, edge.length, 0);
        const signature = createHash('sha256').update(edge).digest('hex');
        const tailHash = (size: number) => {
          const bytes = Buffer.alloc(Math.min(512, size));
          stage = 'collection.discovery.read.anchor';
          readSync(fd!, bytes, 0, bytes.length, Math.max(0, size - bytes.length));
          return createHash('sha256').update(bytes).digest('hex');
        };
        const anchor = tailHash(stat.size);
        const fileId = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
        physical = {
          size: stat.size,
          ctime: stat.ctimeMs,
          edge: signature,
          anchor,
          fileId,
        };
        const previous = index.entries[file];
        // A larger file with the same prefix is an append, including unchanged mtime.
        const append =
          !decode &&
          stat.size <= SESSION_BYTES &&
          previous &&
          !previous.windowed &&
          !previous.omitted &&
          stat.size > previous.size &&
          previous.edge === signature &&
          previous.fileId === fileId &&
          previous.anchor === tailHash(previous.size);
        if (
          previous &&
          stat.size === previous.size &&
          stat.ctimeMs === previous.ctime &&
          previous.edge === signature &&
          previous.anchor === anchor &&
          previous.fileId === fileId
        ) {
          if (previous.omitted) {
            query.onOmission?.(
              new CollectionError(
                previous.omitted.code,
                previous.omitted.stage,
                previous.omitted.message,
              ),
            );
            return undefined;
          }
          if (previous.windowed) windowedIssue();
          return matches(previous);
        }
        // Re-read a small overlap: the previous process may have stopped mid-token.
        let offset = append ? Math.max(0, previous.size - 8192) : 0;
        let tail = append ? previous.tail : '';
        let recent = append ? previous.recent : 0;
        let match = append ? previous.match : !!query.all;
        let rootMatch = append ? previous.rootMatch : !!query.all;
        const commits = new Set<string>(append ? previous.commits : []);
        const decoder = new StringDecoder('utf8');
        const buffer = Buffer.alloc(64 * 1024);
        const inspectText = (part: string) => {
          const text = tail + part;
          rootMatch ||= mentionsAnyRoot(text, query.roots);
          if (hexNeedles)
            for (const token of text.matchAll(/[a-f0-9]{7,40}/gi)) {
              if (commits.size >= 4096)
                throw new CollectionError(
                  'COLLECTION_TOKEN_LIMIT',
                  'collection.discovery.index',
                  'Session commit index limit exceeded; omitted.',
                );
              const id = hash(token[0].slice(0, 7));
              if (!commits.has(id)) budget.consume(128);
              commits.add(id);
            }
          if (!match)
            match =
              mentionsAnyRoot(text, query.roots) ||
              (query.needles ?? []).some((n) =>
                text.toLowerCase().includes(n.toLowerCase()),
              );
          for (const hit of text.matchAll(
            /"(?:timestamp|ts|created_at|updated_at|createTime)"\s*:\s*"([^"\n]+)"/g,
          )) {
            const time = Date.parse(hit[1]!);
            if (Number.isFinite(time)) recent = Math.max(recent, time);
          }
          // Only discovery tokens crossing a chunk boundary are needed next time.
          tail = text.slice(-8192);
        };
        // Cache the physical frame identity but search decoded text. Zstd offsets
        // cannot be resumed as byte offsets in the underlying JSONL stream.
        if (decode) {
          budget.consume(stat.size);
          const packed = Buffer.alloc(stat.size);
          let read = 0;
          while (read < packed.length) {
            stage = 'collection.discovery.read.packed';
            const n = readSync(fd, packed, read, packed.length - read, read);
            if (!n) break;
            read += n;
          }
          const decoded = decode(packed.subarray(0, read));
          if (decoded.length > SESSION_BYTES)
            throw new CollectionError(
              'COLLECTION_DECODE_LIMIT',
              'collection.decode',
              'Decoded session exceeds 8 MiB; omitted.',
            );
          budget.consume(decoded.length);
          for (let i = 0; i < decoded.length; i += buffer.length)
            inspectText(decoder.write(decoded.subarray(i, i + buffer.length)));
          offset = stat.size;
        }
        const windowed = !decode && stat.size > SESSION_BYTES;
        const windows = windowed
          ? [
              [0, SESSION_BYTES / 2],
              [stat.size - SESSION_BYTES / 2, stat.size],
            ]
          : [[offset, stat.size]];
        for (const [start, end] of windows) {
          if (windowed && start! > 0) {
            // Do not join a root, hash or timestamp across an unread gap.
            inspectText(decoder.end());
            tail = '';
          }
          offset = start!;
          while (offset < end!) {
            budget.consume(Math.min(buffer.length, end! - offset));
            stage = 'collection.discovery.read.content';
            const size = readSync(
              fd,
              buffer,
              0,
              Math.min(buffer.length, end! - offset),
              offset,
            );
            if (!size)
              throw new CollectionError(
                'COLLECTION_FILE_CHANGED',
                'collection.discovery.read',
                'Session shortened during discovery; omitted.',
              );
            offset += size;
            inspectText(decoder.write(buffer.subarray(0, size)));
          }
        }
        inspectText(decoder.end());
        stage = 'collection.discovery.stat.after';
        const after = fstatSync(fd);
        if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs)
          throw new CollectionError(
            'COLLECTION_FILE_CHANGED',
            'collection.discovery.read',
            'Session changed during discovery; omitted.',
          );
        const entry = {
          size: stat.size,
          windowed,
          ctime: stat.ctimeMs,
          edge: signature,
          anchor,
          fileId,
          recent,
          match,
          rootMatch,
          commits: [...commits],
          tail,
        };
        index.entries[file] = entry;
        changed = true;
        if (windowed) windowedIssue();
        return matches(entry);
      } catch (e) {
        if (collectionFailure(e)) {
          if (
            [
              'COLLECTION_TIME_LIMIT',
              'COLLECTION_FILE_LIMIT',
              'COLLECTION_BYTE_LIMIT',
            ].includes(e.code)
          )
            throw e;
          if (physical) {
            index.entries[file] = {
              ...physical,
              recent: 0,
              match: false,
              rootMatch: false,
              commits: [],
              tail: '',
              omitted: {
                code: e.code,
                stage: e.stage,
                message: e.message.replace(/^COLLECTION_[A-Z_]+ \[[^\]]+\]: /, ''),
              },
            };
            changed = true;
          }
          query.onOmission?.(e);
        } else
          query.onOmission?.(
            collectionIOError('COLLECTION_DISCOVERY_READ_FAILED', stage, e),
          );
        return undefined;
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch (error) {
            const failure = collectionIOError(
              'COLLECTION_CLOSE_FAILED',
              'collection.discovery.close',
              error,
            );
            if (query.onOmission) query.onOmission(failure);
            else console.error(failure.message);
          }
        }
      }
    },
    save() {
      if (!changed) return;
      // A bounded scan may stop early. Retain unseen identities so the next scan
      // does not invalidate unrelated cached entries, but bound cache growth.
      const keys = Object.keys(index.entries);
      for (const file of keys.slice(0, Math.max(0, keys.length - 1000)))
        delete index.entries[file];
      // Tail is raw transcript data: keep it only in memory, never on disk.
      memory.set(key, index);
      if (path) {
        try {
          const saved = {
            v: 3,
            entries: Object.fromEntries(
              Object.entries(index.entries).map(([p, e]) => [p, { ...e, tail: '' }]),
            ),
          };
          if (JSON.stringify(saved).length <= SESSION_BYTES) writeLocal(path, saved);
        } catch {
          /* cache is optional */
        }
      }
      if (memory.size > 8) memory.delete(memory.keys().next().value!);
    },
  };
}
