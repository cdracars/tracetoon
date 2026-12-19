/**
 * `tracetoon review run`: Tracetoon starts the lean reviewer itself, as a
 * `codex exec` session with the plan's reviewer model pinned, instead of
 * trusting the drafting agent to start one and report its id and model.
 *
 * The session id comes from Codex's JSON events; the model the session actually
 * ran on is read back from its rollout under $CODEX_HOME/sessions. Both are
 * recorded on the imported pass, and with `Reviewer runner: tracetoon.` publish
 * accepts only passes recorded this way, on the configured model.
 *
 * `--recheck` resumes the same session with the changed body lines and its
 * previous findings, and imports the answer as the same pass.
 *
 * `--all` runs every pass the plan requires concurrently and writes one
 * merged findings list (review-findings-merged.md).
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { codexBin, codexHome, emptyMcpConfig, runCli } from '../comic/providers.ts';
import { hostAgent } from '../util/host.ts';
import {
  FINDING_KINDS,
  FINDING_VERDICTS,
  type LeanFinding,
} from '../contribution/leanReview.ts';
import {
  loadReviewPlan,
  parseEffort,
  parseLens,
  planEnforced,
  planMissing,
  planRecheck,
  planSummary,
  requiredPasses,
  resolveClaudeModel,
  resolveCodexModel,
  type ReviewLens,
  type ReviewPass,
  type ReviewPlan,
} from '../contribution/reviewPlan.ts';
import { skillDir } from '../contribution/skillSettings.ts';
import type { Run } from '../run.ts';
import { emit, errorEnvelope, errorText, UserError, type OutOpts } from './output.ts';

import {
  importLeanReview,
  assertExpectedReviewInput,
  compactWarnings,
  lensFindingsFile,
  loadPasses,
  openRun,
  recheckNext,
  renderedInput,
  unchangedFlags,
  writeLeanPacket,
  writeMergedList,
  type StoredPass,
} from './review.ts';

/** Keep pass failures structured through both aggregate output layouts. */
export function reviewPassFailure(slot: string, label: string, reason: unknown) {
  return { ...errorEnvelope(reason), slot, label, text: errorText(reason) };
}

export const SCHEMA_FILE = 'review-findings.schema.json';
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
/** The body text a slot's last run reviewed, for --recheck. */
const reviewedBodyFile = (suffix: string) => `review-run-body${suffix}.md`;
const lastMessageFile = (suffix: string) => `review-run-last${suffix}.txt`;

/** JSON Schema for the reviewer's final message (strict: every field required). */
export const FINDINGS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['v', 'reviewer', 'coldRead', 'findings'],
  properties: {
    v: { type: 'integer', enum: [1] },
    reviewer: {
      type: 'object',
      additionalProperties: false,
      required: ['agentId'],
      properties: { agentId: { type: 'string' } },
    },
    coldRead: {
      type: 'object',
      additionalProperties: false,
      required: ['change', 'start'],
      properties: { change: { type: 'string' }, start: { type: 'string' } },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'quote', 'verdict', 'evidence', 'fix'],
        properties: {
          kind: { type: 'string', enum: [...FINDING_KINDS] },
          quote: { type: 'string' },
          verdict: { type: 'string', enum: [...FINDING_VERDICTS] },
          evidence: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
  },
};

/** Replaces the reference's "write review-findings.json" output step. */
export const RUN_OVERRIDE = [
  '## Override for this run',
  '',
  'You were started by `tracetoon review run`. Everything you need is in the packet above:',
  'make no lookups, run no commands, and write no files. Instead of writing',
  'review-findings.json, reply with ONLY that JSON object (no prose, no code fence),',
  'in the shape given above. Put "codex-exec" as reviewer.agentId; Tracetoon records',
  'your real session id. Give coldRead as two short strings.',
].join('\n');

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** The reviewer reference text from the skill folder next to this runtime. */
function referenceText(lens?: ReviewLens): string {
  const dir = skillDir();
  const name = lens ? `reviewer-lens-${lens}.md` : 'reviewer-lean.md';
  const path = dir ? join(dir, 'references', name) : undefined;
  if (!path || !existsSync(path))
    throw new UserError(
      `Cannot find the skill's references/${name} next to this Tracetoon runtime; reinstall the skill.`,
    );
  return readFileSync(path, 'utf8');
}

