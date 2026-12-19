/** `tracetoon query`: ask a run's evidence graph a named question or read-only Cypher. */
import { runRelease } from '../release/evidence.ts';
import { readContextEvidence } from '../workflow/contextEvidence.ts';
import { GraphError, withGraph } from '../graph/engine.ts';
import { graphBrief, loadGraph } from '../graph/evidence.ts';
import { passOnSubmittedContent } from '../workflow/checks.ts';
import {
  isNeighborhood,
  parseLayout,
  runLayout,
  type BriefLayout,
} from '../graph/layout.ts';
import {
  brief,
  briefParts,
  findQuery,
  QUERIES,
  rawQuery,
  type Section,
} from '../graph/queries.ts';
import { toToon } from '../graph/toon.ts';
import { assertRunOwner, findRun, type Run } from '../run.ts';
import { count } from '../util/profile.ts';
import { repository } from '../workflow/state.ts';
import { emit, UserError, type OutOpts } from './output.ts';

export interface QueryOpts extends OutOpts {
  run?: string;
  cypher?: string;
  params?: string;
  all?: boolean;
  /** `query brief` only: toon, neighborhood or neighborhood-wide (default: the layout `prepare` chose). */
  layout?: string;
}

/** Rows printed per section unless --all: enough to act on, bounded for agent context. */
export const ROW_CAP = 60;

export function queryHelp(): string {
  return [
    'Named queries (tracetoon query <name> [args] --run <id>):',
    ...QUERIES.map((q) => `  ${`${q.name} ${q.args}`.trim().padEnd(34)} ${q.help}`),
    '  --cypher "<MATCH ... RETURN ...>"   your own read-only query (see `query schema`)',
  ].join('\n');
}

/**
 * The evidence brief as `query brief` prints it, for a run: the run's layout,
 * or `layout` when given. Undefined when the run has no evidence graph.
 */
export function runBriefText(
  run: Run,
  root: string,
  layout: BriefLayout = runLayout(run),
): string | undefined {
  const graph = loadGraph(run);
  if (!graph) return undefined;
  const freshPass = passOnSubmittedContent(run, root);
  const release = runRelease(run);
  const context = readContextEvidence(run);
  if (isNeighborhood(layout) && !release)
    return graphBrief(graph, { layout, freshPass, context });
  const sections = withGraph(graph, (g) => brief(g, { freshPass, release, context }));
  return toToon(sections, { rowCap: ROW_CAP });
}

export function queryCmd(cwd: string, words: string[], opts: QueryOpts): void {
  const [name, ...args] = words;
  if (!name && !opts.cypher) {
    emit(
      opts,
      { queries: QUERIES.map(({ name, args, help }) => ({ name, args, help })) },
      queryHelp,
    );
    return;
  }
  const named = name ? findQuery(name) : undefined;
  if (name && !named) throw new UserError(`Unknown query "${name}".\n${queryHelp()}`);
  if (named?.name === 'schema') {
    const sections = named.run(undefined as never, args);
    emit(opts, { query: 'schema', sections }, () => toToon(sections));
    return;
  }
  let asked;
  try {
    asked = parseLayout(opts.layout);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  if (asked && named?.name !== 'brief')
    throw new UserError('--layout applies only to `tracetoon query brief`.');
  const repo = repository(cwd);
  const run = findRun(repo.stateDir, opts.run);
  assertRunOwner(run, repo.root, repo.branch);
  const graph = loadGraph(run);
  if (!graph)
    throw new UserError(
      `Run ${run.id} has no evidence graph. Refresh it with \`tracetoon digest --run ${run.id}\`; if that reports the graph unavailable, use \`tracetoon expand\` instead.`,
    );
  let params: Record<string, unknown> = {};
  if (opts.params) {
    try {
      params = JSON.parse(opts.params) as Record<string, unknown>;
    } catch {
      throw new UserError('--params must be a JSON object.');
    }
  }
  // The brief reads as in `prepare`: the run's layout unless --layout says otherwise.
  const layout = named?.name === 'brief' ? (asked ?? runLayout(run)) : 'toon';
  // A check that passed on the submitted content since the graph was built.
  const freshPass = named?.name === 'brief' && passOnSubmittedContent(run, repo.root);
  const release = named?.name === 'brief' ? runRelease(run) : undefined;
  const context = named?.name === 'brief' ? readContextEvidence(run) : undefined;
  let sections: Section[];
  try {
    sections = withGraph(graph, (g) =>
      isNeighborhood(layout) && !release
        ? briefParts(g, { layout, freshPass, context }).sections
        : named?.name === 'brief'
          ? brief(g, { freshPass, release, context })
          : named
            ? named.run(g, args)
            : rawQuery(g, opts.cypher!, params),
    );
  } catch (e) {
    if (e instanceof GraphError) throw new UserError(e.message);
    throw e;
  }
  count('graph.queries');
  const briefText =
    isNeighborhood(layout) && !release
      ? graphBrief(graph, { layout, freshPass, context })
      : undefined;
  emit(
    opts,
    {
      run: run.id,
      query: named?.name ?? 'cypher',
      ...(named?.name === 'brief' ? { layout } : {}),
      sections,
    },
    () => briefText ?? toToon(sections, { rowCap: opts.all ? Infinity : ROW_CAP }),
  );
}
