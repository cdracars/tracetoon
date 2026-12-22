/**
 * Codex adapter. Reads `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]` (or
 * `$CODEX_HOME`). Handles both the current format, where work arrives as
 * `event_msg` / `item_completed` items (UserMessage, AgentMessage,
 * CommandExecution, FileChange, Plan), and the older one (`user_message`,
 * `agent_message`, `apply_patch`, `shell`, `update_plan`).
 *
 * Many Codex sessions run with the home folder as cwd, so each record keeps the
 * most specific location available: a command's own cwd, or the edited file.
 */
import {
  decodeRollout,
  logicalRollout,
  physicalRollout,
  readRollout,
  rolloutPaths,
  rolloutIdentity,
} from './rollouts.ts';
import { createHash } from 'node:crypto';
import { plainRolloutHeader, plainRolloutLines, STREAM_GAP } from './stream.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codex } from '@showtail/agent-traces';
import { isSyntheticPrompt } from '@showtail/agent-traces/prompts/synthetic';
import {
  headTail,
  linesFromUnifiedDiff,
  parseApplyPatch,
  splitLines,
} from '../../trace/diffLines.ts';
import { mentionsAnyRoot } from '../../trace/pathMatch.ts';
import type {
  DecisionQuestion,
  SessionRef,
  TraceAdapter,
  TraceSession,
  TraceRecord,
} from '../../trace/types.ts';
import { sawToolCall } from '../../trace/toolCalls.ts';
import { discoveryIndex } from '../../trace/discovery.ts';
import {
  collectionBudget,
  collectionFailure,
  collectionIOError,
  SESSION_BYTES,
  type CollectionBudget,
} from '../../trace/collection.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const KNOWN = new Set([
  'session_meta',
  'turn_context',
  'response_item',
  'event_msg',
  'compacted',
  'token_usage_record',
  'world_state',
  'inter_agent_communication_metadata',
  'retained_context',
]);

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (isObj(c) ? (str(c.text) ?? '') : ''))
    .filter(Boolean)
    .join('\n');
}

/** The command a shell wrapper runs: `[pwsh, -Command, "git status"]` → `git status`. */
export function commandText(command: unknown): string | undefined {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command) || !command.length) return undefined;
  const parts = command.filter((c): c is string => typeof c === 'string');
  const flag = parts.findIndex((p) => /^-(c|Command|lc|ic)$/i.test(p) || p === '/c');
  return flag >= 0 && parts[flag + 1] ? parts.slice(flag + 1).join(' ') : parts.join(' ');
}

