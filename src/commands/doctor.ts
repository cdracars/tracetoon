import { loadGenreCatalog } from '../comic/genre/load.ts';
import { genreById } from '../comic/genres.ts';
import { unknownGenres } from './genre.ts';
import { existsSync, readFileSync } from 'node:fs';
import { graphEngineAvailable } from '../graph/engine.ts';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { hostHome } from '@showtail/agent-traces/paths/hostHome';
import { hookStatus } from '../hook/install.ts';
import { switchState } from '../hook/switches.ts';
import { ADAPTERS, INTEGRATIONS, PLANNED } from '../integrations/registry.ts';
import { gh, git, run } from '../util/exec.ts';
import { TOOL_VERSION, BUILD_INFO, FROM_SOURCE } from '../version.ts';
import { loadConfig, userConfigPath } from '../config.ts';
import { hostAgent } from '../util/host.ts';
import { userCommand } from '../util/userCommand.ts';
import { readLocal } from '../util/localJson.ts';
import { skillInstalls } from '../contribution/skillInstalls.ts';
import { skillDir } from '../contribution/skillSettings.ts';
import { readState } from '../update/state.ts';
import { compareVersions } from '../update/version.ts';
import { emit, type OutOpts } from './output.ts';
import { nextStep, routeStatuses } from '../comic/routes.ts';
import { resolveTarget, targetLine, type Target } from '../github/target.ts';

import type { TraceAdapter } from '../trace/types.ts';
import { collectionFailure, collectionIOError } from '../trace/collection.ts';

/** A failing store must not discard diagnostics for other adapters. */
export function adapterStatus(a: TraceAdapter) {
  let home: string | undefined;
  let sessions: number | undefined;
  let unreadable: string | undefined;
  try {
    home = a.home();
    sessions = home ? a.count() : undefined;
    unreadable = home ? a.problem?.() : undefined;
  } catch (e) {
    const failure = collectionFailure(e)
      ? e
      : collectionIOError('COLLECTION_METADATA_FAILED', 'collection.doctor', e);
    unreadable = failure.message;
  }
  return {
    id: a.id,
    label: a.label,
    supported: true,
    found: !!home,
    sessions,
    ...(unreadable ? { unreadable } : {}),
  };
}

/**
 * Whether the signed-in gh account can push to this repo, so a 403 shows up
 * before any work instead of at publish. Undefined when it can't be told.
 */
export function pushAccess(
  cwd: string,
  repo?: string,
): { repo: string; account?: string; canPush: boolean } | undefined {
  const view = gh(cwd, [
    'repo',
    'view',
    ...(repo ? [repo] : []),
    '--json',
    'nameWithOwner,viewerPermission',
  ]);
  if (!view.ok) return undefined;
  try {
    const { nameWithOwner, viewerPermission } = JSON.parse(view.stdout) as {
      nameWithOwner?: string;
      viewerPermission?: string;
    };
    if (!nameWithOwner || !viewerPermission) return undefined;
    const who = gh(cwd, ['api', 'user', '--jq', '.login']);
    return {
      repo: nameWithOwner,
      account: who.ok ? who.stdout.trim() || undefined : undefined,
      canPush: ['ADMIN', 'MAINTAIN', 'WRITE'].includes(viewerPermission.toUpperCase()),
    };
  } catch {
    return undefined;
  }
}

function version(out: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(out)?.[1];
}