/** Codex's JSON events, one per stdout line; other lines are ignored. */
export function parseEvents(stdout: string): Record<string, unknown>[] {
  return stdout.split('\n').flatMap((l) => {
    const t = l.trim();
    if (!t.startsWith('{')) return [];
    try {
      const e = JSON.parse(t);
      return e && typeof e === 'object' && !Array.isArray(e) ? [e] : [];
    } catch {
      return [];
    }
  });
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const rec = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The session (thread) id from Codex's events: `thread.started`, else other known shapes. */
export function sessionIdFromEvents(
  events: Record<string, unknown>[],
): string | undefined {
  for (const e of events)
    if (e.type === 'thread.started' && str(e.thread_id)) return str(e.thread_id);
  for (const e of events) {
    const id =
      str(e.thread_id) ??
      str(e.session_id) ??
      str(rec(e.session).id) ??
      (e.type === 'session_meta' || e.type === 'session.created'
        ? (str(rec(e.payload).id) ?? str(e.id))
        : undefined);
    if (id) return id;
  }
  return undefined;
}

/** The last agent message text in Codex's events. */
export function lastAgentMessage(events: Record<string, unknown>[]): string | undefined {
  let text: string | undefined;
  for (const e of events) {
    const item = rec(e.item);
    if (e.type === 'item.completed' && item.type === 'agent_message' && str(item.text))
      text = String(item.text);
  }
  return text;
}

/** The findings object in a model reply: whole text, a fenced block, or the outermost braces. */
export function extractJson(text: string): unknown {
  const tries = [text.trim()];
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fence) tries.push(fence[1]!.trim());
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      return JSON.parse(t);
    } catch {
      /* next */
    }
  }
  throw new Error('the reply is not a JSON object');
}

/** Every rollout file under a sessions folder. */
function rolloutFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (st.isFile() && /^rollout-.*\.jsonl$/.test(n)) out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

/**
 * The model a rollout's own thread ran on: the last `turn_context` model that
 * is not replayed parent history, else `thread_settings_applied`, else the
 * `session_meta` model. Returns the file's own session id too.
 */
export function rolloutModel(text: string): { id?: string; model?: string } {
  let id: string | undefined;
  let historyStart: number | undefined;
  let turnModel: string | undefined;
  let settingsModel: string | undefined;
  let metaModel: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const p = rec(e.payload);
    if (e.type === 'session_meta') {
      if (id === undefined && str(p.id)) {
        id = str(p.id);
        metaModel = str(p.model);
        if (typeof p.subagent_history_start_ordinal === 'number')
          historyStart = p.subagent_history_start_ordinal;
      }
      continue;
    }
    if (e.type === 'turn_context') {
      const replayed =
        historyStart !== undefined &&
        typeof e.ordinal === 'number' &&
        e.ordinal < historyStart;
      const m = str(p.model) ?? str(rec(rec(p.collaboration_mode).settings).model);
      if (m && !replayed) turnModel = m;
      continue;
    }
    if (p.type === 'thread_settings_applied') {
      const m = str(rec(p.thread_settings).model);
      const tid = str(p.thread_id);
      if (m && (!tid || !id || tid === id)) settingsModel = m;
    }
  }
  return { id, model: turnModel ?? settingsModel ?? metaModel };
}

/** Find a session's rollout under $CODEX_HOME/sessions and read the model it ran on. */
export function verifiedSessionModel(sessionId: string): {
  rollout?: string;
  model: string | null;
} {
  const files = rolloutFiles(join(codexHome(), 'sessions'));
  // Rollout names end in the session id; fall back to each file's session_meta.
  const named = files.filter((f) => f.includes(sessionId));
  for (const f of [...named, ...files.filter((f) => !named.includes(f))]) {
    let text: string;
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const r = rolloutModel(text);
    if (r.id === sessionId) return { rollout: f, model: r.model ?? null };
  }
  return { model: null };
}

/** The body lines that changed since the reviewed text, numbered as in the current body. */
export function changedLines(before: string, after: string): string[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i]![j] =
        a[i] === b[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      i++;
      j++;
    } else if (j < m && (i >= n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      out.push(`+ body:${j + 1} | ${b[j]}`);
      j++;
    } else {
      out.push(`- (removed) | ${a[i]}`);
      i++;
    }
  }
  return out;
}

