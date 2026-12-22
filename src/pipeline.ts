/** Discover sessions, read them, and match them against the PR. */
import {
  matchSession,
  prLineIndex,
  windowFor,
  type SessionMatch,
} from './correlate/correlate.ts';
import { prTruth, type PrTruth, type TruthOptions } from './git/pr.ts';
import { ADAPTERS } from './integrations/registry.ts';
import type { TraceSession } from './trace/types.ts';
import { join } from 'node:path';
import { tasks } from './workflow/state.ts';
import {
  collectionBudget,
  collectionFailure,
  collectionIOError,
  CollectionError,
  COLLECTION_BYTES,
  SESSION_BYTES,
} from './trace/collection.ts';
import { statSync } from 'node:fs';
import { ensureStateDir } from './util/stateDir.ts';

export interface CollectionReceipt {
  scope: 'explicit-files' | 'store-discovery';
  complete: boolean;
  selectedFiles?: string[];
  usage: ReturnType<ReturnType<typeof collectionBudget>['snapshot']>;
  perSessionBytes: number;
  retainedInputBytes: number;
  perSessionReadBytes: number;
  perSessionRetainedBytes: number;
  issues: { code: string; stage: string; message: string }[];
}
export interface ScanResult {
  collection?: CollectionReceipt;
  truth: PrTruth;
  matches: SessionMatch[];
  /** Everything the readers warned about, once each (includes `unreadable`). */
  warnings: string[];
  /** Agents' session stores that could not be read, so their sessions were not considered. */
  unreadable: string[];
}

/**
 * Fold subagent logs into the session that spawned them, so a parent and its
 * helpers read as one piece of work. A subagent whose parent wasn't found stays
 * on its own.
 */
export function foldSubagents(sessions: TraceSession[]): TraceSession[] {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const out: TraceSession[] = [];
  for (const s of sessions) {
    const parent = s.parentSessionId ? byId.get(s.parentSessionId) : undefined;
    if (parent && parent !== s) {
      parent.records.push(...s.records);
      parent.warnings.push(...s.warnings);
      for (const [k, v] of Object.entries(s.unknownTypes)) {
        parent.unknownTypes[k] = (parent.unknownTypes[k] ?? 0) + v;
      }
    } else out.push(s);
  }
  for (const s of out) s.records.sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''));
  return out;
}

export function scan(
  cwd: string,
  opts: TruthOptions & { sessionFile?: string[] } = {},
): ScanResult {
  const truth = prTruth(cwd, opts);
  const window = windowFor(truth);
  const prLines = prLineIndex(truth);
  const warnings: string[] = [];
  const unreadable: string[] = [];
  const needles = truth.commits.map((c) => c.sha.slice(0, 7));
  const sessions: TraceSession[] = [];
  const activeTranscript = tasks(truth.stateDir).find(
    (t) =>
      t.task.branch === truth.head && t.task.state !== 'published' && t.task.transcript,
  )?.task.transcript;
  const budget = collectionBudget();
  let retained = 0;
  const exact = opts.sessionFile?.length ? opts.sessionFile : undefined;
  if (exact)
    unreadable.push(
      'COLLECTION_SCOPED [collection.selection]: Only explicitly selected Codex sessions were considered. Other stores and archives were not scanned.',
    );
  for (const adapter of ADAPTERS) {
    if (exact ? adapter.id !== 'codex' : !adapter.home()) continue;
    try {
      budget.check();
      for (const ref of adapter.discover({
        roots: truth.roots,
        sessionFiles: exact,
        collection: budget,
        onOmission: (e) => unreadable.push(e.message),
        sinceMs: window.startMs,
        needles,
        cacheDir: join(ensureStateDir(truth.stateDir), 'discovery'),
        currentSessionPath: activeTranscript,
      })) {
        budget.check();
        let size = SESSION_BYTES;
        if (adapter.id === 'codex') {
          try {
            size = statSync(ref.path).size;
          } catch (e) {
            throw collectionIOError(
              'COLLECTION_FILE_UNAVAILABLE',
              'collection.read.stat',
              e,
            );
          }
        }
        if (
          size > SESSION_BYTES &&
          (adapter.id !== 'codex' || ref.path.endsWith('.zst'))
        ) {
          unreadable.push(
            'COLLECTION_INPUT_LIMIT [collection.read]: Session exceeds 8 MiB; omitted.',
          );
          continue;
        }
        // Packed sessions can expand to the per-session cap. Retained parse input
        // across adapters is bounded independently of discovery reads.
        const allocation = ref.path.endsWith('.zst')
          ? SESSION_BYTES
          : Math.min(size, SESSION_BYTES);
        if (retained + allocation > COLLECTION_BYTES || sessions.length >= 32)
          throw new CollectionError(
            'COLLECTION_RETAINED_LIMIT',
            'collection.read',
            'Session retention budget exhausted; evidence is incomplete.',
          );
        retained += allocation;
        const session = adapter.read(ref);
        warnings.push(...session.warnings);
        unreadable.push(...session.warnings.filter((w) => /COLLECTION_/.test(w)));
        sessions.push(session);
      }
    } catch (e) {
      if (!collectionFailure(e)) throw e;
      unreadable.push(e.message);
      break;
    }
    // discover() reads an unreadable store as empty; say so instead.
    const problem = adapter.problem?.();
    if (problem)
      unreadable.push(
        `${adapter.label} sessions could not be read (${problem}), so none from that store were considered.`,
      );
  }
  const matches = foldSubagents(sessions).map((s) =>
    matchSession(s, truth, window, prLines),
  );
  matches.sort((a, b) => b.score - a.score);
  return {
    truth,
    matches,
    collection: {
      scope: exact ? 'explicit-files' : 'store-discovery',
      complete: !exact && unreadable.length === 0,
      ...(exact ? { selectedFiles: exact } : {}),
      usage: budget.snapshot(),
      perSessionBytes: SESSION_BYTES,
      retainedInputBytes: retained,
      perSessionReadBytes: COLLECTION_BYTES,
      perSessionRetainedBytes: SESSION_BYTES,
      issues: [...new Set(unreadable)].map((message) => {
        const match = /(COLLECTION_[A-Z_]+) \[([^\]]+)\]/.exec(message);
        return {
          code: match?.[1] ?? 'COLLECTION_STORE_UNREADABLE',
          stage: match?.[2] ?? 'collection.discovery',
          message,
        };
      }),
    },
    warnings: [...new Set([...unreadable, ...warnings])],
    unreadable,
  };
}
