/** Attributed disclosure only. These inputs never create graph runs or receipts. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { UserError } from '../commands/output.ts';
import { objectHash } from '../contribution/guidance.ts';
import type { SubmissionSnapshot } from '../review/snapshot.ts';
import type { Run } from '../run.ts';

export const CONTEXT_FILE = 'context-evidence.json';
type Kind = 'partial-history' | 'historical-receipt' | 'acceptance-limit';
type Scope = 'runtime' | 'deployment' | 'human-review' | 'viewport';
interface Note {
  id: string;
  kind: Kind;
  origin: 'operator' | 'author';
  scope?: Scope;
  source: { path: string; sha256: string };
}
interface Input {
  v: 1;
  run: string;
  submissionSha256: string;
  notes: Note[];
}
export interface ContextRow extends Record<string, unknown> {
  ref: string;
  kind: Kind;
  origin: Note['origin'];
  statement: string;
  source: string;
  sourceSha256: string;
}
export interface ContextEvidence {
  sha256: string;
  rows: ContextRow[];
  artifacts: string[];
}

const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const record = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);
const keys = (x: Record<string, unknown>, allowed: string[]) =>
  Object.keys(x).every((k) => allowed.includes(k));
const hex = (x: unknown): x is string =>
  typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);

function problem(code: string, stage: string, cause?: unknown): UserError {
  // Retain an OS identity, never its path-bearing message or raw file contents.
  const os = (cause as NodeJS.ErrnoException | undefined)?.code;
  const identity = typeof os === 'string' && /^E[A-Z0-9_]+$/.test(os) ? ` (${os})` : '';
  return new UserError(`Context evidence failed at ${stage}${identity}.`, 1, {
    code,
    stage,
  });
}
function fail(code: string, stage: string, cause?: unknown): never {
  throw problem(code, stage, cause);
}

/** Bounded regular files only; an absent optional input is the sole fail-open case. */
function bytes(
  path: string,
  stage: string,
  limit: number,
  optional = false,
): Buffer | undefined {
  let fd: number | undefined;
  let primary: UserError | undefined;
  let phase = `${stage}.stat`;
  try {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink())
        fail(
          stage === 'context.input'
            ? 'CONTEXT_INPUT_NOT_FILE'
            : 'CONTEXT_SOURCE_NOT_FILE',
          `${stage}.read`,
        );
      phase = `${stage}.open`;
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (e) {
      if (e instanceof UserError) throw e;
      if (
        optional &&
        phase === `${stage}.stat` &&
        (e as NodeJS.ErrnoException).code === 'ENOENT'
      )
        return undefined;
      fail('CONTEXT_FILE_READ_FAILED', phase, e);
    }
    phase = `${stage}.stat-open`;
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit)
      fail('CONTEXT_FILE_SIZE_INVALID', `${stage}.size`);
    // A fixed buffer also bounds concurrent file growth.
    const content = Buffer.alloc(limit + 1);
    let size = 0;
    phase = `${stage}.read`;
    while (size < content.length) {
      const n = readSync(fd, content, size, content.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > limit) fail('CONTEXT_FILE_SIZE_INVALID', `${stage}.size`);
    return content.subarray(0, size);
  } catch (e) {
    primary = e instanceof UserError ? e : problem('CONTEXT_FILE_READ_FAILED', phase, e);
    throw primary;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (e) {
        if (!primary) fail('CONTEXT_FILE_CLOSE_FAILED', `${stage}.close`, e);
        primary.secondaryErrors = [
          ...(primary.secondaryErrors ?? []),
          {
            code: 'CONTEXT_FILE_CLOSE_FAILED',
            stage: `${stage}.close`,
          },
        ];
      }
    }
  }
}

function json(content: Buffer, stage: string): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    fail('CONTEXT_UTF8_INVALID', `${stage}.utf8`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail('CONTEXT_JSON_INVALID', `${stage}.decode`);
  }
}

