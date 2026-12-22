import { expect, test } from 'bun:test';
import { zstdCompressSync } from 'node:zlib';
import { decodeRollout } from '../src/integrations/codex/rollouts.ts';

test('a small archive cannot expand beyond the collector per-session budget', () => {
  const archive = zstdCompressSync(Buffer.alloc(9 * 1024 * 1024, 32));
  expect(() => decodeRollout(archive)).toThrow('COLLECTION_DECODE_LIMIT');
});

import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'bun:test';
import {
  readRollout,
  rolloutFiles,
  rolloutPaths,
} from '../src/integrations/codex/rollouts.ts';
import {
  collectionBudget,
  collectionIOError,
  CollectionError,
} from '../src/trace/collection.ts';
import { discoveryIndex } from '../src/trace/discovery.ts';
import { superviseCollection } from '../src/trace/supervise.ts';

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tracetoon-bounds-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('plain oversized and symlinked sessions cannot bypass bounded reads', () => {
  const dir = fixture();
  const path = join(dir, 'rollout-big.jsonl');
  writeFileSync(path, Buffer.alloc(9 * 1024 * 1024, 32));
  expect(() => readRollout(path)).toThrow('COLLECTION_INPUT_LIMIT');
  if (process.platform === 'win32') return; // Windows fixture symlinks require a host privilege.
  symlinkSync(path, join(dir, 'rollout-link.jsonl'));
  expect(() => readRollout(join(dir, 'rollout-link.jsonl'))).toThrow(
    'COLLECTION_FILE_UNAVAILABLE',
  );
});

test('valid small archives work and corrupt frames have their own error identity', () => {
  expect(
    decodeRollout(zstdCompressSync(Buffer.from('small transcript'))).toString(),
  ).toBe('small transcript');
  try {
    decodeRollout(Buffer.from('invalid'));
    throw new Error('did not reject');
  } catch (e) {
    expect(e).toBeInstanceOf(CollectionError);
    expect((e as CollectionError).code).toBe('COLLECTION_DECODE_FAILED');
    expect((e as CollectionError).stage).toBe('collection.decode');
  }
});

test('changing commit needles reuses a cached archive and still finds the new commit', () => {
  const dir = fixture(),
    file = join(dir, 'rollout-cache.jsonl.zst');
  const text = 'private transcript marker deadbee123456789 and abcdef0123456789';
  writeFileSync(file, zstdCompressSync(Buffer.from(text)));
  let decodes = 0;
  const decode = (bytes: Buffer) => {
    decodes++;
    return decodeRollout(bytes);
  };
  const q = {
    roots: ['/repo-never-mentioned'],
    sinceMs: 0,
    cacheDir: join(dir, 'cache'),
  };
  const first = discoveryIndex({ ...q, needles: ['1111111'] }, 'codex');
  expect(first.inspect(file, decode)?.match).toBe(false);
  first.save();
  const second = discoveryIndex({ ...q, needles: ['deadbee'] }, 'codex');
  expect(second.inspect(file, decode)?.match).toBe(true);
  second.save();
  const third = discoveryIndex({ ...q, needles: ['abcdef0'] }, 'codex');
  expect(third.inspect(file, decode)?.match).toBe(true);
  expect(decodes).toBe(1);
  const cache = readFileSync(join(q.cacheDir, readdirSync(q.cacheDir)[0]!), 'utf8');
  expect(cache).not.toContain('private transcript marker');
  expect(cache).not.toContain('deadbee');
});

test('archive discovery obeys admitted small file and byte caps', () => {
  const dir = fixture();
  for (let i = 0; i < 20; i++)
    writeFileSync(join(dir, `rollout-${i}.jsonl`), 'unrelated archive');
  expect(() => rolloutFiles(dir, 3, collectionBudget({ files: 3 }))).toThrow(
    'COLLECTION_FILE_LIMIT',
  );
  const index = discoveryIndex(
    { roots: ['/repo'], sinceMs: 0, collection: collectionBudget({ bytes: 4 }) },
    'codex',
  );
  expect(() => index.inspect(join(dir, 'rollout-0.jsonl'))).toThrow(
    'COLLECTION_BYTE_LIMIT',
  );
});

