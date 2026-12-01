// One parent directory per test run, under the OS temp dir, for everything the run writes
// (data directories, SQLite files, keystores, configuration files). The teardown removes it,
// kills every process the run started and left alive, and fails the run if anything remains.
// Keystores written here hold test keys; they are treated as secrets all the same and never
// left behind.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const RUN_ROOT_ENV = 'XMRSWAP_WATCHER_TEST_ROOT';

/** Live processes that carry this run's marker in their environment: everything a worker spawned inherits it. */
function processesOfRun(root: string): number[] {
  const marker = `${RUN_ROOT_ENV}=${root}`;
  const out: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${entry}/environ`, 'utf8').split('\0').includes(marker)) continue;
      // The test runner's own helper processes (its workers, its watchdog) inherit the marker too; they are the runner's to stop, not a leak.
      if (/vitest/.test(readFileSync(`/proc/${entry}/cmdline`, 'utf8'))) continue;
      out.push(Number(entry));
    } catch {
      // Not ours to read, or gone meanwhile.
    }
  }
  return out;
}
const describe = (pid: number): string => {
  try {
    return `${pid} (${readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).slice(0, 4).map((a) => path.basename(a)).join(' ')})`;
  } catch {
    return String(pid);
  }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export default async function setup(): Promise<() => Promise<void>> {
  const root = mkdtempSync(path.join(tmpdir(), 'xmrswap-watcher-run-'));
  process.env[RUN_ROOT_ENV] = root;
  return async () => {
    // Workers have exited by now (vitest stops them before the global teardown), and what they stopped in
    // their own teardown (anvil, svm-rpc) gets a moment to finish exiting. What is left after that was leaked.
    let leaked = processesOfRun(root);
    for (let i = 0; i < 30 && leaked.length > 0; i++) {
      await sleep(100);
      leaked = processesOfRun(root);
    }
    const names = leaked.map(describe);
    for (const pid of leaked) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    let alive = processesOfRun(root);
    for (let i = 0; i < 50 && alive.length > 0; i++) {
      await sleep(100);
      alive = processesOfRun(root);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env[RUN_ROOT_ENV];
    const problems: string[] = [];
    if (existsSync(root)) problems.push(`the run's temp directory ${root} could not be removed`);
    if (alive.length > 0) problems.push(`processes started by the run are still alive after SIGKILL: ${alive.join(', ')}`);
    // A process that had to be killed here was leaked by a test: say so, the run is not clean.
    if (leaked.length > 0) problems.push(`the run left ${leaked.length} process(es) behind (killed now): ${names.join(', ')}`);
    if (problems.length > 0) throw new Error(`@xmrswap/watcher test teardown: ${problems.join('; ')}`);
  };
}