export interface ReviewRunOptions extends OutOpts {
  run?: string;
  lens?: string;
  recheck?: boolean;
  model?: string;
  effort?: string;
  /** Run every pass the plan requires, concurrently, then write the merged list. */
  all?: boolean;
  /** With --all: run every pass again even when one is already imported for this body. */
  fresh?: boolean;
  /** With --recheck: the author's rejections (and their diff lines), passed to the reviewer. */
  note?: string;
}

function timeoutMs(): number {
  const v = Number(process.env.TRACETOON_REVIEW_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TIMEOUT_MS;
}

/**
 * One reviewer slot: a lens, or a general pass (`general`, `general2`, …).
 * Each slot has its own packet, reply, findings and reviewed-body files, so
 * parallel passes never share a file.
 */
export interface Slot {
  slot: string;
  lens?: ReviewLens;
}
const slotSuffix = (s: Slot) =>
  s.lens
    ? `-${s.lens}`
    : s.slot === 'general'
      ? ''
      : `-g${s.slot.replace(/^general/, '')}`;
const slotFindingsFile = (s: Slot) =>
  s.lens ? lensFindingsFile(s.lens) : `review-findings${slotSuffix(s)}.json`;
const slotLabel = (s: Slot) =>
  s.lens
    ? `lens ${s.lens}`
    : s.slot === 'general'
      ? 'general'
      : `general ${s.slot.slice(7)}`;
const slotOf = (p: StoredPass): string => p.slot ?? p.lens ?? 'general';

/** Every slot the plan requires: one per lens, then the general passes beyond them. */
export function planSlots(plan: ReviewPlan | undefined): Slot[] {
  const lenses = plan?.lenses ?? [];
  const general = plan ? requiredPasses(plan) - lenses.length : 1;
  return [
    ...lenses.map((lens) => ({ slot: lens, lens })),
    ...Array.from({ length: Math.max(0, general) }, (_, i) => ({
      slot: i ? `general${i + 1}` : 'general',
    })),
  ];
}

/** The latest Tracetoon-run pass in this slot, which --recheck resumes. */
function previousRun(run: Run, slot: Slot): StoredPass | undefined {
  const context = renderedInput(run).input.contextEvidenceSha256;
  return loadPasses(run)
    .filter(
      (p) =>
        p.source === 'tracetoon-run' &&
        p.contextEvidenceSha256 === context &&
        p.sessionId &&
        p.lens === slot.lens &&
        slotOf(p) === slot.slot,
    )
    .sort((x, y) => x.importedAt.localeCompare(y.importedAt))
    .at(-1);
}

/** Which process runs reviewer passes: Claude Code under Claude Code, codex exec elsewhere. TRACETOON_REVIEW_RUNNER overrides. */
export function reviewRunner(
  env: NodeJS.ProcessEnv = process.env,
): 'codex-exec' | 'claude-print' {
  const forced = env.TRACETOON_REVIEW_RUNNER?.trim().toLowerCase();
  if (forced === 'claude' || forced === 'claude-print') return 'claude-print';
  if (forced === 'codex' || forced === 'codex-exec') return 'codex-exec';
  return hostAgent(env) === 'claude' ? 'claude-print' : 'codex-exec';
}

/** The Claude Code binary: the running session's own (CLAUDE_CODE_EXECPATH), else TRACETOON_CLAUDE_BIN, else claude on PATH. */
export function claudeBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const own = env.TRACETOON_CLAUDE_BIN?.trim() || env.CLAUDE_CODE_EXECPATH?.trim();
  if (own) return own === 'none' ? undefined : own;
  return Bun.which('claude') ?? undefined;
}

/** The child environment for a nested Claude Code reviewer: the session's own ids dropped, auth kept. */
export function claudeChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (
      /^CLAUDE_CODE_(SESSION_ID|CHILD_SESSION|CHILD_NOTES_DIR|MESSAGING_.*|ENTRYPOINT|SESSION_ATTENDED)$/.test(
        k,
      ) ||
      k === 'CLAUDE_PID'
    )
      continue;
    out[k] = v;
  }
  return out;
}

