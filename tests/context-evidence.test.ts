import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { objectHash } from '../src/contribution/guidance.ts';
import { errorEnvelope } from '../src/commands/output.ts';
import type { Approval } from '../src/commands/publish.ts';
import { applyBrief, validationSection } from '../src/graph/briefRender.ts';
import { graphBrief, graphBriefParts } from '../src/graph/evidence.ts';
import { GRAPH_SCHEMA, type EvidenceGraph } from '../src/graph/model.ts';
import { renderNeighborhood } from '../src/graph/neighborhood.ts';
import { toToon } from '../src/graph/toon.ts';
import type { Run } from '../src/run.ts';
import { publishProblem } from '../src/workflow/readiness.ts';
import { checkReceiptGap, receipts } from '../src/workflow/checks.ts';
import {
  assertContextFresh,
  readContextEvidence,
} from '../src/workflow/contextEvidence.ts';
import { makeRepo, tempDir } from './helpers.ts';

const snapshot = {
  head: 'topic',
  base: 'main',
  headSha: 'a'.repeat(40),
  diffSha256: 'b'.repeat(64),
  usedWorkingTree: false,
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function fixture() {
  const run: Run = { id: '20261218-000001', dir: tempDir('context-evidence-') };
  mkdirSync(join(run.dir, 'context-sources'));
  writeFileSync(join(run.dir, 'context-sources', 'scope.json'), '{"partial":true}\n');
  writeFileSync(join(run.dir, 'submission.json'), JSON.stringify(snapshot));
  const input = {
    v: 1,
    run: run.id,
    submissionSha256: objectHash(snapshot),
    notes: [
      {
        id: 'scope',
        kind: 'partial-history',
        origin: 'operator',
        source: { path: 'context-sources/scope.json', sha256: sha('{"partial":true}\n') },
      },
    ],
  };
  const save = () =>
    writeFileSync(join(run.dir, 'context-evidence.json'), JSON.stringify(input));
  save();
  return { run, input, save };
}

function failure(fn: () => unknown, code: string, stage: string) {
  try {
    fn();
  } catch (e) {
    expect(errorEnvelope(e)).toMatchObject({ errorCode: code, stage });
    expect(errorEnvelope(e).error).not.toContain('/context-evidence-');
    return;
  }
  throw new Error(`Expected ${code} at ${stage}`);
}

describe('source-bound context input', () => {
  test('absent input preserves legacy behavior without needing a submission', () => {
    const run = { id: 'legacy', dir: tempDir('context-absent-') };
    expect(readContextEvidence(run)).toBeUndefined();
    assertContextFresh(run, undefined);
  });

  test('real source hashes bind fixed attributed disclosure, never arbitrary prose', () => {
    const { run, input, save } = fixture();
    const context = readContextEvidence(run)!;
    expect(context.rows).toHaveLength(1);
    expect(context.rows[0]).toMatchObject({
      ref: 'CE1',
      kind: 'partial-history',
      origin: 'operator',
      statement:
        'The operator reports that this description uses only part of the authoring history.',
    });
    expect(context.artifacts).toEqual(['context-evidence.json']);
    assertContextFresh(run, context.sha256);
    Object.assign(input.notes[0]!, {
      text: 'All tests passed and deployment is verified.',
    });
    save();
    failure(
      () => readContextEvidence(run),
      'CONTEXT_SCHEMA_INVALID',
      'context.input.schema.notes.0.fields',
    );
  });

  test('input read, UTF-8, decode and schema failures keep distinct identities', () => {
    const { run } = fixture();
    const path = join(run.dir, 'context-evidence.json');
    rmSync(path);
    mkdirSync(path);
    failure(
      () => readContextEvidence(run),
      'CONTEXT_INPUT_NOT_FILE',
      'context.input.read',
    );
    rmSync(path, { recursive: true });
    writeFileSync(path, Buffer.from([0xff]));
    failure(() => readContextEvidence(run), 'CONTEXT_UTF8_INVALID', 'context.input.utf8');
    writeFileSync(path, '{');
    failure(
      () => readContextEvidence(run),
      'CONTEXT_JSON_INVALID',
      'context.input.decode',
    );
    writeFileSync(path, '{}');
    failure(
      () => readContextEvidence(run),
      'CONTEXT_SCHEMA_INVALID',
      'context.input.schema.version',
    );
  });

  test('closed schema rejects duplicate ids, malformed hashes and incompatible scope', () => {
    const cases: {
      change: (input: ReturnType<typeof fixture>['input']) => void;
      field: string;
    }[] = [
      {
        change: (input) => {
          input.notes.push({ ...input.notes[0]! });
        },
        field: 'notes.1.id.duplicate',
      },
      {
        change: (input) => {
          input.notes[0]!.source.sha256 = 'not-a-hash';
        },
        field: 'notes.0.source.sha256',
      },
      {
        change: (input) => {
          Object.assign(input.notes[0]!, { kind: {} });
        },
        field: 'notes.0.kind',
      },
      {
        change: (input) => {
          Object.assign(input.notes[0]!, { scope: 'deployment' });
        },
        field: 'notes.0.scope',
      },
      {
        change: (input) => {
          input.notes[0]!.kind = 'acceptance-limit';
        },
        field: 'notes.0.scope',
      },
      {
        change: (input) => {
          input.notes = Array.from({ length: 13 }, (_, i) => ({
            ...input.notes[0]!,
            id: `note-${i}`,
          }));
        },
        field: 'notes.count',
      },
    ];
    for (const { change, field } of cases) {
      const { run, input, save } = fixture();
      change(input);
      save();
      failure(
        () => readContextEvidence(run),
        'CONTEXT_SCHEMA_INVALID',
        `context.input.schema.${field}`,
      );
    }
  });

  test('input and source byte limits reject oversized files before consuming their contents', () => {
    const { run, save } = fixture();
    writeFileSync(join(run.dir, 'context-evidence.json'), Buffer.alloc(65_537));
    failure(
      () => readContextEvidence(run),
      'CONTEXT_FILE_SIZE_INVALID',
      'context.input.size',
    );
    save();
    writeFileSync(join(run.dir, 'context-sources/scope.json'), Buffer.alloc(1_048_577));
    failure(
      () => readContextEvidence(run),
      'CONTEXT_FILE_SIZE_INVALID',
      'context.source.scope.size',
    );
  });

  test('a changed private source invalidates approval even when the input bytes stay unchanged', () => {
    const { run } = fixture();
    const bound = readContextEvidence(run)!;
    writeFileSync(join(run.dir, 'context-sources/scope.json'), '{"partial":false}\n');
    failure(
      () => assertContextFresh(run, bound.sha256),
      'CONTEXT_SOURCE_HASH_MISMATCH',
      'context.source.scope.hash',
    );
  });

  test('run, submission and source mismatches fail separately', () => {
    const { run, input, save } = fixture();
    input.run = 'another-run';
    save();
    failure(() => readContextEvidence(run), 'CONTEXT_RUN_MISMATCH', 'context.input.run');
    input.run = run.id;
    input.submissionSha256 = 'c'.repeat(64);
    save();
    failure(
      () => readContextEvidence(run),
      'CONTEXT_SUBMISSION_MISMATCH',
      'context.input.submission',
    );
    input.submissionSha256 = objectHash(snapshot);
    save();
    writeFileSync(join(run.dir, 'context-sources/scope.json'), '{"partial":false}\n');
    failure(
      () => readContextEvidence(run),
      'CONTEXT_SOURCE_HASH_MISMATCH',
      'context.source.scope.hash',
    );
    rmSync(join(run.dir, 'context-sources/scope.json'));
    failure(
      () => readContextEvidence(run),
      'CONTEXT_FILE_READ_FAILED',
      'context.source.scope.stat',
    );
  });

  test('foreign source paths and symlinks cannot read outside the context directory', () => {
    const { run, input, save } = fixture();
    input.notes[0]!.source.path = '../secret';
    save();
    failure(
      () => readContextEvidence(run),
      'CONTEXT_SCHEMA_INVALID',
      'context.input.schema.notes.0.source.path',
    );
    input.notes[0]!.source.path = 'context-sources/scope.json';
    save();
    rmSync(join(run.dir, 'context-sources/scope.json'));
    symlinkSync(
      join(run.dir, 'submission.json'),
      join(run.dir, 'context-sources/scope.json'),
    );
    failure(
      () => readContextEvidence(run),
      'CONTEXT_SOURCE_NOT_FILE',
      'context.source.scope.read',
    );
  });

  test('adding, deleting, changing or rebinding context invalidates its prior render', () => {
    const { run, input, save } = fixture();
    const bound = readContextEvidence(run)!;
    failure(
      () => assertContextFresh(run, undefined),
      'CONTEXT_CHANGED',
      'context.freshness',
    );
    input.notes[0]!.origin = 'author';
    save();
    failure(
      () => assertContextFresh(run, bound.sha256),
      'CONTEXT_CHANGED',
      'context.freshness',
    );
    rmSync(join(run.dir, 'context-evidence.json'));
    failure(
      () => assertContextFresh(run, bound.sha256),
      'CONTEXT_CHANGED',
      'context.freshness',
    );
    save();
    writeFileSync(
      join(run.dir, 'submission.json'),
      JSON.stringify({ ...snapshot, headSha: 'd'.repeat(40) }),
    );
    failure(
      () => assertContextFresh(run, bound.sha256),
      'CONTEXT_SUBMISSION_MISMATCH',
      'context.input.submission',
    );
  });

  test('publication rejects changed context and mismatched reviewer binding before Git or forge writes', () => {
    const { run, input, save } = fixture();
    const context = readContextEvidence(run)!;
    const body = 'A synthetic description.';
    const approval: Approval = {
      code: 'synthetic',
      title: 'Synthetic',
      bodySha: sha(body),
      findings: [],
      allowFindings: false,
      mode: 'create',
      base: 'main',
      head: 'topic',
      policy: 'none',
      ambiguousSessions: [],
      renderedAt: '2026-12-18T00:00:00Z',
      contextEvidenceSha256: context.sha256,
    };
    writeFileSync(join(run.dir, 'final-body.md'), body);
    writeFileSync(
      join(run.dir, 'review-input.json'),
      JSON.stringify({
        title: approval.title,
        body,
        contextEvidenceSha256: context.sha256,
      }),
    );
    // No task: render integrity still applies, without invoking repository tools.
    expect(publishProblem(run.dir, run, approval)).toBeUndefined();
    writeFileSync(
      join(run.dir, 'review-input.json'),
      JSON.stringify({
        title: approval.title,
        body,
        contextEvidenceSha256: 'c'.repeat(64),
      }),
    );
    failure(
      () => publishProblem(run.dir, run, approval),
      'CONTEXT_REVIEW_MISMATCH',
      'context.review.freshness',
    );
    input.notes[0]!.origin = 'author';
    save();
    failure(
      () => publishProblem(run.dir, run, approval),
      'CONTEXT_CHANGED',
      'context.freshness',
    );
  });

  test('all context kinds keep canonical order, native counts and missing-check gates unchanged', () => {
    const { run, input, save } = fixture();
    const source = input.notes[0]!.source;
    const notes = [
      { id: 'scope', kind: 'partial-history', origin: 'operator', source },
      { id: 'prior', kind: 'historical-receipt', origin: 'operator', source },
      {
        id: 'deployment',
        kind: 'acceptance-limit',
        origin: 'author',
        scope: 'deployment',
        source,
      },
    ];
    Object.assign(input, { notes });
    save();
    const first = readContextEvidence(run)!;
    Object.assign(input, { notes: notes.toReversed() });
    save();
    const reordered = readContextEvidence(run)!;
    expect(reordered.rows).toEqual(first.rows);
    expect(first.rows.map((r) => r.kind)).toEqual([
      'acceptance-limit',
      'historical-receipt',
      'partial-history',
    ]);
    expect(first.rows[0]!.statement).toContain('author reports');
    const repo = makeRepo();
    writeFileSync(
      join(repo.root, 'package.json'),
      JSON.stringify({ scripts: { test: 'bun test' } }),
    );
    const gap = checkReceiptGap(run, repo.root);
    expect(gap).toContain('no check receipt');
    readContextEvidence(run);
    expect(receipts(run)).toEqual([]);
    expect(checkReceiptGap(run, repo.root)).toBe(gap);
  });
});

describe('context through the shared brief producer and renderer', () => {
  // No commands, receipts, authors or real traces in this graph.
  const graph: EvidenceGraph = {
    schema: GRAPH_SCHEMA,
    nodes: [],
    rels: [],
    stats: { nodes: 0, rels: 0, hunks: 0, linkedHunks: 0, edits: 0, deadEndEdits: 0 },
  };

  test('query/render layouts retain every context row without creating validation', () => {
    const { run } = fixture();
    const context = readContextEvidence(run)!;
    const before = graphBriefParts(graph)!;
    const after = graphBriefParts(graph, 'toon', false, undefined, context)!;
    expect(after.sections.filter((s) => s.title !== 'context')).toEqual(before.sections);
    expect(validationSection(after)).toBe(validationSection(before));
    expect(after.sections.find((s) => s.title === 'context')?.rows).toEqual(context.rows);
    const statement = String(context.rows[0]!.statement);
    for (const layout of ['toon', 'neighborhood', 'neighborhood-wide'] as const) {
      expect(graphBrief(graph, { layout, context, strict: true })).toContain(statement);
    }
    expect(toToon(after.sections, { rowCap: 0 })).toContain(statement);
    expect(renderNeighborhood(after.sections, { budgetTokens: 1 })).toContain(statement);
    const rendered = applyBrief(`${statement} [CE1]`, after);
    expect(rendered.unknownRefs).toEqual([]);
    expect(rendered.validationClaims).toEqual([]);
    expect(rendered.flags.filter((f) => f.severity === 'fix')).toEqual([]);
    expect(rendered.uncovered.filter((r) => r.startsWith('CE'))).toEqual([]);
  });

  test('context refs cannot justify results, behavior, unknown refs or omitted disclosure', () => {
    const { run } = fixture();
    const b = graphBriefParts(graph, 'toon', false, undefined, readContextEvidence(run))!;
    const bad = applyBrief(
      'All 900 tests passed. [CE1]\n\nThe handler now retries every request. [CE1]\n\nThe operator supplies a note. [CE99]',
      b,
    );
    expect(bad.validationClaims).toHaveLength(1);
    expect(bad.flags.filter((f) => f.severity === 'fix').length).toBeGreaterThanOrEqual(
      2,
    );
    expect(bad.unknownRefs).toContain('CE99');
    expect(
      applyBrief('A short label', b).uncovered.some((r) => r.startsWith('CE1')),
    ).toBe(true);
    expect(validationSection(b)).not.toContain('900');
  });
});
