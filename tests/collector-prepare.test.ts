import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('prepare with an exact synthetic session produces a digest with honest scope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracetoon-prepare-bounded-'));
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`fixture git: ${r.stderr}`);
    return r.stdout.trim();
  };
  try {
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(dir, 'file.txt'), 'before\n');
    git('add', '.');
    git('commit', '-m', 'base');
    git('checkout', '-b', 'fix');
    writeFileSync(join(dir, 'file.txt'), 'after\n');
    git('add', '.');
    git('commit', '-m', 'change');
    const transcript = join(dir, 'rollout-fixture.jsonl');
    writeFileSync(
      transcript,
      [
        { type: 'session_meta', payload: { id: 'bounded-fixture', cwd: dir } },
        {
          type: 'event_msg',
          timestamp: new Date().toISOString(),
          payload: { type: 'user_message', message: 'Change file.txt to after.' },
        },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    );
    const result = spawnSync(
      process.execPath,
      [
        resolve(import.meta.dir, '../src/cli.ts'),
        'prepare',
        '--base',
        'main',
        '--offline',
        '--session-file',
        transcript,
        '--json',
      ],
      { cwd: dir, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.run).toBeDefined();
    // The output names the run directory through its files. Read actual evidence.
    expect(result.stdout).toContain('COLLECTION_SCOPED');
    const receipt = JSON.parse(
      readFileSync(join(output.runDir, 'collection.json'), 'utf8'),
    );
    expect(receipt.scope).toBe('explicit-files');
    expect(receipt.complete).toBe(false);
    expect(receipt.selectedFiles).toEqual([transcript]);
    expect(receipt.issues.map((x: { code: string }) => x.code)).toContain(
      'COLLECTION_SCOPED',
    );
    const refresh = spawnSync(
      process.execPath,
      [
        resolve(import.meta.dir, '../src/cli.ts'),
        'digest',
        '--run',
        output.run,
        '--base',
        'main',
        '--offline',
        '--json',
      ],
      { cwd: dir, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    expect(refresh.status, refresh.stderr + refresh.stdout).toBe(0);
    expect(JSON.parse(refresh.stdout).collection.selectedFiles).toEqual([transcript]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