/** A print-mode Claude Code JSON result: reply, session id and the one model it ran on. */
export function claudeResult(stdout: string): {
  result: string;
  sessionId: string | undefined;
  model: string | null;
  isError: boolean;
  costUsd?: number;
} {
  let j: Record<string, unknown> = {};
  try {
    const line =
      stdout
        .trim()
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .pop() ?? '{}';
    j = JSON.parse(line);
  } catch {
    j = {};
  }
  const models = Object.keys((j.modelUsage as Record<string, unknown>) ?? {});
  return {
    result: typeof j.result === 'string' ? j.result.trim() : '',
    sessionId: typeof j.session_id === 'string' ? j.session_id : undefined,
    // Verified only when the session ran on exactly one model.
    model: models.length === 1 ? models[0]! : null,
    isError: j.is_error === true,
    ...(typeof j.total_cost_usd === 'number' ? { costUsd: j.total_cost_usd } : {}),
  };
}

interface RunSetup {
  run: Run;
  root: string;
  plan: ReviewPlan | undefined;
  model: string;
  effort?: string;
  codexModel: string;
  bin: string;
  /** codex exec, or (under Claude Code) a print-mode Claude Code process. */
  runner: 'codex-exec' | 'claude-print';
  schemaPath: string;
  input: ReturnType<typeof renderedInput>['input'];
}

