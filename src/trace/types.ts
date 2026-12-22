import type { CollectionBudget } from './collection.ts';
/** Normalized, agent-neutral view of what happened in an agent session. */

/**
 * A trace surface (one log store), such as 'claude-code' or 'antigravity-ide'.
 * Each integration in src/integrations owns its ids; core code treats them as opaque.
 */
export type AgentId = string;

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Fields every record may carry: when it happened and where the agent was. */
interface Base {
  ts?: string;
  cwd?: string;
  branch?: string;
  /** The model in effect when this happened, if the agent records it. */
  model?: string;
}

/**
 * One question the user answered. The answer is recorded exactly; nothing is
 * inferred about options that weren't picked (unselected is not "rejected").
 */
export interface DecisionQuestion {
  question: string;
  /** The offered options' labels. */
  options: string[];
  /** What the user answered: an option label, several, or their own words. */
  answer?: string;
  /** True when the answer matches none of the options (the user wrote their own). */
  ownWords?: boolean;
}

export type TraceRecord =
  | (Base & {
      kind: 'prompt';
      text: string;
      /** Written by a parent agent to a subagent, not typed by the user. */
      delegated?: boolean;
      /** Typed while rejecting a tool call: steers the current turn, doesn't start a new one. */
      feedback?: boolean;
    })
  | (Base & { kind: 'assistant'; text: string })
  | (Base & { kind: 'plan'; markdown: string; approved?: boolean })
  | (Base & {
      kind: 'decision';
      text: string;
      /** Structured questions, when the agent's log has them. */
      questions?: DecisionQuestion[];
    })
  | (Base & {
      kind: 'edit';
      /** Absolute path of the edited file. */
      file: string;
      added: string[];
      removed: string[];
      created?: boolean;
      /** Made by a shell command (sed, a script) rather than an edit tool. */
      via?: 'shell';
    })
  | (Base & {
      kind: 'command';
      cmd: string;
      isError?: boolean;
      /** Start and end of the command's output. Used only for matching (e.g. commit SHAs); never shown. */
      output?: string;
      /** Still running when the log was read: no result (or output) yet. */
      pending?: boolean;
      /** Its output was put together from polls of a running command (Codex `write_stdin`). */
      partial?: boolean;
      /** A result whose call the log lacks: `cmd` is `ORPHAN_COMMAND`, the output a test runner's. */
      orphan?: boolean;
    })
  | (Base & {
      kind: 'link';
      prUrl?: string;
      prNumber?: number;
      prRepository?: string;
      worktreePath?: string;
      worktreeBranch?: string;
    })
  | (Base & { kind: 'usage'; usage: Usage })
  | (Base & {
      kind: 'artifact';
      /** e.g. "walkthrough", "task", "implementation_plan". */
      name: string;
      markdown: string;
      /** The agent's own one-line summary of the artifact, when it keeps one. */
      summary?: string;
    });

export type RecordKind = TraceRecord['kind'];

/** A session log found on disk, before it is fully read. */
export interface SessionRef {
  /** Exact routing also skips unrelated title indexes. */
  scoped?: boolean;
  agent: AgentId;
  sessionId: string;
  path: string;
  mtimeMs: number;
  cwd?: string;
}

export interface TraceSession {
  agent: AgentId;
  sessionId: string;
  source: string;
  title?: string;
  records: TraceRecord[];
  /** Whole-session cost reported by the agent, when it records one. */
  sessionCostUsd?: number;
  /** Record types this adapter did not recognize, with counts. */
  unknownTypes: Record<string, number>;
  /**
   * Tool calls this adapter walked past, recognized or not. Compared against the
   * evidence it produced, this says whether the tool mapping still holds: a host
   * that renames a tool keeps emitting calls while the adapter stops turning them
   * into edits and commands. See `probe` in src/commands/doctor.ts.
   */
  toolCalls?: number;
  /**
   * Tool calls the dispatch did not convert, by name, with counts. Covers a name
   * the adapter does not know and a known name whose arguments it could not read.
   * Diagnostic only: a host adding a tool lands here too, so this never raises an
   * alarm by itself. It names the suspects once the check above reports drift.
   */
  unknownTools?: Record<string, number>;
  warnings: string[];
  /** Set on a subagent's own log: the session that spawned it. */
  parentSessionId?: string;
}

export interface DiscoverQuery {
  /** Explicit Codex paths bypass all store enumeration, without changing host roots. */
  sessionFiles?: string[];
  collection?: CollectionBudget;
  onOmission?: (error: Error) => void;
  /** Local metadata cache, normally under this worktree's git directory. */
  cacheDir?: string;
  /** The active host transcript is always inspected, even with stale timestamps. */
  currentSessionPath?: string;
  /** Repository roots (main checkout plus worktrees). */
  roots: string[];
  /** Earliest relevant event time (ms since epoch). Filesystem mtime alone cannot exclude a live log. */
  sinceMs: number;
  /**
   * Extra strings that make a log relevant even if it never names a root: the
   * PR's short commit SHAs, which find sessions that worked in a deleted worktree.
   */
  needles?: string[];
  /** Return every session regardless of repo (for `doctor --probe`). */
  all?: boolean;
}

export interface TraceAdapter {
  id: AgentId;
  label: string;
  /** Where this agent's logs live on this machine, or undefined if absent. */
  home(): string | undefined;
  /** How many session logs exist on this machine (for `doctor`). */
  count(): number;
  discover(q: DiscoverQuery): SessionRef[];
  read(ref: SessionRef): TraceSession;
  /**
   * Why this agent's store could not be read the last time this process tried
   * (count and discover still return nothing then), or undefined when it could.
   * Only adapters over a database have one.
   */
  problem?(): string | undefined;
}

/** The command of a test-runner result whose call is not in the log. */
export const ORPHAN_COMMAND = '‹command not in the log›';
/** Starts a receipt's result when its check could not start in this environment. */
export const COULD_NOT_RUN = 'could not run here: ';
/** Starts a receipt's result when its check hit the time limit: incomplete, not failed. */
export const TIMED_OUT = 'timed out (incomplete)';
