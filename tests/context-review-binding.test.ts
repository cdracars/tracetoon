import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  importLeanReview,
  loadPasses,
  reviewMergeCmd,
  writeLeanPacket,
  writeMergedList,
  type StoredPass,
} from '../src/commands/review.ts';
import { reviewRunCmd } from '../src/commands/reviewRun.ts';
import { errorEnvelope } from '../src/commands/output.ts';
import { objectHash } from '../src/contribution/guidance.ts';
import { reviewInput } from '../src/contribution/review.ts';
import type { TraceDigest } from '../src/digest/build.ts';
import { GRAPH_SCHEMA } from '../src/graph/model.ts';
import { readJson, writeJson, type Run } from '../src/run.ts';
import { git } from '../src/util/exec.ts';
import { readContextEvidence } from '../src/workflow/contextEvidence.ts';
import { passesByCode, rebindProblem, rebindReview } from '../src/workflow/rebind.ts';
import { makeRepo } from './helpers.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function fixture(withContext = true) {
  const repo = makeRepo();
  const run: Run = {
    id: '20261218-120000',
    dir: join(repo.root, '.git/tracetoon/runs/20261218-120000'),
  };
  mkdirSync(run.dir, { recursive: true });
  const headSha = git(repo.root, ['rev-parse', 'HEAD']).stdout.trim();
  const treeSha = git(repo.root, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  const snapshot = {
    head: 'feature',
    base: 'main',
    headSha,
    diffSha256: 'd'.repeat(64),
    usedWorkingTree: false,
  };
  writeJson(run, 'submission.json', snapshot);
  const source = '{"scope":"synthetic partial history"}\n';
  mkdirSync(join(run.dir, 'context-sources'));
  writeFileSync(join(run.dir, 'context-sources/scope.json'), source);
  const contextInput = {
    v: 1,
    run: run.id,
    submissionSha256: objectHash(snapshot),
    notes: [
      {
        id: 'scope',
        kind: 'partial-history',
        origin: 'operator',
        source: {
          path: 'context-sources/scope.json',
          sha256: sha(source),
        },
      },
    ],
  };
  if (withContext) writeJson(run, 'context-evidence.json', contextInput);
  const digest: TraceDigest = {
    v: 1,
    tool: 'synthetic',
    generatedAt: '2026-12-18T00:00:00Z',
    repo: {},
    pr: {
      base: 'main',
      head: 'feature',
      mergeBase: headSha,
      usedWorkingTree: false,
      commits: [],
    },
    stats: {
      filesChanged: 0,
      added: 0,
      removed: 0,
      evidenceLines: 0,
      agentMatchedPct: 0,
      unmatchedPct: 0,
      commitsMadeInSessions: 0,
      commits: 0,
    },
    sessions: [],
    files: [],
    disclosure: { agents: [], models: [], suggestedTrailers: [], existingTrailers: [] },
    interop: {},
    privacy: { redactions: 0, droppedForeignRecords: 0, sessionIdsHashed: true },
    linkedPrs: [],
    notes: [],
    truncated: [],
  };
  writeJson(run, 'digest.json', digest);
  writeJson(run, 'evidence-graph.json', {
    schema: GRAPH_SCHEMA,
    nodes: [],
    rels: [],
    stats: { nodes: 0, rels: 0, hunks: 0, linkedHunks: 0, edits: 0, deadEndEdits: 0 },
  });
  writeJson(run, 'review-plan.json', { v: 1, passes: 1, lenses: [], recheck: 'none' });
  const body =
    'The operator reports that this description uses only part of the authoring history.';
  writeFileSync(join(run.dir, 'body.md'), body);
  writeFileSync(join(run.dir, 'changes.patch'), '');
  const render = () => {
    const context = readContextEvidence(run);
    const input = reviewInput({
      title: 'Synthetic scope',
      body,
      digest,
      headSha,
      diffSha256: snapshot.diffSha256,
      guidance: { status: 'missing', issues: [], sha256: '' },
      ...(context
        ? { contextEvidenceSha256: context.sha256, contextArtifacts: context.artifacts }
        : {}),
    });
    writeJson(run, 'review-input.json', input);
    return input;
  };
  const input = render();
  const pass: StoredPass = {
    pass: 1,
    agentId: 'a7c3e19f2b',
    findings: 0,
    importedAt: '2026-12-18T00:00:00Z',
    treeSha,
    diffSha256: snapshot.diffSha256,
    reviewedBody: body,
    bodySha256: sha(body),
    ...(input.contextEvidenceSha256
      ? { contextEvidenceSha256: input.contextEvidenceSha256 }
      : {}),
    raw: { v: 1, reviewer: { agentId: 'a7c3e19f2b' }, findings: [] },
  };
  writeJson(run, 'review-passes.json', { v: 1, passes: [pass] });
  writeJson(run, 'review-findings.json', {
    v: 1,
    reviewer: { agentId: 'b8d4f20a3c' },
    findings: [],
  });
  return { repo, run, source, contextInput, input, pass, body, render };
}
function refusal(action: () => unknown, code: string, stage: string) {
  try {
    action();
  } catch (error) {
    expect(errorEnvelope(error)).toMatchObject({ errorCode: code, stage });
    return;
  }
  throw new Error(`Expected ${code}@${stage}`);
}