function parseJson(s: unknown): unknown {
  if (typeof s !== 'string') return s;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** A unified-exec result's exit code (`Process exited with code 0`), if it finished. */
function unifiedExit(out: string): string | undefined {
  return (
    /Process exited with code\s+(-?\d+)/i.exec(out)?.[1] ??
    /Exit code:\s*(\d+)/i.exec(out)?.[1]
  );
}

/** A unified-exec result's command output, without the header Codex puts before it. */
function unifiedBody(out: string): string {
  const at = /^Output:\r?\n/m.exec(out);
  return at ? out.slice(at.index + at[0].length) : out;
}

/** Plan text from an `update_plan` call: `{ explanation?, plan: [{ step, status }] }`. */
function planFromArgs(args: unknown): string | undefined {
  const a = parseJson(args);
  if (!isObj(a) || !Array.isArray(a.plan)) return undefined;
  const steps = a.plan
    .map((p) =>
      isObj(p) ? `- [${p.status === 'completed' ? 'x' : ' '}] ${str(p.step) ?? ''}` : '',
    )
    .filter((s) => s.length > 6);
  const head = str(a.explanation);
  return [head, ...steps].filter(Boolean).join('\n') || undefined;
}

/**
 * A working directory as Codex logs it: a path, or a `file://` URI (app-server
 * items), which is turned into the path it names. A URI read as a path would
 * resolve under the process's own folder and look like this repository. On
 * Windows a local URI without a drive (`file:///w/app`) is still the rooted
 * path it names, which fileURLToPath refuses.
 */
function dirOf(v: unknown): string | undefined {
  const s = str(v);
  if (!s || !/^file:\/\//i.test(s)) return s;
  try {
    return fileURLToPath(s);
  } catch {
    try {
      const u = new URL(s);
      return u.host ? undefined : decodeURIComponent(u.pathname) || undefined;
    } catch {
      return undefined;
    }
  }
}

/** Parse one rollout file's content. Exported for tests. */
/** Codex's shell tools: converted when their output arrives, not at call time. */
const SHELL_TOOL = /^(shell|shell_command|local_shell|container\.exec)$/;

export function parseCodexLines(content: string, into: TraceSession): void {
  parseCodexRecords(content.split(/\r?\n/), into);
}

function parseCodexRecords(
  lines: Iterable<string | typeof STREAM_GAP>,
  into: TraceSession,
): void {
  let cwd: string | undefined;
  let branch: string | undefined;
  let model: string | undefined;
  let delegated = false;
  const seenPrompts = new Set<string>();
  const seenReplies = new Set<string>();
  const pendingCalls = new Map<
    string,
    { name: string; args: unknown; ts?: string; cwd?: string }
  >();

  /** Unified-exec commands still running, by session id, until a `write_stdin` poll ends them. */
  const running = new Map<
    string,
    { cmd: string; ts?: string; workdir?: string; out: string }
  >();

  let retainedBytes = 0;
  const sizes: number[] = [];
  let retentionWarning = false;
  const retain = (record: TraceRecord) => {
    const size = Buffer.byteLength(JSON.stringify(record));
    into.records.push(record);
    sizes.push(size);
    retainedBytes += size;
    while (retainedBytes > SESSION_BYTES || into.records.length > 4096) {
      // Preserve the original requirement as well as recent evidence. A single
      // enormous first record must not crowd out all subsequent corrections.
      const at = into.records.length > 1 && sizes[0]! < 256 * 1024 ? 1 : 0;
      retainedBytes -= sizes.splice(at, 1)[0]!;
      into.records.splice(at, 1);
      if (!retentionWarning) {
        into.warnings.push(
          'COLLECTION_RECORD_RETENTION [collection.parse.retain]: Retained evidence reached its byte or record budget; earlier records were omitted.',
        );
        retentionWarning = true;
      }
    }
  };
  const seen = (set: Set<string>, text: string) => {
    const key = createHash('sha256').update(text).digest('hex');
    if (set.has(key)) return true;
    // Deduplication is opportunistic; bounded state may allow repeated evidence.
    if (set.size >= 4096) set.delete(set.values().next().value!);
    set.add(key);
    return false;
  };
  const where = (ts: string | undefined, at?: string) => ({
    ts,
    cwd: at ?? cwd,
    branch,
    model,
  });
  const addPrompt = (text: string, ts?: string) => {
    const t = text.trim();
    if (!t || isSyntheticPrompt(t) || t.startsWith('<environment_context>')) return;
    if (seen(seenPrompts, t)) return;
    retain({
      kind: 'prompt',
      text: t,
      ...where(ts),
      ...(delegated ? { delegated: true } : {}),
    });
  };
  const addReply = (text: string, ts?: string) => {
    const t = text.trim();
    if (!t || seen(seenReplies, t)) return;
    retain({ kind: 'assistant', text: t, ...where(ts) });
  };
  const addEdit = (
    path: string,
    change: { added: string[]; removed: string[] },
    ts?: string,
    created?: boolean,
  ) => {
    if (!cwd && !isAbsolute(path)) {
      if (!into.warnings.some((w) => w.startsWith('COLLECTION_CONTEXT_UNKNOWN ')))
        into.warnings.push(
          'COLLECTION_CONTEXT_UNKNOWN [collection.parse.location]: Relative edits without an observed working directory were omitted.',
        );
      return;
    }
    const file = resolve(cwd ?? '.', path);
    retain({
      kind: 'edit',
      file,
      ...change,
      ...(created ? { created } : {}),
      ...where(ts, dirname(file)),
    });
  };

  for (const raw of lines) {
    if (raw === STREAM_GAP) {
      // Never join a call to a result across evidence that was not read.
      pendingCalls.clear();
      running.clear();
      cwd = undefined;
      branch = undefined;
      model = undefined;
      continue;
    }
    if (!raw.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObj(o)) continue;
    const type = str(o.type) ?? '';
    const ts = str(o.timestamp);
    const p = isObj(o.payload) ? o.payload : {};
    if (!KNOWN.has(type)) {
      const key =
        Object.keys(into.unknownTypes).length < 64 ? type.slice(0, 128) : '(other)';
      into.unknownTypes[key] = (into.unknownTypes[key] ?? 0) + 1;
      continue;
    }

    if (type === 'session_meta') {
      cwd = dirOf(p.cwd) ?? cwd;
      if (isObj(p.git)) branch = str(p.git.branch) ?? branch;
      if (isObj(p.source) && 'subagent' in p.source) {
        delegated = true;
        const spawn =
          isObj(p.source.subagent) && isObj(p.source.subagent.thread_spawn)
            ? p.source.subagent.thread_spawn
            : {};
        into.parentSessionId =
          str(spawn.parent_thread_id) ?? str(p.parent_thread_id) ?? into.parentSessionId;
      }
      if (str(p.agent_nickname) && !into.title) into.title = str(p.agent_nickname);
      continue;
    }
    if (type === 'turn_context') {
      cwd = dirOf(p.cwd) ?? cwd;
      model = str(p.model) ?? model;
      continue;
    }
    if (type === 'token_usage_record' && isObj(p.usage)) {
      const u = p.usage;
      retain({
        kind: 'usage',
        usage: {
          input: num(u.input_tokens) - num(u.cached_input_tokens),
          output: num(u.output_tokens),
          cacheRead: num(u.cached_input_tokens),
          cacheWrite: num(u.cache_write_input_tokens),
        },
        ...where(ts),
      });
      continue;
    }
    if (
      type === 'retained_context' &&
      p.type === 'verified_answer' &&
      Array.isArray(p.questions)
    ) {
      const text = p.questions
        .map((q) => (isObj(q) ? `${str(q.question) ?? ''} → ${str(q.answer) ?? ''}` : ''))
        .filter(Boolean)
        .join('\n');
      if (text) retain({ kind: 'decision', text, ...where(ts) });
      continue;
    }

    if (type === 'event_msg') {
      const et = str(p.type);
      if (et === 'user_message') addPrompt(str(p.message) ?? '', ts);
      else if (et === 'agent_message') addReply(str(p.message) ?? '', ts);
      else if (et === 'item_completed' && isObj(p.item)) {
        const it = p.item;
        switch (it.type) {
          case 'UserMessage':
            addPrompt(textOf(it.content), ts);
            break;
          case 'AgentMessage':
            addReply(textOf(it.content), ts);
            break;
          case 'Plan':
            if (str(it.text))
              retain({ kind: 'plan', markdown: str(it.text)!, ...where(ts) });
            break;
          case 'CommandExecution': {
            const cmd = commandText(it.command);
            if (!cmd) break;
            const exit = typeof it.exit_code === 'number' ? it.exit_code : undefined;
            const output = headTail(
              str(it.aggregated_output) ??
                `${str(it.stdout) ?? ''}\n${str(it.stderr) ?? ''}`,
            );
            retain({
              kind: 'command',
              cmd,
              isError: exit !== undefined ? exit !== 0 : it.status === 'failed',
              output,
              ...where(ts, dirOf(it.cwd)),
            });
            break;
          }
          case 'FileChange': {
            if (it.status === 'failed' || it.status === 'declined' || !isObj(it.changes))
              break;
            for (const [path, c] of Object.entries(it.changes)) {
              if (!isObj(c)) continue;
              if (c.type === 'add')
                addEdit(
                  path,
                  { added: splitLines(str(c.content) ?? ''), removed: [] },
                  ts,
                  true,
                );
              else if (c.type === 'delete')
                addEdit(
                  path,
                  { added: [], removed: splitLines(str(c.content) ?? '') },
                  ts,
                );
              else
                addEdit(
                  str(c.move_path) ?? path,
                  linesFromUnifiedDiff(str(c.unified_diff) ?? ''),
                  ts,
                );
            }
            break;
          }
        }
      }
      continue;
    }

    if (type === 'response_item') {
      const rt = str(p.type);
      const callId = str(p.call_id);
      if ((rt === 'custom_tool_call' || rt === 'function_call') && callId) {
        if (pendingCalls.size >= 16) {
          pendingCalls.delete(pendingCalls.keys().next().value!);
          if (!into.warnings.some((w) => w.startsWith('COLLECTION_PENDING_LIMIT ')))
            into.warnings.push(
              'COLLECTION_PENDING_LIMIT [collection.parse.calls]: Unmatched tool-call state reached its limit; the oldest unmatched call was omitted.',
            );
        }
        pendingCalls.set(callId, {
          name: (str(p.name) ?? '').replace(/^functions\./, ''),
          args: p.input ?? p.arguments,
          ts,
          cwd,
        });
        const name = (str(p.name) ?? '').replace(/^functions\./, '');
        if (name === 'update_plan') {
          const md = planFromArgs(p.arguments);
          if (md) retain({ kind: 'plan', markdown: md, ...where(ts) });
        }
        if (name === 'apply_patch' && typeof p.input === 'string') {
          for (const f of parseApplyPatch(p.input)) {
            addEdit(f.moveTo ?? f.path, f, ts, f.op === 'Add');
          }
        }
        sawToolCall(into);
        // Deliberately no unknown-tool note here. Codex reports the same work
        // twice: as these calls, and as `item_completed` CommandExecution items,
        // which is the path this adapter converts. A name unhandled here is
        // usually still captured there, so flagging it would be noise. The
        // evidence check in doctor's probe covers the case where both stop.
        continue;
      }
      if ((rt === 'function_call_output' || rt === 'custom_tool_call_output') && callId) {
        const call = pendingCalls.get(callId);
        pendingCalls.delete(callId);
        if (!call) continue;
        const args = parseJson(call.args);
        const out = typeof p.output === 'string' ? p.output : textOf(p.output);
        // Unified exec: `write_stdin` polls a command still running from an
        // earlier `exec_command`; its output finishes that command's.
        if (call.name === 'write_stdin') {
          const sid = isObj(args) ? String(args.session_id ?? '') : '';
          const open = running.get(sid);
          if (!open) continue;
          open.out = headTail(`${open.out}\n${unifiedBody(out)}`);
          const exit = unifiedExit(out);
          if (exit === undefined) continue;
          running.delete(sid);
          retain({
            kind: 'command',
            cmd: open.cmd,
            isError: exit !== '0',
            output: headTail(open.out),
            partial: true,
            ...where(open.ts, open.workdir),
          });
          continue;
        }
        // An answered question (`request_user_input`): each question with the
        // option labels offered and the answer(s) chosen, as a decision.
        if (call.name === 'request_user_input') {
          const questions = userInputQuestions(args, out);
          if (questions.length)
            retain({
              kind: 'decision',
              text: questions
                .map((q) => `${q.question} → ${q.answer ?? '(no answer)'}`)
                .join('\n'),
              questions,
              ...where(call.ts),
            });
          continue;
        }
        if (call.name === 'exec_command') {
          const cmd = isObj(args) ? commandText(args.cmd ?? args.command) : undefined;
          if (!cmd) continue;
          const workdir = isObj(args) ? dirOf(args.workdir) : undefined;
          const exit = unifiedExit(out);
          const sid = /Process running with session ID\s+(\d+)/i.exec(out)?.[1];
          if (exit === undefined && sid) {
            if (running.size >= 16) {
              running.delete(running.keys().next().value!);
              if (!into.warnings.some((w) => w.startsWith('COLLECTION_RUNNING_LIMIT ')))
                into.warnings.push(
                  'COLLECTION_RUNNING_LIMIT [collection.parse.calls]: Running-command state reached its limit; the oldest unfinished command was omitted.',
                );
            }
            running.set(sid, {
              cmd,
              ts: call.ts,
              workdir,
              out: headTail(unifiedBody(out)),
            });
            continue;
          }
          retain({
            kind: 'command',
            cmd,
            isError: exit !== undefined ? exit !== '0' : undefined,
            output: headTail(unifiedBody(out)),
            ...where(call.ts, workdir),
          });
          continue;
        }
        if (call.name === 'exec' && typeof call.args === 'string') {
          retain({
            kind: 'command',
            cmd: `functions.exec\n${call.args}`,
            output: headTail(out),
            ...where(call.ts, call.cwd),
          });
          continue;
        }
        if (!SHELL_TOOL.test(call.name)) continue;
        const cmd = isObj(args) ? commandText(args.command) : undefined;
        if (!cmd) continue;
        const exit =
          /Exit code:\s*(\d+)/i.exec(out)?.[1] ?? /"exit_code":\s*(\d+)/.exec(out)?.[1];
        retain({
          kind: 'command',
          cmd,
          isError: exit !== undefined ? exit !== '0' : undefined,
          output: headTail(out),
          ...where(call.ts, isObj(args) ? dirOf(args.workdir) : undefined),
        });
      }
    }
  }
}

/**
 * The questions of a `request_user_input` call and the answers its output
 * gives (`{"answers": {"<id>": {"answers": ["<label>"]}}}`), by question id.
 */
export function userInputQuestions(args: unknown, output: string): DecisionQuestion[] {
  const qs = isObj(args) && Array.isArray(args.questions) ? args.questions : [];
  const parsed = parseJson(output);
  const answers = isObj(parsed) && isObj(parsed.answers) ? parsed.answers : {};
  return qs.flatMap((q): DecisionQuestion[] => {
    if (!isObj(q)) return [];
    const question = str(q.question);
    if (!question) return [];
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o) => (isObj(o) ? str(o.label) : str(o)))
      .filter((l): l is string => !!l);
    const a = answers[str(q.id) ?? ''] ?? answers[question];
    const list =
      isObj(a) && Array.isArray(a.answers) ? a.answers : Array.isArray(a) ? a : [a];
    const chosen = list.map((x) => str(x)).filter((x): x is string => !!x);
    const answer = chosen.length ? chosen.join(', ') : undefined;
    return [
      {
        question,
        options,
        answer,
        ownWords: answer ? !chosen.every((c) => options.includes(c)) : undefined,
      },
    ];
  });
}

