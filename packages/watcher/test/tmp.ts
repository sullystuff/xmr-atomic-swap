// The only way a test gets a directory: under the run's parent (test/global-setup.ts), removed
// when the test file ends, whether its tests passed, failed, or "killed" a service on purpose.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll } from 'vitest';

const ROOT_ENV = 'XMRSWAP_WATCHER_TEST_ROOT';
const made: string[] = [];

/** The run's parent directory. Tests run only through vitest with the global setup. */
export function runRoot(): string {
  const root = process.env[ROOT_ENV];
  if (!root || !existsSync(root)) throw new Error('no test run directory: run the tests through the package scripts (vitest with test/global-setup.ts)');
  return root;
}
/** A fresh private directory for this test file, removed when the file's tests end. */
export function tmpDir(label: string): string {
  const dir = mkdtempSync(path.join(runRoot(), `${label}-`));
  made.push(dir);
  return dir;
}
/** The environment a child process of a test gets: minimal, plus the run marker the global teardown finds leaked processes by. */
export const childEnv = (extra: Record<string, string> = {}): Record<string, string> => ({ PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', [ROOT_ENV]: runRoot(), ...extra });

afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
