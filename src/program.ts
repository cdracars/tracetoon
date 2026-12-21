/**
 * The command-line program, built without parsing anything: src/cli.ts runs it,
 * `tracetoon commands` describes it, and scripts/agent-surfaces.ts documents it.
 */
import { homedir } from 'node:os';
import { Command, InvalidArgumentError, type Option } from 'commander';
import {
  genreList,
  loadConfig,
  setUserConfig,
  COMIC_MODES,
  AUTO_UPDATES,
  UPDATE_CHANNELS,
  comicMode,
  DEFAULTS,
  userConfigPath,
  type Config,
} from './config.ts';
import { doctor } from './commands/doctor.ts';
import { guidanceCheckCmd } from './commands/guidance.ts';
import { imagesCmd } from './commands/images.ts';
import {
  genreCheckCmd,
  genreListCmd,
  repoRoot,
  unknownGenres,
} from './commands/genre.ts';
import { genreCatalog } from './comic/genre/load.ts';
import { releaseNotesCmd, releasePrsCmd } from './commands/release.ts';
import { comicGagsCmd } from './commands/comicGags.ts';
import { comicPacketCmd } from './commands/comicPacket.ts';
import { comicRunCmd } from './commands/comicRun.ts';
import {
  contextCmd,
  digestCmd,
  expandCmd,
  scanCmd,
  prepareCmd,
} from './commands/digest.ts';
import { sourceCmd } from './commands/source.ts';
import { queryCmd, ROW_CAP } from './commands/query.ts';
import { emit, UserError } from './commands/output.ts';
import { publishCmd, renderCmd } from './commands/publish.ts';
import { reviewImportCmd, reviewMergeCmd, reviewPacketCmd } from './commands/review.ts';
import { reviewRunCmd } from './commands/reviewRun.ts';
import { finishCmd } from './commands/finish.ts';
import {
  comicArtCmd,
  comicRerollCmd,
  comicCheckCmd,
  comicSkipCmd,
  comicPromptsCmd,
  comicRenderCmd,
  comicLoopRunCmd,
  comicLoopImportRunCmd,
} from './commands/comic.ts';
import { exportCmd } from './commands/export.ts';
import {
  hookInstallCmd,
  hookUninstallCmd,
  setEnabledCmd,
  statusCmd,
} from './commands/switch.ts';
import { runPrHook } from './hook/prHook.ts';
import { HOOK_IDS, INTEGRATIONS, skillTargets } from './integrations/registry.ts';
import { TOOL_VERSION, BUILD_INFO } from './version.ts';
import { taskCmd, checkCmd } from './commands/workflow.ts';
import { runLifecycle, type LifecycleEvent } from './hook/lifecycle.ts';
import { runPluginHook } from './hook/pluginHook.ts';
import { assertRunOwner, findRun } from './run.ts';
import { repository } from './workflow/state.ts';
import { recordTiming } from './workflow/publication.ts';
import { saveProfile } from './util/profile.ts';
import { updateCmd } from './commands/update.ts';
import { setupCmd } from './commands/setup.ts';
import { guideCmd } from './commands/guide.ts';
import { feedbackCmd } from './commands/feedback.ts';
import { serveStdio } from './mcp/server.ts';

export interface ProgramState {
  /** The command being run, for the timing record src/cli.ts writes afterwards. */
  timedAction?: { name: string; run?: string; started: number };
}

/** True when the arguments ask for JSON (before any `--`, which ends Tracetoon's own options). */
export function argvWantsJson(argv: string[]): boolean {
  const end = argv.indexOf('--');
  return (end < 0 ? argv : argv.slice(0, end)).includes('--json');
}