function setup(cwd: string, opts: ReviewRunOptions): RunSetup {
  let effortOpt: string | undefined;
  try {
    effortOpt = parseEffort(opts.effort);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  const { run, root } = openRun(cwd, opts.run);
  const plan = loadReviewPlan(run);
  const modelOpt = opts.model?.trim() || undefined;
  if (modelOpt && plan?.reviewerModel && modelOpt !== plan.reviewerModel)
    throw new UserError(
      `This run's review plan names reviewer model ${plan.reviewerModel}; --model ${modelOpt} would not satisfy it. Leave --model out.`,
    );
  if (effortOpt && plan?.reviewerEffort && effortOpt !== plan.reviewerEffort)
    throw new UserError(
      `This run's review plan names reviewer effort ${plan.reviewerEffort}; --effort ${effortOpt} would not satisfy it. Leave --effort out.`,
    );
  const model = plan?.reviewerModel ?? modelOpt;
  const effort = plan?.reviewerEffort ?? effortOpt;
  if (!model)
    throw new UserError(
      'No reviewer model configured for this run: set the SKILL "Reviewer model:" line (or prepare --reviewer-model <name>), or pass --model <name>.',
    );
  // Under Claude Code the reviewers are print-mode Claude Code processes (the
  // same binary as the session), so a delegated drafter that can't start
  // agents can still get fresh reviewers; elsewhere codex exec.
  const runner = reviewRunner();
  const bin = runner === 'claude-print' ? claudeBin() : codexBin();
  if (!bin)
    throw new UserError(
      runner === 'claude-print'
        ? 'Cannot find the Claude Code binary (CLAUDE_CODE_EXECPATH, TRACETOON_CLAUDE_BIN or claude on PATH); tracetoon review run needs it under Claude Code.'
        : 'The Codex CLI is not installed (or TRACETOON_CODEX_BIN is "none"); tracetoon review run needs codex.',
    );
  const { input } = renderedInput(run);
  const schemaPath = join(run.dir, SCHEMA_FILE);
  writeFileSync(schemaPath, JSON.stringify(FINDINGS_SCHEMA, null, 2) + '\n', 'utf8');
  return {
    run,
    root,
    plan,
    model,
    ...(effort ? { effort } : {}),
    codexModel:
      runner === 'claude-print' ? resolveClaudeModel(model) : resolveCodexModel(model),
    bin,
    runner,
    schemaPath,
    input,
  };
}

/** Claim findings of a pass still verbatim in a body that changed since: the ones the author rejected. */
function contestedFindings(pass: StoredPass, body: string): LeanFinding[] {
  const quotes = new Set(unchangedFlags([pass], body).map((f) => f.quote));
  return (pass.raw?.findings ?? []).filter((f) => quotes.has((f.quote ?? '').trim()));
}

interface PassOutcome {
  slot: Slot;
  result: ReturnType<typeof importLeanReview>;
  pass: ReviewPass;
  sessionId: string;
  verifiedModel: string | null;
  rollout: string | null;
  findingsPath: string;
  warnings: string[];
}

/** Run one reviewer pass (or its recheck) with codex exec and import it. */
async function runPass(
  s: RunSetup,
  slot: Slot,
  recheck: boolean,
  note?: string,
): Promise<PassOutcome> {
  const { run, root, plan, model, effort, codexModel, input } = s;
  const suffix = slotSuffix(slot);
  const outPath = join(run.dir, lastMessageFile(suffix));
  if (existsSync(outPath)) writeFileSync(outPath, '', 'utf8');
  const pinned = [
    '--skip-git-repo-check',
    '--json',
    '-m',
    codexModel,
    ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    '--output-schema',
    s.schemaPath,
    '-o',
    outPath,
  ];
  const lensFlag = slot.lens ? ` --lens ${slot.lens}` : '';

  let args: string[];
  let prompt: string;
  let resumed: string | undefined;
  if (recheck) {
    const prev = previousRun(run, slot);
    if (!prev?.sessionId)
      throw new UserError(
        `No earlier tracetoon review run pass${slot.lens ? ` for lens ${slot.lens}` : ''} to recheck: run tracetoon review run --run ${run.id}${lensFlag} first.`,
      );
    resumed = prev.sessionId;
    const before = existsSync(join(run.dir, reviewedBodyFile(suffix)))
      ? readFileSync(join(run.dir, reviewedBodyFile(suffix)), 'utf8')
      : undefined;
    const changed =
      before === undefined
        ? [
            '(The reviewed body was not stored; the whole current body follows.)',
            ...input.body.split(/\r?\n/).map((l, i) => `  body:${i + 1} | ${l}`),
          ]
        : changedLines(before, input.body).filter((l) => !/\| <!-- tracetoon:/.test(l));
    const contested =
      planRecheck(plan) === 'contested' ? contestedFindings(prev, input.body) : [];
    prompt = [
      '# Confirmation round',
      '',
      'The author applied fixes after your review. Body lines that changed (`+ body:N` is the line in the current body; `- (removed)` lines are gone):',
      '',
      ...(changed.length ? changed : ['(No body line changed.)']),
      '',
      'Your previous findings:',
      '',
      JSON.stringify({ v: 1, findings: prev.raw.findings }, null, 2),
      ...(contested.length
        ? [
            '',
            'The author kept these flagged sentences and rejects your findings on them. Check each against the lines it cites and keep it (with your evidence) or withdraw it:',
            '',
            ...contested.map((f) => `- ${f.verdict}: "${(f.quote ?? '').trim()}"`),
          ]
        : []),
      ...(note?.trim()
        ? ['', "The author's notes on rejected findings:", '', note.trim()]
        : []),
      '',
      'Update them in one turn: drop findings the changes fixed, keep or reword the ones that still hold (quote the current body text), and add any new problem the changed lines introduce. Reply with ONLY the updated findings JSON object in the same shape as before (no prose, no code fence, no files, no commands).',
    ].join('\n');
    args = ['exec', 'resume', ...pinned, resumed, '-'];
  } else {
    const { packet } = writeLeanPacket(
      run,
      slot.lens,
      !slot.lens && suffix ? `review-packet${suffix}.md` : undefined,
    );
    prompt = [
      packet.text.trimEnd(),
      '',
      '---',
      '',
      referenceText(slot.lens).trimEnd(),
      '',
      RUN_OVERRIDE,
      '',
    ].join('\n');
    args = ['exec', '--sandbox', 'read-only', ...pinned, '-C', run.dir, '-'];
  }

  if (s.runner === 'claude-print') {
    if (recheck)
      throw new UserError(
        'A recheck resumes the reviewer session, which the Claude Code runner does not do; this plan should use Review recheck: none.',
      );
    // A fresh print-mode session with no tools: the packet is the whole input.
    args = [
      '-p',
      '--model',
      model,
      ...(effort ? ['--effort', effort] : []),
      '--tools',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      emptyMcpConfig(run.dir),
      '--output-format',
      'json',
    ];
  }
  const res = await runCli(
    s.bin,
    args,
    run.dir,
    timeoutMs(),
    prompt,
    s.runner === 'claude-print' ? claudeChildEnv() : undefined,
  );
  const claude = s.runner === 'claude-print' ? claudeResult(res.stdout) : undefined;
  const events = claude ? [] : parseEvents(res.stdout);
  const lastErr = () =>
    res.stderr.trim().split('\n').filter(Boolean).pop()?.slice(0, 300) ?? '';
  const label = claude ? 'claude -p' : 'codex exec';
  if (res.code !== 0 || claude?.isError)
    throw new UserError(
      `${label} ${res.code === null ? 'timed out or was killed' : res.code !== 0 ? `exited ${res.code}` : 'reported an error'}${lastErr() ? `: ${lastErr()}` : ''}. Nothing was imported.`,
    );
  const sessionId = claude ? claude.sessionId : (resumed ?? sessionIdFromEvents(events));
  if (!sessionId)
    throw new UserError(`${label} reported no session id. Nothing was imported.`);
  const reply = claude
    ? claude.result
    : (existsSync(outPath) ? readFileSync(outPath, 'utf8') : '').trim() ||
      lastAgentMessage(events) ||
      '';
  let raw: unknown;
  try {
    if (!reply) throw new Error('the reviewer gave no reply');
    raw = extractJson(reply);
  } catch (e) {
    throw new UserError(
      `The reviewer's reply could not be read as findings JSON (${(e as Error).message}). Nothing was imported.`,
    );
  }
  // Everything from here to the return is synchronous, so passes running in
  // parallel import one at a time and never interleave review-passes.json.
  const verified = claude
    ? { model: claude.model, rollout: undefined as string | undefined }
    : verifiedSessionModel(sessionId);
  const obj = rec(raw);
  const cold = rec(obj.coldRead);
  const findings = {
    v: 1,
    reviewer: { agentId: sessionId, model },
    ...(str(cold.change) || str(cold.start) ? { coldRead: cold } : {}),
    findings: obj.findings,
  };
  assertExpectedReviewInput(run, input);
  const findingsPath = join(run.dir, slotFindingsFile(slot));
  const previousFile = existsSync(findingsPath)
    ? readFileSync(findingsPath, 'utf8')
    : undefined;
  writeFileSync(findingsPath, JSON.stringify(findings, null, 2) + '\n', 'utf8');
  let result: ReturnType<typeof importLeanReview>;
  try {
    result = importLeanReview(run, root, {
      expectedInput: input,
      findings: findingsPath,
      agentId: sessionId,
      reviewerModel: model,
      ...(effort ? { reviewerEffort: effort } : {}),
      ...(slot.lens ? { lens: slot.lens } : {}),
      provenance: {
        source: 'tracetoon-run',
        runner: s.runner,
        sessionId,
        verifiedModel: verified.model,
        bodySha256: sha256(input.body),
        slot: slot.slot,
      },
    });
  } catch (e) {
    // Leave the run as it was: nothing imported.
    if (previousFile === undefined) unlinkSync(findingsPath);
    else writeFileSync(findingsPath, previousFile, 'utf8');
    throw e;
  }
  writeFileSync(join(run.dir, reviewedBodyFile(suffix)), input.body, 'utf8');
  const warnings = [...result.warnings];
  if (verified.model !== codexModel)
    warnings.unshift(
      claude
        ? `Claude Code reported ${verified.model ? `model ${verified.model}` : 'no model'}, not ${codexModel}: publish refuses this pass.`
        : verified.model
          ? `The session's rollout says it ran on ${verified.model}, not ${codexModel}: publish refuses this pass.`
          : `No rollout for session ${sessionId} under ${join(codexHome(), 'sessions')} shows its model: the model is unverified${plan?.runner === 'tracetoon' ? ' and publish refuses this pass' : ''}.`,
    );
  return {
    slot,
    result,
    pass: result.pass as ReviewPass,
    sessionId,
    verifiedModel: verified.model,
    rollout: verified.rollout ?? null,
    findingsPath,
    warnings,
  };
}

/** The single-pass next step, by the plan's `Review recheck:` setting. */
function singleNext(
  run: Run,
  plan: ReviewPlan | undefined,
  slot: Slot,
  findings: number,
) {
  const recheck = `tracetoon review run --run ${run.id}${slot.lens ? ` --lens ${slot.lens}` : ''} --recheck`;
  const apply = `check each finding against the patch and apply the valid ones to body.md, tracetoon render --json --run ${run.id}`;
  if (!findings) return `tracetoon render --json --run ${run.id}`;
  switch (planRecheck(plan)) {
    case 'none':
      return `${apply}, then tracetoon review import --run ${run.id} --rebind (no reviewer recheck)`;
    case 'contested':
      return `${apply}, then ${recheck} only if you rejected a finding, else tracetoon review import --run ${run.id} --rebind`;
    default:
      return `${apply}, then ${recheck} once`;
  }
}

export async function reviewRunCmd(cwd: string, opts: ReviewRunOptions): Promise<void> {
  if (opts.all) return reviewRunAll(cwd, opts);
  let lens: ReviewLens | undefined;
  try {
    lens = parseLens(opts.lens);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  const s = setup(cwd, opts);
  const { run, plan } = s;
  // General passes run alongside lenses when the plan asks for more passes than lenses.
  if (plan?.lenses.length && !lens && requiredPasses(plan) <= plan.lenses.length)
    throw new UserError(
      `This run's review plan has lenses ${plan.lenses.join(', ')}: run each with --lens <${plan.lenses.join('|')}>, or all at once with --all.`,
    );
  if (lens && plan?.lenses.length && !plan.lenses.includes(lens))
    throw new UserError(
      `Lens ${lens} is not in this run's review plan (lenses ${plan.lenses.join(', ')}).`,
    );
  const slot: Slot = lens ? { slot: lens, lens } : { slot: 'general' };
  const o = await runPass(s, slot, !!opts.recheck, opts.note);
  const pass = o.pass;
  const next = opts.recheck
    ? `tracetoon finish --run ${run.id} (it says when to publish)`
    : singleNext(run, plan, slot, pass.findings);
  emit(
    opts,
    {
      ...o.result,
      warnings: o.warnings,
      sessionId: o.sessionId,
      model: s.codexModel,
      verifiedModel: o.verifiedModel,
      rollout: o.rollout,
      findingsPath: o.findingsPath,
      next,
    },
    () =>
      [
        `${opts.recheck ? 'Rechecked' : 'Reviewed'} with ${s.runner === 'claude-print' ? 'claude -p' : 'codex exec'} on ${s.codexModel}${s.effort ? ` (effort ${s.effort})` : ''}: session ${o.sessionId}, ${pass.findings} finding(s) (pass ${pass.pass}${lens ? `, lens ${lens}` : ''}).`,
        `Verified model (rollout): ${o.verifiedModel ?? 'not found'}.`,
        `Wrote ${o.findingsPath} and ${o.result.path}.`,
        ...compactWarnings(o.warnings),
        planText(plan, o.result.planMissing),
        `Next: ${next}`,
      ]
        .filter(Boolean)
        .join('\n'),
  );
}

function planText(plan: ReviewPlan | undefined, missing: string[]): string {
  if (!planEnforced(plan)) return '';
  return missing.length
    ? `Review plan (${planSummary(plan)}) still needs:\n${missing.map((m) => `  - ${m}`).join('\n')}`
    : `Review plan (${planSummary(plan)}): met.`;
}

/**
 * `review run --all`: every pass the plan requires, concurrently; each is
 * imported as a single `review run` imports it, then one merged list is
 * written. Passes already imported for the current body on the verified model
 * are kept (unless --fresh), so rerunning after a partial failure runs only
 * the failed ones. With --recheck: every Tracetoon-run pass is resumed once,
 * or with `Review recheck: contested.` only those with rejected findings.
 */
async function reviewRunAll(cwd: string, opts: ReviewRunOptions): Promise<void> {
  if (opts.lens)
    throw new UserError('--all runs every lens in the plan; leave --lens out.');
  const s = setup(cwd, opts);
  const { run, plan, input, codexModel } = s;
  const bodyHash = sha256(input.body);
  const stored = loadPasses(run).filter(
    (p) => p.contextEvidenceSha256 === input.contextEvidenceSha256,
  );
  const slots = planSlots(plan);
  const skipped: { slot: string; label: string; reason: string }[] = [];
  let todo: Slot[];
  if (opts.recheck) {
    todo = [];
    for (const slot of slots) {
      const prev = previousRun(run, slot);
      if (!prev) {
        skipped.push({
          slot: slot.slot,
          label: slotLabel(slot),
          reason: 'no earlier pass',
        });
        continue;
      }
      if (
        planRecheck(plan) === 'contested' &&
        !contestedFindings(prev, input.body).length
      ) {
        skipped.push({
          slot: slot.slot,
          label: slotLabel(slot),
          reason: 'no rejected finding',
        });
        continue;
      }
      todo.push(slot);
    }
  } else {
    todo = slots.filter((slot) => {
      const done =
        !opts.fresh &&
        stored.some(
          (p) =>
            p.source === 'tracetoon-run' &&
            slotOf(p) === slot.slot &&
            p.lens === slot.lens &&
            p.bodySha256 === bodyHash &&
            p.verifiedModel === codexModel,
        );
      if (done)
        skipped.push({
          slot: slot.slot,
          label: slotLabel(slot),
          reason: 'already imported for this body',
        });
      return !done;
    });
  }
  const settled = await Promise.allSettled(
    todo.map((slot) => runPass(s, slot, !!opts.recheck, opts.note)),
  );
  assertExpectedReviewInput(run, input);
  const ran: PassOutcome[] = [];
  const failed: ReturnType<typeof reviewPassFailure>[] = [];
  settled.forEach((r, i) => {
    const slot = todo[i]!;
    if (r.status === 'fulfilled') ran.push(r.value);
    else failed.push(reviewPassFailure(slot.slot, slotLabel(slot), r.reason));
  });
  const passes = loadPasses(run).filter(
    (p) => p.contextEvidenceSha256 === input.contextEvidenceSha256,
  );
  const merged = passes.length ? writeMergedList(run) : undefined;
  const missing = planMissing(
    plan,
    passes.map(({ raw: _raw, ...p }) => p),
  );
  const rerun = `tracetoon review run --all${opts.recheck ? ' --recheck' : ''} --run ${run.id}`;
  const next = failed.length
    ? `${rerun} (reruns only the failed pass(es): ${failed.map((f) => f.label).join(', ')})`
    : opts.recheck
      ? `tracetoon finish --run ${run.id} (it says when to publish)`
      : recheckNext(run, plan, merged?.items ?? []);
  const error = failed.length
    ? `${failed.length} of ${todo.length} reviewer pass(es) failed (${failed.map((f) => `${f.label}: ${f.text}`).join('; ')}). Rerun: ${rerun}`
    : undefined;
  emit(
    opts,
    {
      ...(error ? { error } : {}),
      run: run.id,
      model: codexModel,
      ran: ran.map((o) => ({
        slot: o.slot.slot,
        label: slotLabel(o.slot),
        ...o.pass,
        rollout: o.rollout,
        findingsPath: o.findingsPath,
        warnings: o.warnings,
      })),
      skipped,
      failed,
      ...(failed.length ? { rerun } : {}),
      ...(merged
        ? {
            mergedPath: merged.path,
            merged: {
              items: merged.items,
              deferred: merged.deferred,
              total: merged.total,
              duplicates: merged.duplicates,
              dropped: merged.dropped,
              fixed: merged.fixed,
              passes: merged.passes,
            },
          }
        : {}),
      planMissing: missing,
      next,
    },
    () =>
      [
        `${opts.recheck ? 'Rechecked' : 'Reviewed'} ${ran.length} pass(es) in parallel with ${s.runner === 'claude-print' ? 'claude -p' : 'codex exec'} on ${codexModel}${s.effort ? ` (effort ${s.effort})` : ''}: ${ran.map((o) => `${slotLabel(o.slot)} (pass ${o.pass.pass}, ${o.pass.findings} finding(s))`).join(', ') || 'none'}.`,
        skipped.length
          ? `Skipped: ${skipped.map((k) => `${k.label} (${k.reason})`).join(', ')}.`
          : '',
        ...compactWarnings(
          ran.flatMap((o) => o.warnings.map((w) => `(${slotLabel(o.slot)}) ${w}`)),
        ),
        ...failed.map((f) => `FAILED ${f.label}: ${f.text}`),
        failed.length ? `Rerun the failed pass(es): ${rerun}` : '',
        merged ? `\n${merged.text.trimEnd()}\n\nWrote ${merged.path}.` : '',
        planText(plan, missing),
        `Next: ${next}`,
      ]
        .filter(Boolean)
        .join('\n'),
  );
  if (failed.length) process.exitCode = 1;
}