/** Thread titles from `session_index.jsonl` ({ id, thread_name }). */
function threadTitles(): Map<string, string> {
  const map = new Map<string, string>();
  const p = join(dirname(codex.codexSessionsDir()), 'session_index.jsonl');
  if (!existsSync(p)) return map;
  if (statSync(p).size > SESSION_BYTES) return map;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    try {
      const o = JSON.parse(line) as { id?: string; thread_name?: string };
      if (o.id && o.thread_name) map.set(o.id, o.thread_name);
    } catch {
      /* skip */
    }
  }
  return map;
}

function* paths(budget?: CollectionBudget): Generator<string> {
  const root = codex.codexSessionsDir();
  yield* rolloutPaths(root, 3, budget);
  yield* rolloutPaths(join(dirname(root), 'archived_sessions'), 3, budget);
}

export const codexAdapter: TraceAdapter = {
  id: 'codex',
  label: 'Codex',
  home() {
    const dir = codex.codexSessionsDir();
    return existsSync(dir) || existsSync(join(dirname(dir), 'archived_sessions'))
      ? dirname(dir)
      : undefined;
  },
  count: () => [...paths(collectionBudget())].length,
  discover(query) {
    const { sinceMs } = query;
    query = {
      ...query,
      collection: query.collection ?? collectionBudget(),
      onOmission: query.onOmission ?? ((e) => console.error(e.message)),
    };
    const selected = query.sessionFiles?.length ? query.sessionFiles : undefined;
    const index = selected ? undefined : discoveryIndex(query, 'codex');
    const out: SessionRef[] = [];
    let failed = 0;
    try {
      function* candidates() {
        // Read a registered live rollout before touching historical directories.
        const current = query.currentSessionPath;
        if (current && /(?:^|[/\\])rollout-.*\.jsonl(?:\.zst)?$/.test(current))
          yield physicalRollout(current);
        for (const path of paths(query.collection)) {
          if (
            current &&
            resolve(logicalRollout(path)) === resolve(logicalRollout(current))
          )
            continue;
          yield path;
        }
      }
      for (const requested of selected ?? candidates()) {
        const path = physicalRollout(requested);
        const packed = path.endsWith('.jsonl.zst');
        // Keep only the header until we know this file is relevant. Never put
        // transcript text or the working directory into the on-disk index.
        let header: string | undefined;
        const registered =
          !!query.currentSessionPath &&
          resolve(logicalRollout(path)) ===
            resolve(logicalRollout(query.currentSessionPath));
        const info =
          selected || registered
            ? (query.collection!.file(), { match: true, recent: 0 })
            : index!.inspect(
                path,
                packed
                  ? (bytes) => {
                      const decoded = decodeRollout(bytes);
                      header = decoded.toString('utf8', 0, 131072);
                      return decoded;
                    }
                  : undefined,
              );
        if (!info) {
          if (packed) failed++;
          continue;
        }
        const active =
          !!selected ||
          (query.currentSessionPath &&
            resolve(logicalRollout(path)) ===
              resolve(logicalRollout(query.currentSessionPath)));
        if (!info.match && !active) continue;
        let metadataStage = 'collection.discovery.metadata.stat';
        try {
          const mtimeMs = Math.max(statSync(path).mtimeMs, info.recent);
          if (!active && mtimeMs < sinceMs) continue;
          metadataStage = 'collection.discovery.metadata.header';
          const metadata = packed
            ? rolloutIdentity(path, header ?? readRollout(path))
            : rolloutIdentity(path, plainRolloutHeader(path, query.onOmission!));
          out.push({
            agent: 'codex',
            ...(selected ? { scoped: true } : {}),
            sessionId: metadata.sessionId ?? rolloutIdentity(path, '').sessionId,
            path,
            mtimeMs,
            cwd: metadata.cwd,
          });
        } catch (e) {
          query.onOmission?.(
            collectionFailure(e)
              ? e
              : collectionIOError('COLLECTION_METADATA_FAILED', metadataStage, e),
          );
          failed++;
        }
      }
    } catch (e) {
      if (!collectionFailure(e)) throw e;
      if (!query.onOmission) throw e;
      query.onOmission(e);
    } finally {
      index?.save();
    }
    if (failed)
      console.error(
        'COLLECTION_CODEX_INCOMPLETE [collection.discovery]: TraceToon could not inspect ' +
          failed +
          ' Codex rollout(s).',
      );
    out.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return out;
  },
  read(ref) {
    const session: TraceSession = {
      agent: 'codex',
      sessionId: ref.sessionId,
      source: ref.path,
      records: [],
      unknownTypes: {},
      warnings: [],
    };
    try {
      const path = physicalRollout(ref.path);
      if (path.endsWith('.zst')) parseCodexLines(readRollout(path), session);
      else
        parseCodexRecords(
          plainRolloutLines(path, (error) => session.warnings.push(error.message)),
          session,
        );
    } catch (e) {
      const failure = collectionFailure(e)
        ? e
        : collectionIOError('COLLECTION_METADATA_FAILED', 'collection.parse', e);
      session.warnings.push(failure.message);
    }
    if (!ref.scoped) session.title = threadTitles().get(ref.sessionId) ?? session.title;
    session.records.sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''));
    return session;
  },
};
