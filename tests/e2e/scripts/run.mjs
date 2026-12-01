// `pnpm --filter @xmrswap/e2e test`: type-check, then every scenario, then a separate report of the
// known failures (tests that reproduce a bug recorded in BUGS.md; they are expected to fail and are
// kept so that the fix is noticed). Exit 0 = every ordinary scenario passed, every known failure
// still fails, and the run left nothing behind. The package script holds
// /tmp/xmrswap-integration.lock around all of it.
//
// Hygiene: everything a run creates lives under ONE parent, the state directory (chains, wallets,
// per-daemon and watcher data, keystores, logs, and the run's own temp directory, which TMPDIR
// points at for this process and every child). It is removed in a `finally`, whatever happened.
// Every process of the run carries the run's mark in its environment; after the run any process
// still carrying it is killed and reported, and the OS temp directory is checked for browser
// leftovers made since the run began. Either finding fails the run.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateRoot = process.env.E2E_STATE ?? path.join(root, '.state');
const osTmp = os.tmpdir();
const runId = `xmrswap-e2e-${process.pid}-${Date.now()}`;
const runTmp = path.join(stateRoot, 'tmp');
const started = Date.now();
process.env.XMR_BIN ??= path.join(process.env.HOME ?? '', 'monero');
const env = { ...process.env, E2E_STATE: stateRoot, E2E_RUN_ID: runId, TMPDIR: runTmp, TMP: runTmp, TEMP: runTmp };
const sh = (cmd, args, e = env) => spawnSync(cmd, args, { cwd: root, stdio: 'inherit', env: e }).status ?? 1;

/** Processes (of this user) that carry this run's mark, other than this one. */
function stragglers() {
  const out = [];
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d) && Number(d) !== process.pid)) {
    try {
      if (!readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`E2E_RUN_ID=${runId}`)) continue;
      out.push({ pid: Number(pid), cmd: readFileSync(`/proc/${pid}/cmdline`, 'latin1').replace(/\0/g, ' ').trim().slice(0, 160) });
    } catch {
      // gone, or not ours to read
    }
  }
  return out;
}
/** Browser leftovers in the OS temp directory that were made after this run began. */
function tempLeftovers() {
  const out = [];
  for (const name of existsSync(osTmp) ? readdirSync(osTmp) : []) {
    if (!/^(\.org\.chromium\.|\.com\.google\.Chrome\.|playwright|puppeteer)/.test(name)) continue;
    try {
      const st = statSync(path.join(osTmp, name));
      if (st.uid === process.getuid() && Math.max(st.birthtimeMs, st.ctimeMs) >= started) out.push(name);
    } catch {
      // gone
    }
  }
  return out;
}

const report = path.join(root, '.known-failures.json');
let code = 1;
let mins = '0.0';
const lines = [];
try {
  code = sh('node_modules/.bin/tsc', ['-p', 'tsconfig.json', '--noEmit']);
  if (code === 0) {
    rmSync(report, { force: true });
    rmSync(`${report}.observations`, { force: true });
    mkdirSync(runTmp, { recursive: true });
    const t0 = Date.now();
    code = sh('node_modules/.bin/vitest', ['run', ...process.argv.slice(2)], { ...env, E2E_KNOWN_FAILURES_REPORT: report });
    mins = ((Date.now() - t0) / 60000).toFixed(1);

    lines.push('\n================ known failures (bugs in other packages; see tests/e2e/BUGS.md) ================');
    if (existsSync(report)) {
      const rows = readFileSync(report, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      for (const r of rows) lines.push(`  ${r.stillFails ? 'STILL FAILS (expected)' : 'NOW PASSES: remove the marker and close the bug'}  ${r.bug}  ${r.title}`);
      if (rows.length === 0) lines.push('  none');
      if (rows.some((r) => !r.stillFails)) code = code || 1;
    } else lines.push('  none recorded in this run');
    if (existsSync(`${report}.observations`)) {
      lines.push('---------------- intermittent observations in this run (BUGS.md, not failures) ----------------');
      lines.push(readFileSync(`${report}.observations`, 'utf8').trimEnd());
    }
  }
} finally {
  rmSync(report, { force: true });
  rmSync(`${report}.observations`, { force: true });
  // Whatever the run started and did not stop: killed here, and counted against the run.
  const left = stragglers();
  for (const p of left) {
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  // The one parent of everything the run wrote. A failed run keeps its logs only when asked to.
  if (process.env.E2E_KEEP_LOGS) {
    rmSync(runTmp, { recursive: true, force: true });
    rmSync(path.join(stateRoot, 'monero'), { recursive: true, force: true });
  } else rmSync(stateRoot, { recursive: true, force: true });
  const temp = tempLeftovers();
  lines.push('================ what the run left behind ================');
  lines.push(left.length ? `  PROCESSES still running at the end (killed now):\n${left.map((p) => `    ${p.pid} ${p.cmd}`).join('\n')}` : '  processes: none');
  lines.push(temp.length ? `  IN ${osTmp} since the run began: ${temp.join(', ')}` : `  in ${osTmp}: nothing`);
  lines.push(`  state directory: ${existsSync(stateRoot) ? (process.env.E2E_KEEP_LOGS ? 'logs kept (E2E_KEEP_LOGS)' : 'STILL THERE') : 'removed'}`);
  if (left.length || temp.length || (existsSync(stateRoot) && !process.env.E2E_KEEP_LOGS)) code = code || 1;
  console.log(lines.join('\n'));
  console.log(`================ e2e ${code === 0 ? 'PASSED' : 'FAILED'} in ${mins} min ================`);
}
process.exit(code);