export function buildProgram(cwd: string = process.cwd()): {
  program: Command;
  state: ProgramState;
} {
  const state: ProgramState = {};
  const list = (v: string) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const program = new Command()
    .name('tracetoon')
    .description(
      'Write PR descriptions from the agent session logs already on your machine.',
    )
    .version(TOOL_VERSION)
    .option('--json', 'print machine-readable JSON');
  // Usage errors throw instead of exiting, so src/cli.ts can report them like any other
  // error (JSON under --json, exit 2). Set before any subcommand, which inherit both.
  program.exitOverride();
  program.configureOutput({
    outputError: (text, write) => {
      if (!argvWantsJson(process.argv)) write(text);
    },
  });

  const g = () => program.opts<{ json?: boolean }>();
  program.hook('preAction', (_command, action) => {
    if (
      action.opts().run &&
      ['render', 'publish', 'art', 'reroll', 'prompts'].includes(action.name())
    ) {
      const repo = repository(cwd);
      assertRunOwner(findRun(repo.stateDir, action.opts().run), repo.root, repo.branch);
    }
    state.timedAction = {
      name: action.name(),
      run: action.opts().run,
      started: performance.now(),
    };
  });

  program
    .command('build-info')
    .description('runtime identity and supported workflow capabilities')
    .action(() => emit(g(), BUILD_INFO, () => JSON.stringify(BUILD_INFO)));
  program
    .command('integrations')
    .description('the agents Tracetoon supports, and where each gets the skill')
    .option(
      '--skill-targets',
      'print "<agents>|<skill folder>" for each present agent (used by the installers)',
    )
    .action((o: { skillTargets?: boolean }) => {
      if (o.skillTargets) {
        for (const t of skillTargets())
          process.stdout.write(`${t.labels.join(', ')}|${t.dir}\n`);
        return;
      }
      // A retired host is listed only on machines that still have it.
      const shown = INTEGRATIONS.filter(
        (i) => i.status !== 'legacy' || i.skill?.(homedir(), process.env).present,
      );
      const rows = shown.map((i) => ({
        id: i.id,
        label: i.label,
        status: i.status,
        supportTier: i.supportTier,
        variants: i.variants ?? null,
        logs: i.traces.map((t) => t.id),
        hook: !!i.hook,
        hookVia: i.hookVia ?? null,
        skill: i.skill?.(homedir(), process.env) ?? null,
        limits: i.limits ?? [],
      }));
      emit(g(), rows, () =>
        rows
          .map(
            (r) =>
              `${r.label.padEnd(14)} ${r.supportTier.padEnd(12)} ${r.status.padEnd(10)} logs: ${r.logs.join(', ') || 'none'}; hook: ${r.hook ? 'yes' : r.hookVia ? `via ${r.hookVia}` : 'no'}${r.skill ? `; skill: ${r.skill.dir}${r.skill.present ? '' : ' (agent not found)'}` : ''}${r.limits.map((l) => `\n${' '.repeat(39)}note: ${l}`).join('')}`,
          )
          .join('\n'),
      );
    });
  const task = program
    .command('task')
    .description('register and finish a cohesive local change');
  for (const action of ['begin', 'complete', 'defer', 'block'] as const) {
    task
      .command(action)
      .option('--run <id>', 'resume this task')
      .option('--base <ref>', 'PR base')
      .option('--session <id>', 'actual host session id')
      .option('--transcript <path>', 'active host transcript')
      .option('--reason <text>', 'reason work is unfinished')
      .option('--checks <names>', 'comma-separated applicable check names')
      .option('--no-checks <reason>', 'explain why no local checks apply')
      .action((o) => taskCmd(cwd, action, { ...g(), ...o }));
  }
  program
    .command('check')
    .description('run validation and record exact tested content')
    .requiredOption('--run <id>', 'task run')
    .option('--name <name>', 'check name')
    .option('--cwd <path>', 'directory inside the repository')
    .option('--skip <reason>', 'explicit CI-only or unavailable check')
    .option('--force', 'rerun even if unchanged')
    .option(
      '--timeout <minutes>',
      'stop the check after this long (default 15); a timeout is reported as incomplete, never as failed',
    )
    .option(
      '--progress',
      'echo the first output lines on stderr while it runs (default: quiet until the one-line summary, unless stderr is a terminal; live output is in check-logs/running.log)',
    )
    .option(
      '--input <path>',
      'also fingerprint an ignored generated artifact (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .argument('[command...]', 'program and arguments after --')
    .action((command, o) => checkCmd(cwd, command, { ...g(), ...o }));
  program
    .command('images')
    .description(
      'image routes for comics: which can draw, which are approved, and what to do next',
    )
    .option(
      '--approve <route>',
      'record the user agreed to send comic prompts to this route',
    )
    .option(
      '--test [route]',
      'draw one small test picture (no repo content) with this route',
    )
    .option('--consent', 'with --test: the user agreed to this route')
    .option('--brief', 'one line, for the installers')
    .option(
      '--dismiss',
      "don't ask about image setup again on this machine (asked again only if a working route breaks)",
    )
    .action((o) => imagesCmd({ ...g(), ...o }));

  program
    .command('update')
    .description(
      'check for a newer release and install it in place (skill, runtime, hooks)',
    )
    .option('--check', 'only report whether a newer release exists')
    .option('--exit-code', `with --check: exit 10 when an update is available`)
    .option('--to <version>', 'install this release (also how to roll back)')
    .option(
      '--channel <channel>',
      'stable (releases only) or latest (includes candidates)',
    )
    .option('--quiet', 'print nothing (used by background checks)')
    .option('--auto', 'install in the background, only when autoUpdate is install')
    .action((o) => updateCmd({ ...g(), ...o }));

  program
    .command('doctor')
    .description('check git, gh and which agent logs are on this machine')
    .option('--probe', 'also list record types the log readers do not recognize')
    .option(
      '--strict',
      'exit 6 if a required check fails; with --probe: exit 5 if unknown record types are found',
    )
    .option('--verbose', 'the full report (agents, installs, hooks, image routes)')
    .action((o) => doctor(cwd, { ...g(), ...o }));

  program
    .command('scan')
    .description('list agent sessions that match the current branch, with scores')
    .option('--base <ref>', 'base branch (default: the PR base or the repo default)')
    .option(
      '--session-file <paths...>',
      'read only these Codex JSONL or Zstandard session files; skip store discovery',
    )
    .option('--offline', 'do not ask GitHub for an existing PR')
    .action((o) => scanCmd(cwd, { ...g(), ...o }));

  program
    .command('digest')
    .description('start a run: build the redacted trace digest for this branch')
    .option('--run <id>', 'refresh an existing run, preserving its description and comic')
    .option(
      '--base <ref>',
      'base branch, or <remote>/<branch> for one only another remote has',
    )
    .option('--include <ids>', 'session refs or ids to include', list)
    .option('--exclude <ids>', 'session refs or ids to leave out', list)
    .option('--budget <tokens>', 'approximate token budget', Number)
    .option(
      '--session-file <paths...>',
      'read only these Codex JSONL or Zstandard session files; skip store discovery',
    )
    .option('--offline', 'do not ask GitHub for an existing PR')
    .action((o) => {
      digestCmd(cwd, { ...g(), ...o });
    });

  program
    .command('expand <refs...>')
    .description(
      'print full redacted evidence for a session, S/D/P/R/V fact or commit:<sha>',
    )
    .option('--run <id>', 'run id (default: latest)')
    .action((ref, o) => expandCmd(cwd, ref, { ...g(), ...o }));

  program
    .command('query [words...]')
    .description(
      "ask this run's evidence graph: a named query (brief, outline, why <path|H#>, verified, unverified, unexplained, turn <S#>, stale <R#>, dead-ends, pushback, schema) or --cypher",
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--cypher <query>', 'a read-only Cypher query (MATCH ... RETURN ...)')
    .option('--params <json>', 'parameters for --cypher, as a JSON object')
    .option('--all', `print every row (default: at most ${ROW_CAP} per section)`)
    .option(
      '--layout <layout>',
      'brief only: toon, neighborhood or neighborhood-wide (default: the layout prepare chose for the run)',
    )
    .action((words, o) => queryCmd(cwd, words ?? [], { ...g(), ...o }));

  program
    .command('prepare')
    .description('prepare digest and contribution context from one repository snapshot')
    .option('--run <id>', 'refresh an existing run')
    .option(
      '--base <ref>',
      'base branch, or <remote>/<branch> for one only another remote has',
    )
    .option('--include <ids>', 'session refs or ids to include', list)
    .option('--exclude <ids>', 'session refs or ids to exclude', list)
    .option('--budget <tokens>', 'approximate digest token budget', Number)
    .option(
      '--session-file <paths...>',
      'read only these Codex JSONL or Zstandard session files; skip store discovery',
    )
    .option('--offline', 'disable GitHub lookups and external contributor research')
    .option(
      '--layout <layout>',
      'evidence brief layout for this run: toon (default), neighborhood or neighborhood-wide; later commands use it',
    )
    .option(
      '--kind <kind>',
      'pr (default) or release: a release PR is described from the pull requests it ships since the previous release (tracetoon release prs), not from the session; refreshes keep it',
    )
    .option(
      '--since <ref>',
      'with --kind release: start after this tag or commit instead of the newest version tag',
    )
    .option(
      '--graph-search <mode>',
      'search links in the evidence graph (SKILL "Graph search:"): fulltext (default; bm25 is an alias) or none; refreshes of the run keep it',
    )
    .option(
      '--review-passes <n>',
      'review plan (SKILL "Review passes:"): fresh reviewer passes from distinct reviewer agents that publish requires (default 1)',
    )
    .option(
      '--review-lenses <list>',
      'review plan (SKILL "Review lenses:"): a, b, c or none; one reviewer pass per lens',
    )
    .option(
      '--reviewer-model <name>',
      'review plan (SKILL "Reviewer model:"): every pass must record this model; "same" or omitted for none',
    )
    .option(
      '--reviewer-effort <level>',
      'review plan (SKILL "Reviewer effort:"): low, medium, high, xhigh, max or default; every pass must record it',
    )
    .option(
      '--reviewer-runner <runner>',
      'review plan (SKILL "Reviewer runner:"): agent (the drafter starts the reviewer) or tracetoon (tracetoon review run starts it with the model pinned; publish requires that)',
    )
    .option(
      '--review-recheck <mode>',
      'review plan (SKILL "Review recheck:"): once (each reviewer confirms the correction round), contested (only reviewers whose findings were rejected) or none; publish never requires a recheck',
    )
    .option(
      '--drafter-effort <level>',
      'delegated drafting (SKILL "Drafter effort:"): the drafter agent\'s effort (low, medium, high, xhigh, max) or default',
    )
    .option(
      '--drafter-model <name>',
      'delegated drafting (SKILL "Drafter model:"): a fresh drafter agent on this model drafts from drafter-packet.md while this agent only coordinates; standard = Claude Code sonnet, Codex gpt-6.1-terra; inherit = the session\'s model; main (default) = draft yourself',
    )
    .action((o) => {
      prepareCmd(cwd, { ...g(), ...o });
    });

  program
    .command('source <paths...>')
    .description('snapshot base/head source files and emit immutable review references')
    .option('--run <id>', 'run id (default: latest)')
    .option('--revision <revision>', 'prepared base or head', 'head')
    .action((paths, o) => sourceCmd(cwd, paths, { ...g(), ...o }));

  program
    .command('context')
    .description(
      'prepare contributor research, the submitted diff, template, policy and PR context',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--offline',
      'disable GitHub lookups and require offline contributor research',
    )
    .action((o) => {
      contextCmd(cwd, { ...g(), ...o });
    });

  program
    .command('guidance')
    .description('contributor research handoffs')
    .command('check')
    .description('validate guidance.json citations, discovery chains and local snapshots')
    .option('--run <id>', 'run id (default: latest)')
    .action((o) => guidanceCheckCmd(cwd, { ...g(), ...o }));

  program
    .command('render')
    .description(
      'freeze body.md into the final PR body, scan it, and report the review results',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--allow-findings',
      'post even though the leak scan found something (only when the user says it is fine)',
    )
    .option('--no-comic', 'leave the comic out even if one was rendered')
    .option('--retitle', 'replace a title a person chose (only after the user agrees)')
    .option(
      '--lean',
      'lean brief path: drafted inline from the evidence brief, no separate reviewer needed to publish',
    )
    .option(
      '--check',
      'brief path: check the draft against the evidence brief before the slim review',
    )
    .option(
      '--reviewed',
      'reviewed brief path: drafted inline from the evidence brief, then checked by one slim reviewer (reviewer-notes.md)',
    )
    .option(
      '--verbose',
      'text mode: also print optional author notes and evidence-graph leads',
    )
    .action((o) => {
      o.noComic = o.comic === false;
      renderCmd(cwd, { ...g(), ...o });
    });

  program
    .command('finish')
    .description(
      'after drafting: render (with the brief check), write the review packets or bind the review to the final render, and print the one next step',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--verbose', "also print render's full report")
    .action((o) => finishCmd(cwd, { ...g(), ...o }));

  program
    .command('review-packet')
    .description(
      'write review-packet.md for the lean reviewer: numbered body, brief rows, hunk owners and the diff',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--lean', 'the lean packet (the only one)')
    .option(
      '--lens <a|b|c>',
      'a lens reviewer packet (review-packet-<lens>.md): the lens checklist first, unused brief rows left out',
    )
    .action((o) => reviewPacketCmd(cwd, { ...g(), ...o }));

  const review = program.command('review').description('lean reviewer handoffs');

  review
    .command('run')
    .description(
      "run the lean reviewers on the host's own agent (a toolless claude -p on Claude Code, codex exec on Codex; the review packet is their only input), pinned to the review plan's reviewer model, verify the model each ran on, and import its findings",
    )
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--lens <a|b|c>',
      'run the lens reviewer (review-packet-<lens>.md, reviewer-lens-<lens>.md)',
    )
    .option(
      '--recheck',
      'confirmation round: resume the same reviewer session with the changed body lines and its previous findings',
    )
    .option(
      '--model <name>',
      'reviewer model when the review plan names none (must equal the plan otherwise)',
    )
    .option(
      '--effort <level>',
      'reviewer effort when the review plan names none (must equal the plan otherwise)',
    )
    .option(
      '--all',
      'run every pass the review plan requires (one per lens plus the general passes) in parallel, import each, and write one merged list (review-findings-merged.md); with --recheck, recheck them',
    )
    .option(
      '--fresh',
      'with --all: rerun passes already imported for the current body too',
    )
    .option(
      '--note <text>',
      'with --recheck: your rejections and the diff lines behind them, passed to the reviewer',
    )
    .action(async (o) => reviewRunCmd(cwd, { ...g(), ...o }));

  review
    .command('merge')
    .description(
      'merge the findings of every imported reviewer pass into one deduplicated, ordered list (review-findings-merged.md): every claim finding, then omissions up to 12 lines; omissions over that are listed under "Also reported"',
    )
    .option('--run <id>', 'run id (default: latest)')
    .action((o) => reviewMergeCmd(cwd, { ...g(), ...o }));

  review
    .command('import')
    .description(
      "turn the lean reviewer's review-findings.json into review.json v2 for the current render",
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--findings <path>', 'findings file (default: <run>/review-findings.json)')
    .option('--agent-id <id>', "the reviewer's real host agent id (overrides the file)")
    .option(
      '--reviewer-model <name>',
      'the model the reviewer ran on (SKILL "Reviewer model:" line); recorded as reviewer.model',
    )
    .option(
      '--reviewer-effort <level>',
      'the effort the reviewer ran at (SKILL "Reviewer effort:" line); recorded on the pass',
    )
    .option(
      '--pass <n>',
      "which reviewer pass this is (default: this reviewer's earlier pass with the same lens, else the next)",
    )
    .option(
      '--lens <a|b|c>',
      'the lens this reviewer checked (default findings file: review-findings-<lens>.json)',
    )
    .option(
      '--rebind',
      'rebuild review.json for the current render from the passes already imported (claims whose quote is gone count as fixed)',
    )
    .option('--verbose', 'list every warning, not only those that need an action')
    .action((o) => reviewImportCmd(cwd, { ...g(), ...o }));

  program
    .command('publish')
    .description('create or update the PR with exactly what was rendered')
    .option('--run <id>', 'run id (default: latest)')
    .option('--push', 'push the branch if GitHub does not have the rendered revision')
    .option('--no-push', 'require the rendered revision to already be on the remote')
    .option('--draft', 'open the PR as a draft')
    .option('--hosting <how>', 'where the comic image goes: auto, branch or attach')
    .option(
      '--no-review',
      'publish a checked brief-path draft without the slim review (only when the user asked for the cheapest run; recorded)',
    )
    .option(
      '--accept-open',
      'publish although the last render listed sentences to fix or brief rows to cover (recorded)',
    )
    .option(
      '--dry-run',
      'check everything and print what publishing would do (gh calls, target, title), without pushing or posting',
    )
    .action((o) => publishCmd(cwd, { ...g(), ...o, noReview: o.review === false }));

  const release = program
    .command('release')
    .description("a release's pull requests: what it carries since the previous release");
  release
    .command('prs')
    .description(
      'list the pull requests merged since the previous release tag (or --since), grouped like release notes',
    )
    .option(
      '--since <ref>',
      'start after this tag or commit instead of the newest version tag',
    )
    .option('--to <ref>', 'end at this commit (default HEAD)')
    .option('--offline', 'use commit subjects only; no GitHub calls')
    .action((o) => releasePrsCmd(cwd, { ...g(), ...o }));
  release
    .command('notes')
    .description(
      "release notes from the pull requests a release ships: github (a release body), changelog (an entry) or reason (one paragraph, e.g. release-promotion.json's decision.reason)",
    )
    .option(
      '--run <id>',
      "a release run's PRs (prepare --kind release) instead of the range now",
    )
    .option('--format <format>', 'github (default), changelog or reason')
    .option(
      '--release-version <version>',
      'the version for the changelog heading (default Unreleased)',
    )
    .option(
      '--since <ref>',
      'start after this tag or commit instead of the newest version tag',
    )
    .option('--to <ref>', 'end at this commit (default HEAD)')
    .option('--offline', 'use commit subjects only; no GitHub calls')
    .action((o) => releaseNotesCmd(cwd, { ...g(), ...o }));

  const genre = program
    .command('genre')
    .description(
      'comic genres: the built-in ones plus your own genre files and packages',
    );
  genre
    .command('list')
    .description(
      'list the genres a comic can use here (built-in, user and repo genres) and any genre file or package that was skipped',
    )
    .action(() => genreListCmd(cwd, g()));
  genre
    .command('check <path>')
    .description(
      'check a genre file or package folder before adding it (exit 1 when it has errors)',
    )
    .action((file: string) => genreCheckCmd(cwd, file, g()));

  const comic = program.command('comic').description("make this PR's comic");
  comic
    .command('skip')
    .description(
      'record why this PR has no comic when one was expected (the user declined, or drawing kept failing)',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--reason <text>', "why, in the user's terms (shown after publishing)")
    .option('--mcp', 'recorded by the MCP server, which cannot draw')
    .option(
      '--by <who>',
      'user (the user declined the comic) or agent (default: the agent decided)',
    )
    .action((o) => comicSkipCmd(cwd, { ...g(), ...o }));
  comic
    .command('packet')
    .description(
      "write the comic author's packet (brief, description, genres) and say how to hand it to one fresh subagent with the draw-cartoon skill",
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--genre <id>', 'offer only this genre (an id or a short phrase)')
    .action((o) => comicPacketCmd(cwd, { ...g(), ...o }));
  comic
    .command('gags')
    .description(
      "a brainstorming genre's select step: check the brainstormed gags, write a fresh judge's packet, then pick the best gag",
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--check', 'only check comic-gags.json')
    .option('--file <path>', 'with --check: a gags file outside any run')
    .option('--context <path>', "with --file: the packet's context.json")
    .option(
      '--evidence <paths...>',
      "with --file: the PR's description, brief or diff, to check the anchor's words",
    )
    .action((o) => comicGagsCmd(cwd, { ...g(), ...o }));
  comic
    .command('run')
    .description(
      'the whole comic in one blocking command: a fresh comic author (claude -p under Claude Code, codex exec elsewhere), art, render and the full quality loop with fresh judges Tracetoon starts and verifies; or comic skip with why (prints a COMIC SETUP line when the image route needs the user)',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--model <name>',
      "the author's and judges' model (default: the host's default model, as the subagent flow's 'same model class')",
    )
    .option(
      '--creative',
      'experimental: the loop may also rewrite a flat joke or weak script',
    )
    .action(async (o) => comicRunCmd(cwd, { ...g(), ...o }));
  comic
    .command('check')
    .description('check comic.json before any art is made')
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--file <path>',
      "check this comic.json instead of a run's (no repository needed)",
    )
    .option(
      '--context <path>',
      "with --file: a comic packet's context.json (recent comics, pins)",
    )
    .option(
      '--evidence <paths...>',
      'with --file: the brief or diff, to warn about anchor terms the PR never uses',
    )
    .action((o) => comicCheckCmd(cwd, { ...g(), ...o }));
  comic
    .command('prompts')
    .description("print the page (or panel) prompts for the host agent's own image tool")
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--lettering <how>',
      'model (one whole page, default) or overlay (text-free panels)',
    )
    .action((o) => comicPromptsCmd(cwd, { ...g(), ...o }));
  comic
    .command('art')
    .description(
      'make the comic art with Codex, Antigravity, OpenAI or Gemini, after consent (exit code 5: no approved route)',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option('--provider <name>', 'auto, codex, antigravity, openai or gemini', 'auto')
    .option('--consent', 'the user agreed to send comic prompts to this provider')
    .option('--force', 'redraw panels that already exist')
    .option(
      '--lettering <how>',
      'model (the image model letters the page) or overlay (Tracetoon draws bubbles)',
    )
    .option(
      '--repair <instruction>',
      'edit the current page with this one change instead of redrawing it (from comic loop)',
    )
    .action((o) => comicArtCmd(cwd, { ...g(), ...o }));
  comic
    .command('reroll')
    .description(
      'redraw the page in a different style (or the one given), keeping the story and genre; fresh styles prefer ones that suit the genre',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--style <style>',
      'use this style (an idea id or any description) instead of a fresh one',
    )
    .option('--format <id>', 'also switch to this format')
    .option(
      '--palette <name>',
      'also switch the palette: full-color, bw-accent, duotone, limited',
    )
    .action((o) => comicRerollCmd(cwd, { ...g(), ...o }));
  comic
    .command('render')
    .description('lay out panels and speech bubbles into out/comic.png')
    .option('--run <id>', 'run id (default: latest)')
    .action((o) => comicRenderCmd(cwd, { ...g(), ...o }));
  comic
    .command('loop')
    .description(
      'judge the rendered comic with fresh AI readers and say what to do next: judge, repair one thing, or stop (keeps the better version)',
    )
    .option('--run <id>', 'run id (default: latest)')
    .option(
      '--creative',
      'experimental: also rewrite a flat joke or weak script automatically (off by default)',
    )
    .option(
      '--drafts <n>',
      'independent drafts by fresh authors to compare before repairs (default 2; 1 turns it off)',
      (v: string) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 3)
          throw new InvalidArgumentError('--drafts must be 1, 2 or 3');
        return n;
      },
    )
    .action((o) => comicLoopRunCmd(cwd, { ...g(), ...o }));
  comic
    .command('loop-import')
    .description("record a judge subagent's answer for a comic loop task")
    .option('--run <id>', 'run id (default: latest)')
    .requiredOption('--task <id>', 'the task comic loop printed, e.g. observe:c1')
    .option('--file <path>', "the answer file (default: the task's result.json)")
    .option('--agent-id <id>', "the judge subagent's real id")
    .action((o) => comicLoopImportRunCmd(cwd, { ...g(), ...o }));

  program
    .command('export')
    .description('write the PR attribution as an Agent Trace record (agent-trace.dev)')
    .option('--agent-trace', 'Agent Trace JSON (the only format today)', true)
    .option('--base <ref>', 'base branch')
    .option('--offline', 'do not ask GitHub for an existing PR')
    .action((o) => exportCmd(cwd, { ...g(), ...o }));

  program
    .command('status')
    .description(
      'is Tracetoon on here, which setting decided, and which agents have the PR hook',
    )
    .action(() => statusCmd(cwd, g()));
  for (const [name, on] of [
    ['on', true],
    ['off', false],
  ] as const) {
    program
      .command(name)
      .description(`turn Tracetoon ${name} for your PRs (default: everywhere for you)`)
      .option('--repo', 'for everyone in this repo (.github/tracetoon.json)')
      .option('--local', 'for this repo on this machine only (git config)')
      .action((o) => setEnabledCmd(cwd, on, { ...g(), ...o }));
  }

  const hook = program
    .command('hook')
    .description('the agent hook that routes PRs through Tracetoon');
  hook
    .command('lifecycle')
    .requiredOption('--agent <agent>', HOOK_IDS.join(', '))
    .requiredOption('--event <event>', 'SessionStart, PreToolUse, PostToolUse or Stop')
    .action(async (o) => {
      if (
        !HOOK_IDS.includes(o.agent) ||
        !['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'].includes(o.event)
      )
        throw new UserError('Unknown host lifecycle event.');
      await runLifecycle(o.agent, o.event as LifecycleEvent);
    });
  hook
    .command('plugin')
    .description(
      'called by Tracetoon host plugins: the PR check and session observation in one process',
    )
    .requiredOption('--agent <agent>', HOOK_IDS.join(', '))
    .requiredOption('--event <event>', 'SessionStart, PreToolUse or PostToolUse')
    .action(async (o) => {
      if (
        !HOOK_IDS.includes(o.agent) ||
        !['SessionStart', 'PreToolUse', 'PostToolUse'].includes(o.event)
      )
        throw new UserError('Unknown host plugin event.');
      await runPluginHook(o.agent, o.event as LifecycleEvent);
    });
  hook
    .command('pre-pr')
    .description(
      'called by agents before shell commands; routes PR creation through Tracetoon',
    )
    .requiredOption('--agent <agent>', HOOK_IDS.join(', '))
    .action(async (o) => runPrHook(o.agent));
  hook
    .command('install')
    .description('register the PR hook with every agent that supports one')
    .option('--program <path>', 'program the hook should run (default: this one)')
    .action((o) => hookInstallCmd({ ...g(), ...o }));
  hook
    .command('uninstall')
    .description('remove the PR hook from every agent')
    .action(() => hookUninstallCmd(g()));

  const config = program.command('config').description('show or change settings');
  config.command('get [key]').action((key?: keyof Config) => {
    const c = loadConfig();
    emit(g(), key ? { [key]: c[key] } : c, () =>
      key ? String(c[key]) : `${userConfigPath()}\n${JSON.stringify(c, null, 2)}`,
    );
  });
  config.command('set <key> <value>').action((key: string, value: string) => {
    if (!(key in DEFAULTS))
      throw new UserError(
        `Unknown setting "${key}". Known: ${Object.keys(DEFAULTS).join(', ')}`,
      );
    if (key === 'comic' && ![...COMIC_MODES, 'true', 'false'].includes(value))
      throw new UserError('comic is off, allowed or always.');
    if (key === 'autoUpdate' && !(AUTO_UPDATES as readonly string[]).includes(value))
      throw new UserError(`autoUpdate is ${AUTO_UPDATES.join(', ')}.`);
    if (
      key === 'updateChannel' &&
      !(UPDATE_CHANNELS as readonly string[]).includes(value)
    )
      throw new UserError(`updateChannel is ${UPDATE_CHANNELS.join(' or ')}.`);
    if (
      (key === 'comicCredit' || key === 'reviewLinks') &&
      !['true', 'false'].includes(value)
    )
      throw new UserError(`${key} is true or false.`);
    if (key === 'genres') {
      const catalog = genreCatalog(repoRoot(process.cwd()));
      const unknown = unknownGenres(genreList(value), catalog);
      if (unknown.length)
        throw new UserError(
          `genres lists ${unknown.map((u) => `"${u}"`).join(', ')}, not a genre here; use ids from tracetoon genre list (comma-separated), or auto.`,
        );
    }
    const c = setUserConfig(
      key as keyof Config,
      key === 'comic'
        ? comicMode(value === 'true' ? true : value === 'false' ? false : value)
        : value,
    );
    emit(g(), c, () => `${key} = ${String(c[key as keyof Config])}`);
  });

  program
    .command('setup')
    .description(
      "install the skill shipped with this runtime into each agent's skill folder, and the PR hook",
    )
    .option(
      '--agent <id>',
      'only this agent (repeatable; see tracetoon integrations)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option('--no-hook', 'leave the PR hook alone')
    .option(
      '--fix-sh',
      "Windows: add Git for Windows' usr\\bin (or Tracetoon's sh shim) to the user PATH so Goose can run hooks",
    )
    .action((o) => setupCmd({ ...g(), ...o, noHook: o.hook === false }));

  program
    .command('guide')
    .description(
      'how an agent should use Tracetoon (the "Using Tracetoon" part of AGENTS.md)',
    )
    .action(() => guideCmd(g()));

  program
    .command('feedback')
    .description(
      'print a link to a prefilled GitHub issue with a redacted doctor summary (never submits it)',
    )
    .option('--title <title>', 'issue title')
    .option('--open', 'open the link in the browser')
    .action((o) => feedbackCmd(cwd, { ...g(), ...o }));

  program
    .command('mcp')
    .description(
      'serve Tracetoon to MCP hosts on stdin/stdout: status, prepare and publish tools, and the skill as resources',
    )
    .action(() => serveStdio());

  program
    .command('commands')
    .description('every command and option, with which ones act outside the machine')
    .action(() => {
      const tree = commandTree(program);
      emit(g(), tree, () => commandsText(tree.commands));
    });

  return { program, state };
}

/** What a command can do beyond this machine and its run folder. */
export const EFFECTS: Record<string, { effects: string[]; when?: string }> = {
  publish: { effects: ['publishes'] },
  mcp: {
    effects: ['publishes'],
    when: 'when a client calls tracetoon_publish_pr with dryRun false',
  },
  'comic art': { effects: ['sends-data', 'may-cost'] },
  images: { effects: ['sends-data', 'may-cost'], when: 'with --approve or --test' },
  'review run': {
    effects: ['may-cost'],
    when: "starts reviewers on the host's own agent (claude -p on Claude Code, codex exec on Codex); the review packet is the only input",
  },
  update: { effects: ['installs'] },
  setup: { effects: ['installs'] },
  'hook install': { effects: ['installs'] },
  'hook uninstall': { effects: ['installs'] },
};

export interface OptionSpec {
  flags: string;
  description: string;
  default?: unknown;
  required?: boolean;
}

export interface CommandSpec {
  name: string;
  /** The full command after `tracetoon`, such as `comic art`. */
  command: string;
  description: string;
  arguments: {
    name: string;
    required: boolean;
    variadic: boolean;
    description: string;
  }[];
  options: OptionSpec[];
  effects?: string[];
  effectsWhen?: string;
  subcommands: CommandSpec[];
}

function optionSpec(o: Option): OptionSpec {
  return {
    flags: o.flags,
    description: o.description,
    // Negated flags (--no-x) default to true implicitly; only report real defaults.
    ...(o.defaultValue !== undefined && !o.negate ? { default: o.defaultValue } : {}),
    ...(o.mandatory ? { required: true } : {}),
  };
}

function commandSpec(cmd: Command, parent: string): CommandSpec {
  const command = parent ? `${parent} ${cmd.name()}` : cmd.name();
  const effects = EFFECTS[command];
  return {
    name: cmd.name(),
    command,
    description: cmd.description(),
    arguments: cmd.registeredArguments.map((a) => ({
      name: a.name(),
      required: a.required,
      variadic: a.variadic,
      description: a.description,
    })),
    options: cmd.options.map(optionSpec),
    ...(effects ? { effects: effects.effects } : {}),
    ...(effects?.when ? { effectsWhen: effects.when } : {}),
    subcommands: cmd.commands.map((c) => commandSpec(c, command)),
  };
}

/** The whole command tree, as `tracetoon commands --json` prints it. */
export function commandTree(program: Command): {
  name: string;
  description: string;
  globalOptions: OptionSpec[];
  commands: CommandSpec[];
} {
  return {
    name: program.name(),
    description: program.description(),
    globalOptions: program.options.map(optionSpec),
    commands: program.commands.map((c) => commandSpec(c, '')),
  };
}

function commandsText(commands: CommandSpec[]): string {
  const lines: string[] = [];
  const walk = (list: CommandSpec[]) => {
    for (const c of list) {
      const args = c.arguments
        .map((a) => {
          const name = `${a.name}${a.variadic ? '...' : ''}`;
          return a.required ? `<${name}>` : `[${name}]`;
        })
        .join(' ');
      const effect = c.effects
        ? `  [${c.effects.join(', ')}${c.effectsWhen ? `, ${c.effectsWhen}` : ''}]`
        : '';
      lines.push(`${[c.command, args].filter(Boolean).join(' ')}${effect}`);
      if (c.description) lines.push(`    ${c.description}`);
      walk(c.subcommands);
    }
  };
  walk(commands);
  return lines.join('\n');
}