describe('context binding through review and recheck:none', () => {
  test('unchanged and legacy passes can rebind, while a changed source/hash needs a fresh pass', () => {
    for (const withContext of [false, true]) {
      const f = fixture(withContext);
      expect(rebindProblem(f.run, f.repo.root, f.body, sha(f.body))).toBeUndefined();
    }
    const f = fixture();
    const old = readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8');
    const changedSource = '{"scope":"different synthetic history"}\n';
    writeFileSync(join(f.run.dir, 'context-sources/scope.json'), changedSource);
    refusal(
      () => rebindProblem(f.run, f.repo.root, f.body, sha(f.body)),
      'CONTEXT_SOURCE_HASH_MISMATCH',
      'context.source.scope.hash',
    );
    f.contextInput.notes[0]!.source.sha256 = sha(changedSource);
    writeJson(f.run, 'context-evidence.json', f.contextInput);
    f.render();
    expect(passesByCode(f.run, f.repo.root)?.current).toEqual([]);
    refusal(
      () => rebindProblem(f.run, f.repo.root, f.body, sha(f.body)),
      'CONTEXT_REVIEW_REBIND_MISMATCH',
      'context.review.rebind',
    );
    refusal(
      () => rebindReview(f.run, f.repo.root),
      'CONTEXT_REVIEW_REBIND_MISMATCH',
      'context.review.rebind',
    );
    refusal(
      () => importLeanReview(f.run, f.repo.root, { rebind: true }),
      'CONTEXT_REVIEW_REBIND_MISMATCH',
      'context.review.rebind',
    );
    expect(readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8')).toBe(old);
    const imported = importLeanReview(f.run, f.repo.root, { agentId: 'b8d4f20a3c' });
    expect(imported.passes.map((p) => p.agentId)).toEqual(['b8d4f20a3c']);
    expect(loadPasses(f.run)).toHaveLength(2); // Earlier evidence remains historical.
    expect(rebindProblem(f.run, f.repo.root, f.body, sha(f.body))).toBeUndefined();
    rebindReview(f.run, f.repo.root);
    expect(loadPasses(f.run).map((p) => p.agentId)).toEqual(['b8d4f20a3c']);
  });

  test('asynchronous findings cannot import after another context or render replaces the reviewed input', () => {
    for (const change of ['context', 'removed', 'body'] as const) {
      const f = fixture();
      const expectedInput = {
        fingerprint: f.input.fingerprint,
        contextEvidenceSha256: f.input.contextEvidenceSha256,
      };
      const before = readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8');
      if (change === 'context') {
        f.contextInput.notes[0]!.origin = 'author';
        writeJson(f.run, 'context-evidence.json', f.contextInput);
        f.render();
      } else if (change === 'removed') {
        rmSync(join(f.run.dir, 'context-evidence.json'));
        f.render();
      } else {
        writeJson(f.run, 'review-input.json', {
          ...f.input,
          fingerprint: 'changed-render',
        });
      }
      refusal(
        () => importLeanReview(f.run, f.repo.root, { expectedInput }),
        change === 'body' ? 'REVIEW_INPUT_CHANGED' : 'CONTEXT_REVIEW_INPUT_MISMATCH',
        change === 'body' ? 'review.import.fingerprint' : 'context.review.import',
      );
      expect(readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8')).toBe(before);
      expect(readJson(f.run, 'review.json')).toBeUndefined();
    }
    const f = fixture();
    expect(
      importLeanReview(f.run, f.repo.root, { expectedInput: f.input }).pass,
    ).toBeDefined();
  });

  for (const all of [false, true])
    test(`a real asynchronous ${all ? '--all' : 'single'} runner refuses A findings after B is rendered`, async () => {
      const f = fixture();
      const marker = join(f.run.dir, 'reviewer-started');
      const release = join(f.run.dir, 'reviewer-release');
      const fake = join(f.run.dir, 'fake-reviewer.ts');
      writeFileSync(
        fake,
        `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(marker)}, 'started');
const until = Date.now() + 5000;
while (!existsSync(${JSON.stringify(release)}) && Date.now() < until)
  await new Promise((resolve) => setTimeout(resolve, 10));
if (!existsSync(${JSON.stringify(release)})) process.exit(9);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'c9e5f31b4d' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message',
  text: JSON.stringify({ v: 1, reviewer: { agentId: 'c9e5f31b4d' }, findings: [] }) } }));
`,
      );
      const keys = [
        'TRACETOON_REVIEW_RUNNER',
        'TRACETOON_CODEX_BIN',
        'CODEX_HOME',
        'TRACETOON_REVIEW_TIMEOUT_MS',
      ] as const;
      const saved = keys.map((key) => process.env[key]);
      process.env.TRACETOON_REVIEW_RUNNER = 'codex';
      process.env.TRACETOON_CODEX_BIN = fake;
      process.env.CODEX_HOME = join(f.run.dir, 'synthetic-codex');
      process.env.TRACETOON_REVIEW_TIMEOUT_MS = '7000';
      const before = readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8');
      const findingsBefore = statSync(join(f.run.dir, 'review-findings.json'), {
        bigint: true,
      });
      const mergedPath = join(f.run.dir, 'review-findings-merged.md');
      writeFileSync(mergedPath, 'Earlier merged findings.');
      const mergedBefore = statSync(mergedPath, { bigint: true });
      let pending: Promise<unknown> | undefined;
      try {
        pending = reviewRunCmd(f.repo.root, {
          run: f.run.id,
          model: 'luna',
          json: true,
          all,
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
        const until = Date.now() + 5000;
        while (!existsSync(marker) && Date.now() < until)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(existsSync(marker)).toBe(true);
        f.contextInput.notes[0]!.origin = 'author';
        writeJson(f.run, 'context-evidence.json', f.contextInput);
        f.render();
        writeFileSync(release, 'release');
        expect(errorEnvelope(await pending)).toMatchObject({
          errorCode: 'CONTEXT_REVIEW_INPUT_MISMATCH',
          stage: 'context.review.import',
        });
        expect(readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8')).toBe(before);
        expect(readJson(f.run, 'review.json')).toBeUndefined();
        expect(existsSync(join(f.run.dir, 'review-findings.json'))).toBe(true);
        const findingsAfter = statSync(join(f.run.dir, 'review-findings.json'), {
          bigint: true,
        });
        expect(findingsAfter.mtimeNs).toBe(findingsBefore.mtimeNs);
        expect(findingsAfter.ctimeNs).toBe(findingsBefore.ctimeNs);
        expect(readJson(f.run, 'review-findings.json')).toEqual({
          v: 1,
          reviewer: { agentId: 'b8d4f20a3c' },
          findings: [],
        });
        expect(readFileSync(mergedPath, 'utf8')).toBe('Earlier merged findings.');
        const mergedAfter = statSync(mergedPath, { bigint: true });
        expect(mergedAfter.mtimeNs).toBe(mergedBefore.mtimeNs);
        expect(mergedAfter.ctimeNs).toBe(mergedBefore.ctimeNs);
      } finally {
        writeFileSync(release, 'release');
        await pending;
        keys.forEach((key, index) => {
          if (saved[index] === undefined) delete process.env[key];
          else process.env[key] = saved[index];
        });
      }
    }, 15000);

  test('shared merge writer refuses stale changed, added and removed context before writing', () => {
    for (const change of ['changed', 'added', 'removed'] as const) {
      const f = fixture(change !== 'added');
      const path = join(f.run.dir, 'review-findings-merged.md');
      writeFileSync(path, 'Earlier merged findings.');
      const before = statSync(path, { bigint: true });
      if (change === 'removed') rmSync(join(f.run.dir, 'context-evidence.json'));
      else {
        f.contextInput.notes[0]!.origin = 'author';
        writeJson(f.run, 'context-evidence.json', f.contextInput);
      }
      for (const merge of [
        () => writeMergedList(f.run),
        () => reviewMergeCmd(f.repo.root, { run: f.run.id, json: true }),
      ]) {
        refusal(merge, 'CONTEXT_REVIEW_INPUT_MISMATCH', 'context.review.input');
        expect(readFileSync(path, 'utf8')).toBe('Earlier merged findings.');
        const after = statSync(path, { bigint: true });
        expect(after.mtimeNs).toBe(before.mtimeNs);
        expect(after.ctimeNs).toBe(before.ctimeNs);
      }
    }
  });

  test('same reviewer and lens receive a new pass across contexts and retain both raw records', () => {
    const f = fixture();
    f.contextInput.notes[0]!.origin = 'author';
    writeJson(f.run, 'context-evidence.json', f.contextInput);
    const current = f.render();
    const before = readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8');
    refusal(
      () => importLeanReview(f.run, f.repo.root, { agentId: f.pass.agentId, pass: 1 }),
      'CONTEXT_REVIEW_PASS_CONFLICT',
      'context.review.pass',
    );
    expect(readFileSync(join(f.run.dir, 'review-passes.json'), 'utf8')).toBe(before);
    const result = importLeanReview(f.run, f.repo.root, { agentId: f.pass.agentId });
    expect(result.pass?.pass).toBe(2);
    expect(loadPasses(f.run)).toEqual([
      f.pass,
      expect.objectContaining({
        pass: 2,
        agentId: f.pass.agentId,
        contextEvidenceSha256: current.contextEvidenceSha256,
      }),
    ]);
    expect(result.passes.map((p) => p.pass)).toEqual([2]);
  });

  test('merge reports the current-context missing reviewers instead of counting historical passes', () => {
    const f = fixture();
    f.contextInput.notes[0]!.origin = 'author';
    writeJson(f.run, 'context-evidence.json', f.contextInput);
    f.render();
    writeJson(f.run, 'review-plan.json', {
      v: 1,
      passes: 2,
      lenses: [],
      recheck: 'none',
    });
    importLeanReview(f.run, f.repo.root, { agentId: 'b8d4f20a3c' });
    const output: string[] = [];
    const write = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      output.push(String(chunk));
      return true;
    });
    try {
      reviewMergeCmd(f.repo.root, { run: f.run.id, json: true });
    } finally {
      write.mockRestore();
    }
    const result = JSON.parse(output.join(''));
    expect(result.planMissing.length).toBeGreaterThan(0);
    expect(loadPasses(f.run)).toHaveLength(2);
  });

  test('brief refusal leaves active and archived pass files unchanged', () => {
    const f = fixture();
    f.contextInput.notes[0]!.origin = 'author';
    writeJson(f.run, 'context-evidence.json', f.contextInput);
    f.render();
    importLeanReview(f.run, f.repo.root, { agentId: 'b8d4f20a3c' });
    writeJson(f.run, 'review-passes-superseded.json', { v: 1, passes: [f.pass] });
    const files = ['review-passes.json', 'review-passes-superseded.json', 'review.json'];
    const before = files.map((file) => readFileSync(join(f.run.dir, file), 'utf8'));
    rmSync(join(f.run.dir, 'evidence-graph.json'));
    refusal(
      () => rebindReview(f.run, f.repo.root),
      'CONTEXT_REVIEW_BRIEF_UNAVAILABLE',
      'context.review.brief',
    );
    expect(files.map((file) => readFileSync(join(f.run.dir, file), 'utf8'))).toEqual(
      before,
    );
  });

  test('adding context cannot reuse a pass that never reviewed it', () => {
    const f = fixture(false);
    writeJson(f.run, 'context-evidence.json', f.contextInput);
    f.render();
    refusal(
      () => rebindProblem(f.run, f.repo.root, f.body, sha(f.body)),
      'CONTEXT_REVIEW_REBIND_MISMATCH',
      'context.review.rebind',
    );
    refusal(
      () => rebindReview(f.run, f.repo.root),
      'CONTEXT_REVIEW_REBIND_MISMATCH',
      'context.review.rebind',
    );
  });

  test('removing context cannot reuse its earlier pass', () => {
    const f = fixture();
    rmSync(join(f.run.dir, 'context-evidence.json'));
    f.render();
    refusal(
      () => rebindProblem(f.run, f.repo.root, f.body, sha(f.body)),
      'CONTEXT_REVIEW_REBIND_MISMATCH',
      'context.review.rebind',
    );
    refusal(
      () => rebindReview(f.run, f.repo.root),
      'CONTEXT_REVIEW_REBIND_MISMATCH',
      'context.review.rebind',
    );
  });

  test('every lean lens and full input retain exact context refs, origin and verified hashes', () => {
    const f = fixture();
    const row = readContextEvidence(f.run)!.rows[0]!;
    for (const lens of [undefined, 'a', 'b', 'c', 'd'] as const) {
      const { packet } = writeLeanPacket(f.run, lens);
      for (const expected of [
        String(row.ref),
        String(row.origin),
        String(row.statement),
        String(row.source),
        String(row.sourceSha256),
        f.input.contextEvidenceSha256!,
      ])
        expect(packet.text).toContain(expected);
      expect(packet.text).not.toContain(f.source.trim());
    }
    const full = readJson<{ contextEvidenceSha256: string; artifacts: string[] }>(
      f.run,
      'review-input.json',
    )!;
    expect(full.contextEvidenceSha256).toBe(readContextEvidence(f.run)!.sha256);
    expect(full.artifacts).toContain('context-evidence.json');
    const bound = readJson(f.run, 'context-evidence.json');
    expect(bound).toEqual(f.contextInput);
    expect(full.artifacts).not.toContain('context-sources/scope.json');
  });

  test('review packet creation fails before writing when context changed after render', () => {
    const f = fixture();
    f.contextInput.notes[0]!.origin = 'author';
    writeJson(f.run, 'context-evidence.json', f.contextInput);
    refusal(
      () => writeLeanPacket(f.run),
      'CONTEXT_REVIEW_INPUT_MISMATCH',
      'context.review.input',
    );
  });
});