function atLeast(v: string | undefined, min: string): boolean {
  if (!v) return false;
  const a = v.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/**
 * Tool calls an adapter must have converted before silence means anything. Below
 * this, a corpus of short or read-only sessions says nothing either way.
 */
export const DRIFT_MIN_TOOL_CALLS = 10;

/**
 * Whether an adapter stopped turning tool use into evidence.
 *
 * Both kinds must be missing, not either: a session that only ran tests makes no
 * edits, and one that only wrote files runs no commands. Requiring both to be
 * zero, over a corpus rather than a single session, is what separates a reader
 * that broke from a user who happened to be reading code.
 */
export function readerLostEvidence(p: {
  toolCalls: number;
  edits: number;
  commands: number;
}): boolean {
  return p.toolCalls >= DRIFT_MIN_TOOL_CALLS && !p.edits && !p.commands;
}

export interface ProbeResult {
  /** Record types this adapter did not recognize, with counts. */
  unknownTypes: Record<string, number>;
  /** Tool calls the adapter walked past across the sampled sessions. */
  toolCalls: number;
  edits: number;
  commands: number;
  /** Names of tool calls no branch converted. Diagnostic; see drift below. */
  unknownTools: Record<string, number>;
  /**
   * The adapter saw real tool use and turned none of it into evidence. A host
   * renaming a tool looks exactly like this, and unlike a list of known names it
   * cannot go stale as hosts add tools.
   */
  drift: boolean;
}

/** What each agent's most recent sessions say about the reader: early warning of format changes. */
function probe(limit = 15): Record<string, ProbeResult> {
  const out: Record<string, ProbeResult> = {};
  for (const a of ADAPTERS) {
    if (!a.home()) continue;
    const refs = a
      .discover({ roots: [], sinceMs: 0, all: true })
      .sort((x, y) => y.mtimeMs - x.mtimeMs)
      .slice(0, limit);
    const r: ProbeResult = {
      unknownTypes: {},
      toolCalls: 0,
      edits: 0,
      commands: 0,
      unknownTools: {},
      drift: false,
    };
    for (const ref of refs) {
      const s = a.read(ref);
      for (const [k, v] of Object.entries(s.unknownTypes))
        r.unknownTypes[k] = (r.unknownTypes[k] ?? 0) + v;
      for (const [k, v] of Object.entries(s.unknownTools ?? {}))
        r.unknownTools[k] = (r.unknownTools[k] ?? 0) + v;
      r.toolCalls += s.toolCalls ?? 0;
      for (const rec of s.records) {
        if (rec.kind === 'edit') r.edits++;
        else if (rec.kind === 'command') r.commands++;
      }
    }
    r.drift = readerLostEvidence(r);
    out[a.id] = r;
  }
  return out;
}

/** How Tracetoon is running: the prebuilt binary, or the bundle under bun or node. */
export function describeRuntime(
  execPath = process.execPath,
  bunVersion: string | null = (globalThis as { Bun?: { version: string } }).Bun
    ?.version ?? null,
): string {
  // The installed binary (bin/tracetoon[.exe]) or a release binary (tracetoon-<os>-<arch>).
  if (/[\\/]tracetoon(-[a-z]+-[a-z0-9]+)?(\.exe)?$/i.test(execPath))
    return 'prebuilt binary';
  return bunVersion ? `bun ${bunVersion}` : `node ${process.version}`;
}

export { skillInstalls };

/** Pinned or listed genres awaiting conversion, and listed ids that name no genre here. */
export function genreRotationReport(root?: string): {
  backlog: string[];
  unknown: string[];
} {
  const config = loadConfig(root);
  const catalog = loadGenreCatalog(root).genres;
  const named = [
    ...(config.genre && config.genre !== 'auto' ? [config.genre] : []),
    ...config.genres,
  ];
  const backlog = [
    ...new Set(
      named.flatMap((n) => {
        const g = genreById(n, catalog);
        return g?.status === 'backlog' ? [g.id] : [];
      }),
    ),
  ];
  return { backlog, unknown: unknownGenres(config.genres, catalog) };
}

export interface DoctorCheck {
  /** Stable id agents can branch on. */
  id: string;
  ok: boolean;
  /** error: publishing can't work until it's fixed; warn: something is missing; info: worth knowing. */
  severity: 'error' | 'warn' | 'info';
  message: string;
  /** The exact command (or action) that fixes it. */
  fix?: string;
  /** Only the user can do the fix (sign in, install, permission, or a choice that is theirs). */
  humanRequired: boolean;
}

/** Exit code of `doctor --strict` (without --probe) when a required check fails. */
export const DOCTOR_STRICT_EXIT = 6;

/** Everything doctor finds, without printing it. */
export function doctorReport(cwd: string, opts: { probe?: boolean } = {}) {
  const runtime = describeRuntime();
  const hooks = hookStatus().filter((h) => h.present);
  // A plugin's hooks run the runtime the plugin pins (npx), not a command to probe.
  const hookRuntimes = hooks
    .filter((h) => !h.command?.startsWith('plugin:'))
    .map((h) => {
      const prefix = h.command?.split(/\s+hook pre-pr\b/)[0];
      const argv = prefix
        ?.match(/"[^"]*"|'[^']*'|[^\s]+/g)
        ?.map((s) => s.replace(/^["']|["']$/g, ''));
      const result = argv?.length
        ? run(argv[0]!, [...argv.slice(1), 'build-info', '--json'], { timeoutMs: 2000 })
        : undefined;
      let build: typeof BUILD_INFO | null = null;
      try {
        if (result?.ok) build = JSON.parse(result.stdout);
      } catch {
        /* legacy runtime */
      }
      return {
        agent: h.agent,
        command: h.command ?? null,
        build,
        matchesRuntime: build?.buildId === BUILD_INFO.buildId,
      };
    });
  const installs = skillInstalls();
  const gitV = version(git(cwd, ['--version']).stdout);
  const ghOut = gh(cwd, ['--version']);
  const ghV = ghOut.ok ? version(ghOut.stdout) : undefined;
  const ghAuth = ghV ? gh(cwd, ['auth', 'status']).ok : false;
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  const target: Target | undefined = top.ok && ghAuth ? resolveTarget(cwd) : undefined;
  const agents = ADAPTERS.map(adapterStatus);
  const planned = PLANNED.map((p) => ({
    id: p.id,
    label: p.label,
    supported: false,
    found:
      existsSync(hostHome(p.envVar, p.dir)) ||
      existsSync(join(hostHome(p.envVar, p.dir), 'sessions')),
  }));
  const cfg = loadConfig();
  const known = readState();
  const update = {
    autoUpdate: cfg.autoUpdate,
    channel: cfg.updateChannel,
    latest: known.latest ?? null,
    checkedAt: known.checkedAt ?? null,
    available:
      !!known.latest &&
      known.channel === cfg.updateChannel &&
      compareVersions(known.latest, TOOL_VERSION) > 0,
  };
  const report = {
    tool: `tracetoon ${TOOL_VERSION}`,
    update,
    runtime,
    runtimeInfo: {
      ...BUILD_INFO,
      executable: process.execPath,
      entrypoint: process.argv[1] ?? null,
      launcher: process.env.TRACETOON_LAUNCHER ?? null,
    },
    hookRuntimes,
    lastHookError:
      readLocal(join(dirname(userConfigPath()), 'last-hook-error.json')) ?? null,
    observedHooks: readLocal(join(dirname(userConfigPath()), 'hook-health.json')) ?? {},
    git: gitV ?? null,
    gh: ghV ?? null,
    ghAuthenticated: ghAuth,
    ghAttach: atLeast(ghV, '2.99.0'),
    repo: top.ok ? top.stdout.trim() : null,
    agents: [...agents, ...planned],
    skillFiles: (() => {
      const dir = skillDir();
      return !!dir && existsSync(join(dir, 'SKILL.md'));
    })(),
    installs,
    plugins: INTEGRATIONS.filter((i) => i.plugin?.(homedir(), process.env)).map(
      (i) => i.label,
    ),
    switch: switchState(cwd),
    prHook: hooks,
    ...(opts.probe ? { unknownRecordTypes: probe() } : {}),
    imageProviders: routeStatuses(top.ok ? top.stdout.trim() : undefined),
    // The branch is pushed to origin; the PR is opened in the target repo.
    target: target ?? null,
    push:
      top.ok && ghAuth ? (pushAccess(cwd, target?.origin ?? target?.repo) ?? null) : null,
    evidenceGraph: graphEngineAvailable(),
    genreRotation: genreRotationReport(top.ok ? top.stdout.trim() : undefined),
    invalidGenres: loadGenreCatalog(top.ok ? top.stdout.trim() : undefined)
      .files.filter((f) => !f.genre)
      .map((f) => ({
        path: f.path,
        problems: f.problems
          .filter((p) => p.severity !== 'warning')
          .map((p) => `${p.where}: ${p.problem}`),
      })),
  };
  const comics = nextStep(
    report.imageProviders,
    loadConfig(report.repo ?? undefined).comic,
  );
  const checks = doctorChecks(report, installs, hookRuntimes);
  return {
    ok: checks.every((c) => c.ok || c.severity !== 'error'),
    checks,
    ...report,
    comics,
  };
}

type Found = {
  agents: { label: string; unreadable?: string }[];
  /** A skill folder (SKILL.md, references) matches this runtime. */
  skillFiles: boolean;
  git: string | null;
  gh: string | null;
  ghAuthenticated: boolean;
  repo: string | null;
  push: { canPush: boolean } | null;
  prHook: { label: string; installed: boolean; problem?: string }[];
  /** Hosts whose Tracetoon plugin is enabled (it brings the skill and hooks). */
  plugins: string[];
  update: { available: boolean; latest: string | null };
  evidenceGraph: { ok: boolean; reason?: string };
  unknownRecordTypes?: Record<string, ProbeResult>;
  /** Genre files that were skipped because they have errors. */
  invalidGenres?: { path: string; problems: string[] }[];
  /** The genre rotation's settings that need a word: a pinned or listed backlog genre, unknown ids. */
  genreRotation?: { backlog: string[]; unknown: string[] };
};

/** The pass/fail list agents read from `doctor --json`, built from what doctor found. Exported for tests. */
export function doctorChecks(
  report: Found,
  installs: ReturnType<typeof skillInstalls>,
  hookRuntimes: { agent: string; matchesRuntime: boolean }[],
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const add = (c: Omit<DoctorCheck, 'humanRequired'> & { humanRequired?: boolean }) =>
    checks.push({ ...c, humanRequired: c.humanRequired ?? false });
  add({
    id: 'git',
    ok: !!report.git,
    severity: 'error',
    message: report.git ? `git ${report.git}` : 'git is not installed',
    ...(report.git
      ? {}
      : { fix: 'Install git: https://git-scm.com', humanRequired: true }),
  });
  add({
    id: 'gh',
    ok: !!report.gh,
    severity: 'error',
    message: report.gh
      ? `GitHub CLI ${report.gh}`
      : 'The GitHub CLI (gh) is not installed; publishing needs it',
    ...(report.gh
      ? {}
      : { fix: 'Install the GitHub CLI: https://cli.github.com', humanRequired: true }),
  });
  if (report.gh)
    add({
      id: 'gh-auth',
      ok: report.ghAuthenticated,
      severity: 'error',
      message: report.ghAuthenticated ? 'gh is signed in' : 'gh is not signed in',
      ...(report.ghAuthenticated ? {} : { fix: 'gh auth login', humanRequired: true }),
    });
  add({
    id: 'repo',
    ok: !!report.repo,
    severity: 'warn',
    message: report.repo ? 'inside a git repository' : 'not inside a git repository',
    ...(report.repo ? {} : { fix: 'cd into the repository, then rerun' }),
  });
  if (report.push)
    add({
      id: 'push-access',
      ok: report.push.canPush,
      severity: 'error',
      message: report.push.canPush
        ? 'the signed-in gh account can push to the target repository'
        : "the signed-in gh account can't push to the target repository",
      ...(report.push.canPush
        ? {}
        : { fix: 'gh auth switch (or push to a fork)', humanRequired: true }),
    });
  const stale = FROM_SOURCE ? [] : installs.filter((i) => !i.matchesRuntime);
  const plugins = report.plugins;
  const viaPlugin = plugins.length
    ? `the Tracetoon plugin brings the skill for ${plugins.join(', ')}`
    : '';
  add({
    id: 'skill-installed',
    ok: (installs.length > 0 || plugins.length > 0) && !stale.length,
    severity: 'warn',
    message: !installs.length
      ? viaPlugin || 'the skill is not installed for any agent'
      : stale.length
        ? `the skill for ${stale.map((i) => i.agent).join(', ')} is from a different build`
        : [
            `the skill is installed for ${installs.map((i) => i.agent).join(', ')}`,
            viaPlugin,
          ]
            .filter(Boolean)
            .join('; '),
    ...(!installs.length && !plugins.length
      ? { fix: 'tracetoon setup' }
      : stale.length
        ? { fix: 'tracetoon update', humanRequired: true }
        : {}),
  });
  if (!report.skillFiles)
    add({
      id: 'skill-files',
      ok: false,
      severity: 'warn',
      message:
        'No Tracetoon skill folder matches this runtime, so reviewer instructions and SKILL.md settings are missing',
      fix: 'tracetoon setup',
    });
  const unreadable = report.agents.filter((a) => a.unreadable);
  if (unreadable.length)
    add({
      id: 'agent-logs',
      ok: false,
      severity: 'warn',
      message: `could not read the session logs of ${unreadable
        .map((a) => `${a.label} (${a.unreadable})`)
        .join(', ')}; their sessions are left out`,
      fix: unreadable
        .map((a) => `close and reopen ${a.label}, or check the file's permissions`)
        .join('; '),
    });
  const missing = report.prHook.filter((h) => !h.installed || h.problem);
  add({
    id: 'pr-hook',
    ok: !missing.length,
    severity: report.prHook.length ? 'warn' : 'info',
    message: !report.prHook.length
      ? 'no agent with a PR hook was found'
      : missing.length
        ? `the PR hook is missing or inactive for ${missing.map((h) => h.label).join(', ')}`
        : 'the PR hook is installed',
    ...(missing.length ? { fix: 'tracetoon hook install' } : {}),
  });
  const oldHooks = FROM_SOURCE ? [] : hookRuntimes.filter((h) => !h.matchesRuntime);
  if (oldHooks.length)
    add({
      id: 'hook-runtime',
      ok: false,
      severity: 'warn',
      message: `the hook runtime for ${oldHooks.map((h) => h.agent).join(', ')} differs from this one`,
      fix: 'tracetoon update',
      humanRequired: true,
    });
  // Claude Code asks before a command it doesn't know; the user can allow this one.
  // Information only: Tracetoon never writes permission rules, and says so.
  if (hostAgent() === 'claude')
    add({
      id: 'review-permission',
      ok: true,
      severity: 'info',
      message:
        "Claude Code may ask you before `tracetoon review run` starts the reviewers. Tracetoon doesn't add or change permission rules in Claude Code's settings, and nothing here has been changed.",
      fix: `Only if you want to stop being asked, and only you can decide that: add "Bash(${userCommand().run} review run:*)" to permissions.allow in your Claude Code settings (.claude/settings.local.json covers just this repository). Match the command to how your agent runs Tracetoon. Tracetoon does not edit that file for you, and neither should your agent.`,
      humanRequired: true,
    });
  add({
    id: 'update',
    ok: !report.update.available,
    severity: 'info',
    message: report.update.available
      ? `update available: ${report.update.latest}`
      : 'no newer release known',
    // Updating is the user's call.
    ...(report.update.available ? { fix: 'tracetoon update', humanRequired: true } : {}),
  });
  add({
    id: 'evidence-graph',
    ok: report.evidenceGraph.ok,
    severity: 'warn',
    message: report.evidenceGraph.ok
      ? 'evidence graph ready'
      : `evidence graph unavailable: ${report.evidenceGraph.reason ?? 'unknown reason'}`,
  });
  const badGenres = report.invalidGenres ?? [];
  add({
    id: 'genres',
    ok: !badGenres.length,
    severity: 'warn',
    message: badGenres.length
      ? `skipped ${badGenres.length} genre file(s) with errors: ${badGenres.map((g) => g.path).join(', ')}`
      : 'genre files ok',
    ...(badGenres.length ? { fix: `tracetoon genre check ${badGenres[0]!.path}` } : {}),
  });
  const rotation = report.genreRotation;
  if (rotation?.unknown.length)
    add({
      id: 'genre-config',
      ok: false,
      severity: 'warn',
      message: `config genres lists ${rotation.unknown.map((u) => `"${u}"`).join(', ')}, not a genre here; those are ignored`,
      fix: 'tracetoon genre list, then tracetoon config set genres <ids>',
    });
  if (rotation?.backlog.length)
    add({
      id: 'genre-backlog',
      ok: true,
      severity: 'info',
      message: `${rotation.backlog.join(', ')} ${rotation.backlog.length === 1 ? 'is a classic genre' : 'are classic genres'} awaiting conversion to a full package; pinned or listed comics still use ${rotation.backlog.length === 1 ? 'it' : 'them'}`,
    });
  if (report.unknownRecordTypes) {
    const entries = Object.entries(report.unknownRecordTypes);
    const unknown = entries.filter(([, p]) => Object.keys(p.unknownTypes).length);
    add({
      id: 'record-types',
      ok: !unknown.length,
      severity: 'warn',
      message: unknown.length
        ? `unknown log record types for ${unknown.map(([a]) => a).join(', ')}`
        : 'all log record types recognized',
    });
    const drifted = entries.filter(([, p]) => p.drift);
    add({
      id: 'reader-evidence',
      ok: !drifted.length,
      severity: 'warn',
      message: drifted.length
        ? `no edits or commands read from recent sessions for ${drifted
            .map(([a]) => a)
            .join(', ')}; the host may have renamed a tool`
        : 'readers turned recent tool use into evidence',
      fix: drifted.length
        ? 'Compare a recent session against the adapter in src/integrations/<host>/trace.ts.'
        : undefined,
    });
  }
  return checks;
}

export function doctor(
  cwd: string,
  opts: OutOpts & { probe?: boolean; strict?: boolean; verbose?: boolean },
): void {
  const full = doctorReport(cwd, opts);
  const { checks: _checks, ok: _ok, comics, ...report } = full;
  const { runtime, installs, hookRuntimes, update } = report;
  const gitV = report.git;
  const ghV = report.gh;
  const ghAuth = report.ghAuthenticated;
  const inRepo = !!report.repo;
  emit(opts, full, () => {
    const yes = (b: boolean) => (b ? 'yes' : 'no');
    // Default: only what the PR workflow acts on (gh, push access, comic
    // setup, problems). --verbose (or --json) has the full report.
    if (!opts.verbose && !report.unknownRecordTypes) {
      const comicMode = loadConfig(report.repo ?? undefined).comic;
      const problems = [
        // A source checkout has no build of its own to compare installed skills with.
        ...installs
          .filter((i) => !i.matchesRuntime && !FROM_SOURCE)
          .map(
            (i) =>
              `skill for ${i.agent}: different or unknown build (run tracetoon update to bring runtime and skill together)`,
          ),
        ...report.prHook
          .filter((h) => h.problem)
          .map((h) => `${h.label} PR hook: ${h.problem}`),
        report.evidenceGraph.ok
          ? ''
          : `evidence graph unavailable: ${report.evidenceGraph.reason}`,
        report.skillFiles
          ? ''
          : 'no Tracetoon skill folder matches this runtime (run tracetoon setup)',
        ...report.agents.flatMap((a) =>
          'unreadable' in a && a.unreadable ? [`${a.label} logs: ${a.unreadable}`] : [],
        ),
      ].filter(Boolean);
      return [
        `${report.tool} on ${runtime}; tracetoon here: ${report.switch.enabled ? 'on' : 'off'} (${report.switch.why})`,
        `gh: ${ghV ?? 'not found'}${ghV ? `, signed in: ${yes(ghAuth)}` : ''}; repo: ${report.repo ?? 'not inside a git repository'}`,
        report.push
          ? report.push.canPush
            ? `push: ${report.push.account ?? 'this gh account'} can push to ${report.push.repo}`
            : `push: ${report.push.account ?? 'this gh account'} can't push to ${report.push.repo}. Publishing will fail: switch accounts (gh auth switch), or push to a fork.`
          : '',
        `comic: ${comicMode} (${comics.kind}); next: ${comics.text}`,
        update.available
          ? `update available: ${update.latest} (you have ${TOOL_VERSION}); run: tracetoon update`
          : '',
        ...problems.map((p) => `problem: ${p}`),
        !ghV
          ? 'Install the GitHub CLI (gh) to create or update PRs.'
          : !ghAuth
            ? 'Run `gh auth login` to let Tracetoon post PRs.'
            : '',
        '(details: tracetoon doctor --verbose)',
      ]
        .filter(Boolean)
        .join('\n');
    }
    const lines = [
      `${report.tool} on ${runtime}`,
      `git ${gitV ?? 'not found'} | gh ${ghV ?? 'not found'} (signed in: ${yes(ghAuth)}, --attach: ${yes(report.ghAttach)})`,
      `repo: ${report.repo ?? 'not inside a git repository'}`,
      `evidence graph: ${report.evidenceGraph.ok ? 'ready (Relate, WebAssembly)' : `unavailable: ${report.evidenceGraph.reason}`}`,
      'agents:',
      ...report.agents.map(
        (a) =>
          `  ${a.label.padEnd(14)} ${a.found ? 'logs found' : 'no logs'}${
            'unreadable' in a && a.unreadable
              ? ` (unreadable: ${a.unreadable})`
              : 'sessions' in a && a.sessions !== undefined
                ? ` (${a.sessions} sessions)`
                : ''
          }${a.supported ? '' : ' (support coming soon)'}`,
      ),
    ];
    if (report.unknownRecordTypes) {
      for (const [agent, p] of Object.entries(report.unknownRecordTypes)) {
        const list = Object.entries(p.unknownTypes).map(([k, v]) => `${k} x${v}`);
        lines.push(
          `  ${agent}: ${list.length ? `unknown record types: ${list.join(', ')}` : 'all record types recognized'}`,
        );
        if (p.drift) {
          const suspects = Object.entries(p.unknownTools)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
            .map(([k, v]) => `${k} x${v}`);
          lines.push(
            `  ${agent}: ${p.toolCalls} tool calls but no edits or commands; the host may have renamed a tool` +
              (suspects.length ? ` (unconverted: ${suspects.join(', ')})` : ''),
          );
        }
      }
    }
    lines.push(
      installs.length
        ? 'skill installed for:'
        : 'skill not installed for any agent (run the installer)',
      ...installs.map((i) => {
        // A source checkout has no build of its own to compare installed skills with.
        const stale =
          !i.matchesRuntime && !FROM_SOURCE
            ? ' (different or unknown build: run tracetoon update to bring runtime and skill together)'
            : '';
        return `  ${i.agent.padEnd(14)} ${i.version ?? 'unknown version'}${stale}`;
      }),
      update.available
        ? `update available: ${update.latest} (you have ${TOOL_VERSION}); run: tracetoon update`
        : `updates: ${update.autoUpdate}, ${update.channel} channel${update.checkedAt ? `, last checked ${update.checkedAt.slice(0, 10)}` : ', not checked yet'}`,
      `tracetoon here: ${report.switch.enabled ? 'on' : 'off'} (${report.switch.why})`,
      `PR hook: ${
        report.prHook
          .map(
            (h) => `${h.label} ${h.installed ? (h.problem ? 'inactive' : 'yes') : 'no'}`,
          )
          .join(', ') || 'no agents found'
      }${report.prHook.some((h) => !h.installed) ? ' (add with: tracetoon hook install)' : ''}`,
      ...report.prHook.filter((h) => h.problem).map((h) => `  ${h.label}: ${h.problem}`),
      // From source there is no build to compare the installed hooks with.
      ...hookRuntimes
        .filter((h) => !h.matchesRuntime && !FROM_SOURCE)
        .map(
          (h) =>
            `  ${h.agent} hook runtime differs or predates build identity; run: tracetoon update.`,
        ),
    );
    const found = report.imageProviders.filter((p) => p.available);
    lines.push(
      `comic art: ${
        found
          .map(
            (p) =>
              `${p.id} (${p.ready === 'not ready' ? "can't draw" : p.approved ? 'approved' : 'needs your OK'})`,
          )
          .join(', ') || 'no image route'
      }`,
      `  next: ${comics.text}`,
    );
    if (inRepo && ghAuth) lines.push(targetLine(report.target ?? undefined));
    if (report.push && !report.push.canPush)
      lines.push(
        `push access: ${report.push.account ?? 'this gh account'} can't push to ${report.push.repo}. Publishing will fail: switch accounts (gh auth switch), or push to a fork.`,
      );
    if (!ghV) lines.push('Install the GitHub CLI (gh) to create or update PRs.');
    else if (!ghAuth) lines.push('Run `gh auth login` to let Tracetoon post PRs.');
    // For you, not for your agent to act on: Tracetoon never writes permission rules.
    const permission = full.checks.find((c) => c.id === 'review-permission');
    if (permission)
      lines.push(`note for you: ${permission.message}`, `  ${permission.fix}`);
    return lines.join('\n');
  });
  const unknown = report.unknownRecordTypes ?? {};
  if (opts.probe) {
    if (
      opts.strict &&
      Object.values(unknown).some((p) => Object.keys(p.unknownTypes).length || p.drift)
    )
      process.exitCode = 5;
  } else if (opts.strict && !full.ok) process.exitCode = DOCTOR_STRICT_EXIT;
}