test('large plain discovery streams within the shared byte budget', () => {
  const dir = fixture(),
    file = join(dir, 'rollout-oversized.jsonl');
  writeFileSync(file, Buffer.alloc(9 * 1024 * 1024));
  const omissions: Error[] = [];
  const index = discoveryIndex(
    { roots: ['/repo'], sinceMs: 0, onOmission: (e) => omissions.push(e) },
    'codex',
  );
  expect(index.inspect(file)).toEqual({ recent: 0, match: false });
  expect(omissions[0]?.message).toContain(
    'COLLECTION_DISCOVERY_WINDOWED [collection.discovery.window]',
  );
});

test('supervisor stops a hung collector and preserves timeout identity and native signal', async () => {
  const result = await superviseCollection(
    [process.execPath, '-e', 'setInterval(()=>{},1000)'],
    { timeoutMs: 150 },
  );
  expect(result.errorCode).toBe('COLLECTION_SUPERVISOR_TIMEOUT');
  expect(result.stage).toBe('collection.supervise');
  expect(result.complete).toBe(false);
  if (process.platform !== 'win32') expect(result.signal).toBe('SIGTERM');
  expect(result.exitCode).toBe(1);
}, 3000);

test('cancellation and normal child failures stay distinct', async () => {
  const abort = new AbortController();
  const pending = superviseCollection(
    [process.execPath, '-e', 'setInterval(()=>{},1000)'],
    { signal: abort.signal },
  );
  setTimeout(() => abort.abort(), 100);
  expect((await pending).errorCode).toBe('COLLECTION_CANCELLED');
  const failed = await superviseCollection([
    process.execPath,
    '-e',
    'console.log(JSON.stringify({errorCode:"ORIGINAL_FAILURE",stage:"git.truth"}));process.exit(7)',
  ]);
  expect(failed.errorCode).toBeUndefined();
  expect(failed.nativeExit).toBe(7);
  expect(failed.stdout).toContain('ORIGINAL_FAILURE');
});

test('output overflow is a separate bounded failure', async () => {
  const result = await superviseCollection(
    [process.execPath, '-e', 'console.log("x".repeat(10000))'],
    { outputBytes: 100 },
  );
  expect(result.errorCode).toBe('COLLECTION_OUTPUT_LIMIT');
  expect(result.stdout).toBe('');
});

test('a timeout cleans up a collector descendant that ignores termination', async () => {
  const dir = fixture(),
    pidFile = join(dir, 'child.pid');
  const script = `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const c=spawn(process.execPath,['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000)`;
  const result = await superviseCollection([process.execPath, '-e', script], {
    timeoutMs: 250,
  });
  expect(result.errorCode).toBe('COLLECTION_SUPERVISOR_TIMEOUT');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  // A reaped parent can leave a zombie briefly. It must have no runnable state.
  if (process.platform === 'linux') {
    let state = '';
    try {
      state = readFileSync(`/proc/${pid}/status`, 'utf8');
    } catch {
      /* reaped */
    }
    expect(!state || /^State:\s+Z/m.test(state)).toBe(true);
  } else expect(() => process.kill(pid, 0)).toThrow();
}, 3000);

test('a bounded deterministic malformed-frame sample never becomes transcript evidence', () => {
  let seed = 13579;
  for (let i = 0; i < 32; i++) {
    const bytes = Buffer.alloc(i + 1);
    for (let j = 0; j < bytes.length; j++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      bytes[j] = seed & 255;
    }
    expect(() => decodeRollout(bytes)).toThrow('COLLECTION_DECODE_FAILED');
  }
});

test('unchanged oversized compressed archives retain omission provenance without repeated decoding', () => {
  const dir = fixture(),
    file = join(dir, 'rollout-bomb.jsonl.zst');
  writeFileSync(file, zstdCompressSync(Buffer.alloc(9 * 1024 * 1024, 32)));
  let decodes = 0;
  const omissions: Error[] = [];
  const q = {
    roots: ['/repo'],
    sinceMs: 0,
    cacheDir: join(dir, 'cache'),
    onOmission: (e: Error) => omissions.push(e),
  };
  const decode = (bytes: Buffer) => {
    decodes++;
    return decodeRollout(bytes);
  };
  const first = discoveryIndex({ ...q, needles: ['1111111'] }, 'codex');
  expect(first.inspect(file, decode)).toBeUndefined();
  first.save();
  const second = discoveryIndex({ ...q, needles: ['2222222'] }, 'codex');
  expect(second.inspect(file, decode)).toBeUndefined();
  expect(decodes).toBe(1);
  expect(omissions.map((e) => e.message)).toEqual([
    omissions[0]!.message,
    omissions[0]!.message,
  ]);
  expect(omissions[0]!.message).toContain('COLLECTION_DECODE_LIMIT');
});

