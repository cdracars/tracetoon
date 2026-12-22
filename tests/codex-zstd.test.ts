import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  unlinkSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { codexAdapter } from '../src/integrations/codex/trace.ts';
import { collectionBudget } from '../src/trace/collection.ts';
import { readRollout } from '../src/integrations/codex/rollouts.ts';
import { verifiedSessionModel } from '../src/commands/reviewRun.ts';

const oldHome = process.env.CODEX_HOME;
let home: string, dir: string, file: string, packed: string;
const marker = 'private unicode test \u{1f52d} never cache';
const id = 'check-721';
const text =
  [
    { type: 'session_meta', payload: { id, cwd: '/workspace', model: 'fixture-model' } },
    {
      type: 'event_msg',
      timestamp: '2026-01-02T00:00:00.000Z',
      payload: { type: 'user_message', message: marker },
    },
    { type: 'turn_context', payload: { model: 'updated-fixture' } },
  ]
    .map((o) => JSON.stringify(o))
    .join('\n') + '\n';
const pack = (input: string) => zstdCompressSync(Buffer.from(input));
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tt-codex-zstd-'));
  process.env.CODEX_HOME = home;
  dir = join(home, 'sessions', '2026', '01', '02');
  mkdirSync(dir, { recursive: true });
  file = join(dir, 'rollout-different-id.jsonl');
  packed = file + '.zst';
  writeFileSync(packed, pack(text));
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});
const discover = () =>
  codexAdapter.discover({
    roots: ['/workspace'],
    sinceMs: 0,
    cacheDir: join(home, 'index'),
  });
test('compressed sessions match roots, metadata, model, content and cache privacy', () => {
  const ref = discover()[0]!;
  expect(ref.sessionId).toBe(id);
  expect(ref.cwd).toBe('/workspace');
  expect(ref.path).toBe(packed);
  expect(verifiedSessionModel(id).model).toBe('updated-fixture');
  const saved = codexAdapter.read(ref);
  expect(JSON.stringify(saved.records)).toContain(marker);
  expect(discover()).toEqual([ref]);
  for (const name of readdirSync(join(home, 'index')))
    expect(readFileSync(join(home, 'index', name), 'utf8')).not.toContain(marker);
  expect(readdirSync(dir)).toEqual(['rollout-different-id.jsonl.zst']);
});
test('a materialized file takes priority and appears exactly once', () => {
  writeFileSync(file, text.replaceAll(marker, 'updated text'));
  expect(codexAdapter.count()).toBe(1);
  expect(discover().map((r) => r.path)).toEqual([file]);
  expect(readRollout(packed)).toContain('updated text');
  unlinkSync(file);
  expect(readRollout(file)).toBe(text);
});
test('a file can change format between discovery and reading', () => {
  const ref = discover()[0]!;
  writeFileSync(file, text);
  unlinkSync(packed);
  expect(JSON.stringify(codexAdapter.read(ref).records)).toContain(marker);
});
test('archived, flat files and stale registered paths remain visible', () => {
  const archive = join(home, 'archived_sessions');
  mkdirSync(archive);
  writeFileSync(
    join(archive, 'rollout-old.jsonl.zst'),
    pack(text.replace(id, 'archive')),
  );
  expect(codexAdapter.count()).toBe(2);
  const registered = codexAdapter.discover({
    currentSessionPath: file,
    roots: ['/elsewhere'],
    sinceMs: Date.now() + 1e6,
  });
  expect(registered.map((r) => r.sessionId)).toEqual([id]);
  expect(discover().map((r) => r.sessionId)).toContain('archive');
});
test('stale mtime still checks the timestamp and a match spanning decoder chunks', () => {
  const content = ' '.repeat(65536 - text.indexOf('session_meta') - 3) + text;
  writeFileSync(packed, pack(content));
  utimesSync(packed, 1, 1);
  expect(
    codexAdapter.discover({
      roots: [],
      needles: ['session_meta'],
      sinceMs: Date.parse('2026-01-01'),
    }).length,
  ).toBe(1);
});
test('invalid data never becomes evidence, and peers still match', () => {
  writeFileSync(join(dir, 'rollout-broken.jsonl.zst'), 'broken');
  expect(discover().map((r) => r.sessionId)).toEqual([id]);
  expect(() => readRollout(join(dir, 'rollout-broken.jsonl.zst'))).toThrow();
});
test('replace a compressed rollout without reusing a stale index match', () => {
  expect(discover().length).toBe(1);
  writeFileSync(packed, pack(text.replace('/workspace', '/different')));
  expect(discover().length).toBe(0);
});

test.skipIf(process.platform === 'win32')(
  'a symbolic link beside a compressed session cannot redirect the reader',
  () => {
    const other = join(home, 'other');
    writeFileSync(other, 'different data');
    symlinkSync(packed, join(dir, 'rollout-link.jsonl.zst'));
    symlinkSync(other, file);
    expect(readRollout(packed)).toBe(text);
    expect(discover().map((r) => r.path)).toEqual([packed]);
  },
);

test('explicit session routing bypasses an unrelated archive tree under a tiny file cap', () => {
  const archive = join(home, 'archived_sessions');
  mkdirSync(archive, { recursive: true });
  for (let i = 0; i < 30; i++)
    writeFileSync(join(archive, `rollout-unrelated-${i}.jsonl`), 'unrelated');
  const errors: Error[] = [];
  const refs = codexAdapter.discover({
    roots: ['/different-repo'],
    sinceMs: Date.now() + 1000,
    sessionFiles: [packed],
    collection: collectionBudget({ files: 1 }),
    onOmission: (e) => errors.push(e),
  });
  expect(refs.map((ref) => ref.path)).toEqual([packed]);
  expect(errors).toEqual([]);
});

test('ordinary discovery retains inspected sessions when archive enumeration reaches its cap', () => {
  for (let i = 0; i < 20; i++) writeFileSync(join(dir, `rollout-extra-${i}.jsonl`), text);
  const omissions: Error[] = [];
  const found = codexAdapter.discover({
    roots: ['/workspace'],
    sinceMs: 0,
    collection: collectionBudget({ files: 8 }),
    onOmission: (e) => omissions.push(e),
  });
  expect(found.length).toBeGreaterThan(0);
  expect(found.length).toBeLessThan(20);
  expect(omissions.map((e) => e.message).join(' ')).toContain('COLLECTION_FILE_LIMIT');
});

test('unreadable Codex sessions return an identified omission instead of a complete empty read', () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  writeFileSync(file, text);
  chmodSync(file, 0);
  try {
    const session = codexAdapter.read({
      agent: 'codex',
      sessionId: id,
      path: file,
      mtimeMs: 0,
      scoped: true,
    });
    expect(session.warnings.join(' ')).toContain(
      'COLLECTION_STREAM_READ_FAILED [collection.read.open]',
    );
    expect(session.warnings.join(' ')).toContain('native=EACCES');
  } finally {
    chmodSync(file, 0o600);
  }
});
