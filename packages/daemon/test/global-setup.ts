// One parent directory per run for every temporary directory of the tests; removed at the end, and then nothing of
// this run may remain in the OS temp directory.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUN_PARENT_ENV, RUN_PARENT_PREFIX } from './tmp.js';

/** Names this package's tests have ever used for temporary directories directly under the OS temp directory. */
const OURS = /^xmrswap-(daemon|ks|tor)-/;

export default function setup(): () => void {
  const before = new Set(readdirSync(os.tmpdir()));
  const parent = mkdtempSync(path.join(os.tmpdir(), RUN_PARENT_PREFIX));
  process.env[RUN_PARENT_ENV] = parent;
  return () => {
    rmSync(parent, { recursive: true, force: true });
    delete process.env[RUN_PARENT_ENV];
    // Other runs' parents (another checkout, a run in parallel) are theirs to remove; everything else of ours that
    // appeared during this run is a leak.
    const left = readdirSync(os.tmpdir()).filter((name) => OURS.test(name) && !before.has(name) && (name === path.basename(parent) || !name.startsWith(RUN_PARENT_PREFIX)));
    if (left.length > 0) throw new Error(`the tests left ${left.length} temporary director${left.length === 1 ? 'y' : 'ies'} in ${os.tmpdir()}: ${left.slice(0, 5).join(', ')}`);
  };
}