function schema(raw: unknown): asserts raw is Input {
  function bad(field: string): never {
    fail('CONTEXT_SCHEMA_INVALID', `context.input.schema.${field}`);
  }
  if (!record(raw)) bad('type');
  if (!keys(raw, ['v', 'run', 'submissionSha256', 'notes'])) bad('fields');
  if (raw.v !== 1) bad('version');
  if (typeof raw.run !== 'string') bad('run');
  if (!hex(raw.submissionSha256)) bad('submissionSha256');
  if (!Array.isArray(raw.notes)) bad('notes.type');
  if (!raw.notes.length || raw.notes.length > 12) bad('notes.count');
  const seen = new Set<string>();
  for (const [index, n] of raw.notes.entries()) {
    const field = `notes.${index}`;
    if (!record(n)) bad(`${field}.type`);
    if (!keys(n, ['id', 'kind', 'origin', 'scope', 'source'])) bad(`${field}.fields`);
    if (typeof n.id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(n.id))
      bad(`${field}.id`);
    if (seen.has(n.id)) bad(`${field}.id.duplicate`);
    if (
      typeof n.kind !== 'string' ||
      !['partial-history', 'historical-receipt', 'acceptance-limit'].includes(n.kind)
    )
      bad(`${field}.kind`);
    if (typeof n.origin !== 'string' || !['operator', 'author'].includes(n.origin))
      bad(`${field}.origin`);
    if (!record(n.source)) bad(`${field}.source.type`);
    if (!keys(n.source, ['path', 'sha256'])) bad(`${field}.source.fields`);
    if (
      typeof n.source.path !== 'string' ||
      !/^context-sources\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(n.source.path)
    )
      bad(`${field}.source.path`);
    if (!hex(n.source.sha256)) bad(`${field}.source.sha256`);
    if (
      n.kind === 'acceptance-limit'
        ? !['runtime', 'deployment', 'human-review', 'viewport'].includes(
            typeof n.scope === 'string' ? n.scope : '',
          )
        : n.scope !== undefined
    )
      bad(`${field}.scope`);
    seen.add(n.id);
  }
}

function statement(note: Note): string {
  const who = note.origin === 'author' ? 'author' : 'operator';
  switch (note.kind) {
    case 'partial-history':
      return `The ${who} reports that this description uses only part of the authoring history.`;
    case 'historical-receipt':
      return `The ${who} supplies a historical receipt for source-byte applicability only; it does not establish a fresh check on this submission.`;
    case 'acceptance-limit':
      return `The ${who} reports that ${note.scope} acceptance remains outside this evidence.`;
  }
}

/** Read without mutating the input, graph, submission or native check state. */
export function readContextEvidence(
  run: Run,
  submission?: SubmissionSnapshot,
): ContextEvidence | undefined {
  const content = bytes(join(run.dir, CONTEXT_FILE), 'context.input', 65_536, true);
  if (!content) return undefined;
  const raw = json(content, 'context.input');
  schema(raw);
  if (raw.run !== run.id) fail('CONTEXT_RUN_MISMATCH', 'context.input.run');
  const current =
    submission ??
    json(
      bytes(join(run.dir, 'submission.json'), 'context.submission', 65_536)!,
      'context.submission',
    );
  if (!current || objectHash(current) !== raw.submissionSha256)
    fail('CONTEXT_SUBMISSION_MISMATCH', 'context.input.submission');
  try {
    const dir = lstatSync(join(run.dir, 'context-sources'));
    if (!dir.isDirectory() || dir.isSymbolicLink())
      fail('CONTEXT_SOURCE_DIRECTORY_INVALID', 'context.sources.read');
  } catch (e) {
    if (e instanceof UserError) throw e;
    fail('CONTEXT_SOURCE_DIRECTORY_READ_FAILED', 'context.sources.read', e);
  }
  const notes = [...raw.notes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rows = notes.map((note, i): ContextRow => {
    const stage = `context.source.${note.id}`;
    const source = bytes(join(run.dir, note.source.path), stage, 1_048_576)!;
    if (hash(source) !== note.source.sha256)
      fail('CONTEXT_SOURCE_HASH_MISMATCH', `${stage}.hash`);
    return {
      ref: `CE${i + 1}`,
      kind: note.kind,
      origin: note.origin,
      statement: statement(note),
      source: note.source.path,
      sourceSha256: note.source.sha256,
    };
  });
  // Reviewers see the bounded input and verified hashes, not private source bytes.
  return { sha256: hash(content), rows, artifacts: [CONTEXT_FILE] };
}

/** A context addition, removal, rebinding or source change requires a new render/review. */
export function assertContextFresh(run: Run, expected: string | undefined): void {
  if (readContextEvidence(run)?.sha256 !== expected)
    fail('CONTEXT_CHANGED', 'context.freshness');
}
