import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexAdapter } from '../src/integrations/codex/trace.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tracetoon-stream-'));
  dirs.push(dir);
  const file = join(dir, 'rollout-stream.jsonl');
  writeFileSync(
    file,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'stream-fixture', cwd: dir },
    }) + '\n',
  );
  return { dir, file };
}
function prompt(file: string, text: string) {
  appendFileSync(
    file,
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'user_message', message: text },
    }) + '\n',
  );
}
function padding(file: string, mib: number) {
  const line =
    JSON.stringify({ type: 'token_usage_record', padding: ' '.repeat(16 * 1024) }) + '\n';
  for (let n = 0; n < Math.ceil((mib * 1024 * 1024) / line.length); n++)
    appendFileSync(file, line);
}
function read(file: string, root: string) {
  const omissions: string[] = [];
  const refs = codexAdapter.discover({
    roots: [root],
    sinceMs: 0,
    sessionFiles: [file],
    onOmission: (e) => omissions.push(e.message),
  });
  expect(refs).toHaveLength(1);
  expect(omissions).toEqual([]);
  return codexAdapter.read(refs[0]!);
}
test('a real-sized plain session retains evidence before and after the former 8 MiB cutoff', () => {
  const { dir, file } = fixture();
  prompt(file, 'Keep the original requirement.');
  padding(file, 9);
  prompt(file, 'The final correction follows the large tool output.');
  const session = read(file, dir);
  expect(session.records.filter((r) => r.kind === 'prompt').map((r) => r.text)).toEqual([
    'Keep the original requirement.',
    'The final correction follows the large tool output.',
  ]);
  expect(session.warnings).toEqual([]);
});
test('an oversized JSONL record does not discard later session evidence', () => {
  const { dir, file } = fixture();
  appendFileSync(
    file,
    JSON.stringify({ type: 'response_item', padding: 'x'.repeat(2 * 1024 * 1024) }) +
      '\n',
  );
  prompt(file, 'Evidence after the oversized record.');
  const session = read(file, dir);
  expect(JSON.stringify(session.records)).toContain(
    'Evidence after the oversized record.',
  );
  expect(session.warnings.join('\n')).toContain(
    'COLLECTION_RECORD_LIMIT [collection.read.line]',
  );
});
test('bounded windows retain original and recent evidence from sessions beyond the input budget', () => {
  const { dir, file } = fixture();
  prompt(file, 'Original requirement in the first window.');
  padding(file, 34);
  prompt(file, 'Final verification in the last window.');
  const session = read(file, dir);
  expect(JSON.stringify(session.records)).toContain(
    'Original requirement in the first window.',
  );
  expect(JSON.stringify(session.records)).toContain(
    'Final verification in the last window.',
  );
  expect(session.warnings.join('\n')).toContain(
    'COLLECTION_WINDOWED [collection.read.window]',
  );
});
test('retained evidence has a byte and count bound and keeps recent corrections', () => {
  const { dir, file } = fixture();
  for (let n = 0; n < 10000; n++) prompt(file, `${n}: ${'e'.repeat(1000)}`);
  prompt(file, 'Latest correction must survive retention.');
  const session = read(file, dir);
  expect(Buffer.byteLength(JSON.stringify(session.records))).toBeLessThan(
    8 * 1024 * 1024 + 4096,
  );
  expect(session.records.length).toBeLessThanOrEqual(4096);
  expect(JSON.stringify(session.records)).toContain(
    'Latest correction must survive retention.',
  );
  expect(session.warnings.join('\n')).toContain(
    'COLLECTION_RECORD_RETENTION [collection.parse.retain]',
  );
});

test('UTF-8 and unterminated final records survive chunk boundaries', () => {
  const { dir, file } = fixture();
  prompt(file, '🔭'.repeat(20000));
  appendFileSync(
    file,
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'user_message', message: 'last record 🔭' },
    }),
  );
  const session = read(file, dir);
  expect(session.records.filter((r) => r.kind === 'prompt').map((r) => r.text)).toEqual([
    '🔭'.repeat(20000),
    'last record 🔭',
  ]);
  expect(session.warnings).toEqual([]);
});
test('an omitted middle window cannot pair an earlier call with a later result', () => {
  const { dir, file } = fixture();
  appendFileSync(
    file,
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'cross-gap',
        arguments: JSON.stringify({ cmd: 'must not be paired' }),
      },
    }) + '\n',
  );
  padding(file, 34);
  appendFileSync(
    file,
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'cross-gap',
        output: 'Process exited with code 0',
      },
    }) + '\n',
  );
  prompt(file, 'Recent evidence still survives.');
  const session = read(file, dir);
  expect(session.records.some((r) => r.kind === 'command')).toBe(false);
  expect(JSON.stringify(session.records)).toContain('Recent evidence still survives.');
});
test('code-mode calls retain source and output without inventing a shell exit', () => {
  const { dir, file } = fixture();
  for (const payload of [
    {
      type: 'custom_tool_call',
      name: 'functions.exec',
      call_id: 'code',
      input: 'text(await tools.exec_command({cmd: "git status"}));',
    },
    {
      type: 'custom_tool_call_output',
      call_id: 'code',
      output: '{"exit_code":0,"output":"fixture"}',
    },
  ])
    appendFileSync(file, JSON.stringify({ type: 'response_item', payload }) + '\n');
  const session = read(file, dir);
  const command = session.records.find((r) => r.kind === 'command');
  expect(command?.kind === 'command' && command.cmd).toContain('functions.exec');
  expect(command?.kind === 'command' && command.output).toContain('fixture');
  expect(command?.kind === 'command' && command.isError).toBeUndefined();
});
