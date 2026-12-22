/** The CLI deadline also covers adapters whose synchronous reads cannot cooperate. */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface CollectionOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
  nativeExit: number | null;
  signal: string | null;
  errorCode?: string;
  stage?: string;
  complete: boolean;
}
function linuxTree(pid: number): { pids: number[]; bytes: number } {
  const pids: number[] = [];
  let bytes = 0;
  const visit = (p: number) => {
    if (pids.includes(p) || pids.length >= 256) return;
    pids.push(p);
    try {
      const status = readFileSync(`/proc/${p}/status`, 'utf8');
      bytes += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024;
      for (const c of readFileSync(`/proc/${p}/task/${p}/children`, 'utf8')
        .trim()
        .split(/\s+/))
        if (c) visit(Number(c));
    } catch {
      /* exited between samples */
    }
  };
  visit(pid);
  return { pids, bytes };
}

export async function superviseCollection(
  command: string[],
  opts: {
    timeoutMs?: number;
    memoryBytes?: number;
    outputBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<CollectionOutcome> {
  const timeoutMs = opts.timeoutMs ?? 55_000;
  const memoryBytes = opts.memoryBytes ?? 384 * 1024 * 1024;
  const outputBytes = opts.outputBytes ?? 4 * 1024 * 1024;
  return await new Promise((resolve) => {
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    let output = 0;
    let failure: string | undefined;
    const known = new Set<number>();
    let hardKill: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(command[0]!, command.slice(1), {
      env: { ...process.env, TRACETOON_COLLECTION_WORKER: '1' },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          timeout: 1000,
          stdio: 'ignore',
        });
      } else {
        try {
          process.kill(-child.pid, signal);
        } catch {
          /* already exited */
        }
        for (const pid of known)
          try {
            process.kill(pid, signal);
          } catch {
            /* exited */
          }
      }
    };
    const fail = (code: string) => {
      if (failure) return;
      failure = code;
      kill('SIGTERM');
      hardKill = setTimeout(() => kill('SIGKILL'), 250);
    };
    const abort = () => fail('COLLECTION_CANCELLED');
    opts.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => fail('COLLECTION_SUPERVISOR_TIMEOUT'), timeoutMs);
    const monitor = setInterval(() => {
      if (process.platform !== 'linux' || !child.pid) return;
      const tree = linuxTree(child.pid);
      for (const p of tree.pids) known.add(p);
      if (tree.bytes >= memoryBytes) fail('COLLECTION_MEMORY_LIMIT');
    }, 50);
    const take = (chunk: Buffer, stream: 'stdout' | 'stderr') => {
      output += chunk.length;
      if (output > outputBytes) {
        fail('COLLECTION_OUTPUT_LIMIT');
        return;
      }
      if (stream === 'stdout') stdout.push(chunk);
      else stderr.push(chunk);
    };
    child.stdout.on('data', (b: Buffer) => take(b, 'stdout'));
    child.stderr.on('data', (b: Buffer) => take(b, 'stderr'));
    child.on('error', () => fail('COLLECTION_SPAWN_FAILED'));
    child.on('close', (nativeExit, signal) => {
      if (!failure && signal) failure = 'COLLECTION_WORKER_SIGNAL';
      clearTimeout(timer);
      clearInterval(monitor);
      if (hardKill) clearTimeout(hardKill);
      opts.signal?.removeEventListener('abort', abort);
      // Reap descendants even when the direct child exits first.
      kill('SIGKILL');
      resolve({
        stdout: failure ? '' : Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        nativeExit,
        signal,
        exitCode: failure ? 1 : (nativeExit ?? 1),
        complete: !failure && nativeExit === 0,
        ...(failure ? { errorCode: failure, stage: 'collection.supervise' } : {}),
      });
    });
    if (opts.signal?.aborted) abort();
  });
}