test('spawn failure and Linux memory supervision have distinct identities', async () => {
  const missing = await superviseCollection([join(fixture(), 'not-an-executable')]);
  expect(missing.errorCode).toBe('COLLECTION_SPAWN_FAILED');
  if (process.platform !== 'linux') return;
  const memory = await superviseCollection(
    [process.execPath, '-e', 'setInterval(()=>{},1000)'],
    { memoryBytes: 1 },
  );
  expect(memory.errorCode).toBe('COLLECTION_MEMORY_LIMIT');
  expect(memory.complete).toBe(false);
});

test('an external child signal stays identifiable without inventing an OOM diagnosis', async () => {
  if (process.platform === 'win32') return;
  const result = await superviseCollection([
    process.execPath,
    '-e',
    'process.kill(process.pid,"SIGKILL")',
  ]);
  expect(result.errorCode).toBe('COLLECTION_WORKER_SIGNAL');
  expect(result.stage).toBe('collection.supervise');
  expect(result.signal).toBe('SIGKILL');
  expect(result.nativeExit).toBeNull();
  expect(result.complete).toBe(false);
});

test('directory enumeration yields a prefix before its entry budget is exhausted', () => {
  const dir = fixture();
  for (let i = 0; i < 20; i++) writeFileSync(join(dir, `rollout-${i}.jsonl`), 'small');
  const candidates = rolloutPaths(dir, 3, collectionBudget({ files: 3 }));
  const seen: string[] = [];
  expect(() => {
    for (const file of candidates) seen.push(file);
  }).toThrow('COLLECTION_FILE_LIMIT');
  expect(seen).toHaveLength(3);
});

test('directory and session permission failures retain native codes and stages', () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const dir = fixture(),
    blocked = join(dir, 'blocked'),
    file = join(dir, 'rollout-denied.jsonl');
  mkdirSync(blocked);
  writeFileSync(file, 'small');
  chmodSync(blocked, 0);
  chmodSync(file, 0);
  try {
    expect(() => rolloutFiles(blocked)).toThrow(
      'COLLECTION_DIRECTORY_READ_FAILED [collection.discovery.enumerate]',
    );
    expect(() => rolloutFiles(blocked)).toThrow('native=EACCES');
    expect(() => readRollout(file)).toThrow(
      'COLLECTION_FILE_UNAVAILABLE [collection.read]',
    );
    expect(() => readRollout(file)).toThrow('native=EACCES');
  } finally {
    chmodSync(blocked, 0o700);
    chmodSync(file, 0o600);
  }
});

test('metadata failure wrapping distinguishes native failure causes without leaking paths', () => {
  const denied = collectionIOError(
    'COLLECTION_METADATA_FAILED',
    'collection.discovery.metadata',
    Object.assign(new Error('/private/path'), { code: 'EACCES' }),
  );
  const gone = collectionIOError(
    'COLLECTION_METADATA_FAILED',
    'collection.discovery.metadata',
    Object.assign(new Error('/private/path'), { code: 'ENOENT' }),
  );
  expect(denied.message).toContain('native=EACCES');
  expect(gone.message).toContain('native=ENOENT');
  expect(denied.message).not.toContain('/private/path');
});

import { adapterStatus } from '../src/commands/doctor.ts';
import { codexAdapter } from '../src/integrations/codex/trace.ts';

test('doctor retains other adapter diagnostics when one bounded store count fails', () => {
  const reports = [
    {
      ...codexAdapter,
      home: () => '/fixture',
      count: () => {
        throw new CollectionError(
          'COLLECTION_DIRECTORY_READ_FAILED',
          'collection.discovery.enumerate',
          'native=EACCES',
        );
      },
    },
    { ...codexAdapter, home: () => '/fixture', count: () => 3 },
  ].map(adapterStatus);
  expect(reports[0]!.sessions).toBeUndefined();
  expect(reports[0]!.unreadable).toContain(
    'COLLECTION_DIRECTORY_READ_FAILED [collection.discovery.enumerate]',
  );
  expect(reports[0]!.unreadable).toContain('native=EACCES');
  expect(reports[1]!.sessions).toBe(3);
  expect(reports[1]!.unreadable).toBeUndefined();
});
