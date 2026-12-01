/**
 * Temporary directories of the tests (data directories, SQLite files, keystores, configuration
 * files). Every one is created under ONE parent directory per run, removed when the test file
 * that made it finishes (`test/setup.ts`, also when a test fails or a simulated daemon was
 * "killed"), and the parent itself is removed by the global teardown, which then checks that
 * nothing of this run is left in the OS temp directory (`test/global-setup.ts`).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RUN_PARENT_ENV = 'XMRSWAP_DAEMON_TEST_TMP';
export const RUN_PARENT_PREFIX = 'xmrswap-daemon-run-';
const created: string[] = [];
let ownParent: string | null = null;

/** The per-run parent: made by the global setup; made here (and removed with this file's directories) when a file runs without it. */
function parent(): string {
  const fromSetup = process.env[RUN_PARENT_ENV];
  if (fromSetup) {
    mkdirSync(fromSetup, { recursive: true });
    return fromSetup;
  }
  ownParent ??= mkdtempSync(path.join(os.tmpdir(), RUN_PARENT_PREFIX));
  return ownParent;
}
/** A fresh directory for one test, inside the run's parent. */
export function testDir(prefix: string): string {
  const dir = mkdtempSync(path.join(parent(), prefix));
  created.push(dir);
  return dir;
}
/** Remove every directory this test file made. Open database files do not prevent it. */
export function removeTestDirs(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (ownParent) {
    rmSync(ownParent, { recursive: true, force: true });
    ownParent = null;
  }
}
