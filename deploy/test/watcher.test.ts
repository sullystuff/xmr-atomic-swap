/**
 * The optional watcher (SPEC 11.6): its settings in the single settings file are held to the
 * watcher package's real keys and defaults; it is started only by its own command, on loopback;
 * and the UI server forwards `/watch/` to the one watcher the settings name.
 * The Solana RPC and the Monero nodes are loopback fakes; nothing is funded and nothing is sent.
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROGRAM_ID } from '@xmrswap/protocol';
import { DEFAULTS as WATCHER_DEFAULTS, loadConfig as loadWatcherConfig } from '@xmrswap/watcher';
import { parse as parseToml } from 'smol-toml';
import { afterEach, describe, expect, it } from 'vitest';
import { startBundle } from '../src/server.js';
import { ALL_SETTINGS, OTHER_ENV, WATCHER_SETTINGS, loadSettings, watcherToml } from '../src/settings.js';
import { watcherConfig } from '../src/watcher.js';
import { call, closeAll, closedPort, onClose, startFakeMonero, startFakeSolana } from './fakes.js';
import { tmp } from './tmp.js';

afterEach(closeAll);

const deployDir = fileURLToPath(new URL('..', import.meta.url));
const repo = (rel: string): string => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const sorted = (xs: Iterable<string>): string[] => [...xs].sort();
const name = (s: { table: string; key: string }): string => `${s.table}.${s.key}`;

describe('the watcher settings against the watcher package', () => {
  const src = readFileSync(repo('packages/watcher/src/config.ts'), 'utf8');
  const list = (text: string): string[] => [...text.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
  const top = list(/const TOP_KEYS = \[([^\]]+)\]/.exec(src)![1]!);
  const tables = Object.fromEntries([...(/const TABLE_KEYS[^{]*\{([\s\S]*?)\n\};/.exec(src)![1]!).matchAll(/([a-z_]+): \[([^\]]+)\]/g)].map((m) => [m[1]!, list(m[2]!)]));
  const real = [...top.filter((k) => !(k in tables)).map((k) => `watcher.${k}`), ...Object.entries(tables).flatMap(([t, keys]) => keys.map((k) => `watcher.${t}.${k}`))];

  it('documents every key the watcher accepts, and no key it does not', () => {
    expect(real.length).toBeGreaterThanOrEqual(36);
    expect(sorted(WATCHER_SETTINGS.map(name))).toEqual(sorted(real));
    // The watcher's own example file names the same keys.
    const example = parseToml(readFileSync(repo('packages/watcher/watcher.example.toml'), 'utf8')) as Record<string, unknown>;
    const inExample = Object.entries(example).flatMap(([k, v]) => (typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.keys(v).map((kk) => `watcher.${k}.${kk}`) : [`watcher.${k}`]));
    expect(sorted(inExample)).toEqual(sorted(real));
  });

  it('documents every WATCHER_* variable the watcher reads, and no other', () => {
    const inCode = new Set([...src.matchAll(/'(WATCHER_[A-Z_]+)'/g)].map((m) => m[1]!));
    // WATCHER_CONFIG names the watcher's own file (the bundle has its one file); WATCHER_PASSPHRASE is the default passphrase variable.
    expect(inCode.delete('WATCHER_CONFIG')).toBe(true);
    expect(inCode.delete('WATCHER_PASSPHRASE')).toBe(true);
    expect(OTHER_ENV.map((e) => e.env)).toContain('WATCHER_PASSPHRASE');
    expect(sorted(WATCHER_SETTINGS.filter((s) => s.env).map((s) => s.env))).toEqual(sorted(inCode));
    expect(new Set(ALL_SETTINGS.filter((s) => s.env).map((s) => s.env)).size).toBe(ALL_SETTINGS.filter((s) => s.env).length);
  });

  it('documents the defaults the watcher has', () => {
    const d = (table: string, key: string): unknown => parseToml(`v = ${WATCHER_SETTINGS.find((s) => s.table === table && s.key === key)!.defaultToml}`)['v'];
    expect(d('watcher', 'bind')).toBe(WATCHER_DEFAULTS.bind);
    expect(d('watcher', 'data_dir')).toBe(WATCHER_DEFAULTS.dataDir);
    expect(d('watcher', 'passphrase_env')).toBe(WATCHER_DEFAULTS.passphraseEnv);
    expect(d('watcher', 'network')).toBe(WATCHER_DEFAULTS.network);
    expect(d('watcher', 'poll_secs')).toBe(WATCHER_DEFAULTS.pollSecs);
    expect(d('watcher', 'max_swaps')).toBe(WATCHER_DEFAULTS.maxSwaps);
    expect(d('watcher', 'retention_days')).toBe(WATCHER_DEFAULTS.retentionDays);
    expect(d('watcher', 'stop_confirmations')).toBe(WATCHER_DEFAULTS.stopConfirmations);
    expect(d('watcher.margins', 'min_lead_secs')).toBe(WATCHER_DEFAULTS.minLeadSecs);
    expect(d('watcher.margins', 'attempt_timeout_secs')).toBe(WATCHER_DEFAULTS.attemptTimeoutSecs);
    expect(d('watcher.margins', 'request_max_age_secs')).toBe(WATCHER_DEFAULTS.requestMaxAgeSecs);
    expect(d('watcher.margins', 'request_clock_skew_secs')).toBe(WATCHER_DEFAULTS.requestClockSkewSecs);
    expect(d('watcher.rate_limit', 'requests_per_minute')).toBe(WATCHER_DEFAULTS.requestsPerMinute);
    expect(d('watcher.rate_limit', 'registrations_per_minute')).toBe(WATCHER_DEFAULTS.registrationsPerMinute);
    expect(d('watcher.rate_limit', 'max_body_bytes')).toBe(WATCHER_DEFAULTS.maxBodyBytes);
    expect(d('watcher.solana', 'rpc_url_env')).toBe(WATCHER_DEFAULTS.solana.rpcUrlEnv);
    expect(d('watcher.solana', 'commitment')).toBe(WATCHER_DEFAULTS.solana.commitment);
    expect(BigInt(d('watcher.solana', 'priority_fee_micro_lamports') as number)).toBe(WATCHER_DEFAULTS.solana.priorityFeeMicroLamports);
    expect(d('watcher.solana', 'max_compute_units')).toBe(WATCHER_DEFAULTS.solana.maxComputeUnits);
    expect(BigInt(d('watcher.solana', 'per_swap_limit_lamports') as number)).toBe(WATCHER_DEFAULTS.solana.perSwapLimit);
    expect(BigInt(d('watcher.solana', 'per_day_limit_lamports') as number)).toBe(WATCHER_DEFAULTS.solana.perDayLimit);
    expect(d('watcher.ethereum', 'rpc_url_env')).toBe(WATCHER_DEFAULTS.ethereum.rpcUrlEnv);
    expect(d('watcher.ethereum', 'read_tag')).toBe(WATCHER_DEFAULTS.ethereum.readTag);
    expect(d('watcher.ethereum', 'max_fee_per_gas_gwei')).toBe(WATCHER_DEFAULTS.ethereum.maxFeePerGasGwei);
    expect(d('watcher.ethereum', 'priority_fee_gwei')).toBe(WATCHER_DEFAULTS.ethereum.priorityFeeGwei);
    expect(BigInt(d('watcher.ethereum', 'per_swap_limit_wei') as string)).toBe(WATCHER_DEFAULTS.ethereum.perSwapLimit);
    expect(BigInt(d('watcher.ethereum', 'per_day_limit_wei') as string)).toBe(WATCHER_DEFAULTS.ethereum.perDayLimit);
    // The booleans and the one count without a named default: off and zero in the watcher's own loader.
    const base = loadWatcherConfig({ env: { SOLANA_RPC_URL: 'http://127.0.0.1:1/' }, toml: `[monero]\nnodes = ["http://127.0.0.1:18081"]\nown_node = true\n[solana]\nprogram_id = "${PROGRAM_ID}"\n` });
    expect([base.allowNonLoopback, base.debugLog, base.trustProxyHops]).toEqual([d('watcher', 'allow_non_loopback'), d('watcher', 'debug_log'), d('watcher', 'trust_proxy_hops')]);
  });

  it('the watcher itself accepts a file made of every documented key, and the bundle refuses an unknown one', () => {
    // Every key at its documented default, with the three values that have no usable default filled in.
    const lines: string[] = [];
    let current = '';
    for (const s of WATCHER_SETTINGS) {
      if (s.table !== current) {
        current = s.table;
        if (current !== 'watcher') lines.push(`[${current.replace('watcher.', '')}]`);
      }
      const value = name(s) === 'watcher.monero.nodes' ? '["http://127.0.0.1:18081", "http://127.0.0.1:28081"]' : name(s) === 'watcher.ethereum.contract' ? `"0x${'12'.repeat(20)}"` : s.defaultToml;
      lines.push(`${s.key} = ${value}`);
    }
    const cfg = loadWatcherConfig({ env: { SOLANA_RPC_URL: 'http://127.0.0.1:1/', ETHEREUM_RPC_URL: 'http://127.0.0.1:2/' }, toml: lines.join('\n') });
    expect(cfg.solana?.programId).toBe(PROGRAM_ID);
    expect(cfg.ethereum?.chainId).toBe(1);
    expect(cfg.allowedOrigins).toEqual([]);
    // Exact origins only, checked by the watcher's own loader.
    expect(() => loadWatcherConfig({ env: { SOLANA_RPC_URL: 'http://127.0.0.1:1/', ETHEREUM_RPC_URL: 'http://127.0.0.1:2/' }, toml: `allowed_origins = ["*"]\n${lines.join('\n')}`.replace('\nallowed_origins = []', '') })).toThrow(/allowed_origins/);
    expect(() => loadSettings({ toml: '[watcher]\nnot_a_setting = 1' })).toThrow(/unknown key "watcher.not_a_setting"/);
    expect(() => loadSettings({ toml: '[watcher.solana]\nrpc_url = "https://x.example"' })).toThrow(/unknown key "watcher.solana.rpc_url"/);
    expect(() => loadSettings({ toml: '[watcher.other]\nx = 1' })).toThrow(/unknown key "watcher.other"/);
  });

  it('fills in the pinned program id and the Monero nodes of [relay], and nothing else', () => {
    const s = loadSettings({ toml: '[relay]\nmonero_nodes = ["http://127.0.0.1:18081", "http://127.0.0.1:28081"]\n[watcher.solana]\n' });
    expect(parseToml(watcherToml(s))).toEqual({ solana: { program_id: PROGRAM_ID }, monero: { nodes: ['http://127.0.0.1:18081', 'http://127.0.0.1:28081'], own_node: false } });
    const cfg = watcherConfig(s, { SOLANA_RPC_URL: 'http://127.0.0.1:1/' });
    expect(cfg).toMatchObject({ bindHost: '127.0.0.1', bindPort: 8790, allowNonLoopback: false, moneroNodes: ['http://127.0.0.1:18081', 'http://127.0.0.1:28081'], ethereum: null });
    expect(cfg.dataDir).toBe(path.join(deployDir, 'watcher-data'));
    // What the file says wins over what the bundle would fill in.
    const own = loadSettings({ toml: '[relay]\nmonero_nodes = ["http://127.0.0.1:18081", "http://127.0.0.1:28081"]\n[watcher.monero]\nnodes = ["http://127.0.0.1:38081"]\nown_node = true\n[watcher.solana]\n' });
    expect(watcherConfig(own, { SOLANA_RPC_URL: 'http://127.0.0.1:1/' }).moneroNodes).toEqual(['http://127.0.0.1:38081']);
    // No chain table: the watcher is not configured, and saying so is not the bundle's start-up problem.
    expect(() => watcherConfig(loadSettings(), {})).toThrow(/add a \[watcher.solana\] or a \[watcher.ethereum\] table/);
    expect(() => watcherConfig(s, {})).toThrow(/SOLANA_RPC_URL/);
    expect(() => watcherConfig(loadSettings({ toml: '[relay]\nmonero_nodes = ["http://127.0.0.1:18081"]\n[watcher]\nbind = "0.0.0.0:8790"\n[watcher.solana]\n' }), { SOLANA_RPC_URL: 'http://127.0.0.1:1/' })).toThrow(/not a loopback address/);
  });
});

function run(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(deployDir, 'src/cli.ts'), ...args], { cwd: deployDir, env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  onClose(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await exited;
  });
  return { exited, out: () => out, err: () => err, kill: (sig: NodeJS.Signals) => void child.kill(sig) };
}
async function waitFor(p: ReturnType<typeof run>, text: string): Promise<void> {
  for (let i = 0; i < 600 && !p.out().includes(text); i++) if (await Promise.race([p.exited.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 100))])) break;
  if (!p.out().includes(text)) throw new Error(`never printed "${text}".\nstdout:\n${p.out()}\nstderr:\n${p.err()}`);
}
const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

async function setup() {
  const solana = await startFakeSolana();
  const nodes = [await startFakeMonero(), await startFakeMonero()];
  const watcherPort = await closedPort();
  const uiPort = await closedPort();
  const dir = tmp();
  const file = path.join(dir, 'xmrswap.toml');
  writeFileSync(
    file,
    ['[ui]', `listen = "127.0.0.1:${uiPort}"`, `releases = "${tmp()}"`, '[relay]', `bind = "127.0.0.1:${await closedPort()}"`, `tor_socks = "127.0.0.1:${await closedPort()}"`, `monero_nodes = ["${nodes[0]!.url}", "${nodes[1]!.url}"]`, '[watcher]', `bind = "127.0.0.1:${watcherPort}"`, `data_dir = "${path.join(dir, 'watcher-data')}"`, '[watcher.solana]', ''].join('\n'),
  );
  return { solana, nodes, watcherPort, uiPort, file, env: { XMRSWAP_SELFHOST_CONFIG: file, SOLANA_RPC_URL: `${solana.url}/?api-key=SECRET-KEY-123`, WATCHER_PASSPHRASE: 'a test passphrase, not a secret' } };
}

describe('pnpm --filter @xmrswap/deploy run watcher', () => {
  it('is never started by the bundle start command, even when it is configured', async () => {
    const f = await setup();
    const p = run(['start'], f.env);
    await waitFor(p, 'Press Ctrl-C to stop');
    expect(await listening(f.uiPort)).toBe(true);
    expect(await listening(f.watcherPort)).toBe(false);
    expect(p.out()).not.toContain('[watcher]');
    // With no upstream named, the UI server forwards nothing.
    const res = await call(f.uiPort, '/watch/v1/info');
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: 'no_watcher_configured' });
    expect((await call(f.uiPort, '/config.json')).json()).not.toHaveProperty('watcherUrl');
    const settings = run(['settings'], f.env);
    await settings.exited;
    expect(settings.out()).toContain('watcher service    configured in [watcher]; started only by "run watcher start"');
    p.kill('SIGTERM');
    expect(await p.exited).toBe(0);
    // And the package script for the bundle does not mention it.
    const pkg = JSON.parse(readFileSync(path.join(deployDir, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['start']).not.toContain('watcher');
    expect(pkg.scripts['watcher']).toBe('node scripts/ensure-ui.mjs --watcher && tsx src/cli.ts watcher');
    // Nor do the compose file or the systemd example start one or open a port for one.
    for (const f2 of ['compose.yaml', 'systemd/xmrswap-selfhost.service']) expect(readFileSync(path.join(deployDir, f2), 'utf8'), f2).not.toMatch(/watcher|8790/i);
  });

  it('starts on loopback from the single settings file, prints its keys, and answers; the UI server forwards /watch/ to it', async () => {
    const f = await setup();
    const w = run(['watcher', 'start'], f.env);
    await waitFor(w, 'Press Ctrl-C to stop');
    const keys = /solana ([1-9A-HJ-NP-Za-km-z]{32,44}), ethereum (0x[0-9a-fA-F]{40})/.exec(w.out())!;
    expect(keys, w.out()).not.toBeNull();
    expect(w.out()).toContain('It pauses a swap only; it cannot move funds.');
    expect(w.out() + w.err()).not.toContain('SECRET-KEY-123');
    expect(w.out() + w.err()).not.toContain('a test passphrase');

    // Its own API, on loopback only.
    const info = await call(f.watcherPort, '/watch/v1/info');
    expect(info.status).toBe(200);
    expect(info.json()).toMatchObject({ solana: keys[1], ethereum: keys[2], monero_nodes: 2 });
    // No origin is allowed by default: a page elsewhere gets no cross-origin header.
    expect((await call(f.watcherPort, '/watch/v1/info', { headers: { origin: 'https://swap.example.org' } })).headers['access-control-allow-origin']).toBeUndefined();

    // The same keys from `pubkey`, without the passphrase once the keystore exists.
    const { WATCHER_PASSPHRASE: _unused, ...noPass } = f.env;
    const pk = run(['watcher', 'pubkey'], noPass);
    expect(await pk.exited, pk.err()).toBe(0);
    expect(pk.out()).toContain(`solana    ${keys[1]}`);
    expect(pk.out()).toContain(`ethereum  ${keys[2]}`);

    const st = run(['watcher', 'status'], f.env);
    await st.exited;
    const status = JSON.parse(st.out()) as { running: boolean; watches: Record<string, number> | null };
    expect(status.running).toBe(true);
    expect(status.watches).not.toBeNull();

    // The page reaches it through the UI server: same origin, one fixed set of paths, nothing else.
    const settings = loadSettings({ env: { XMRSWAP_UI_LISTEN: '127.0.0.1:0', RELAY_BIND: '127.0.0.1:0', XMRSWAP_UI_RELEASES: tmp(), XMRSWAP_UI_WATCHER_UPSTREAM: `http://127.0.0.1:${f.watcherPort}` } });
    const bundle = await startBundle(settings, { relay: { logSink: () => {} } });
    onClose(() => bundle.close());
    const host = `127.0.0.1:${bundle.port}`;
    expect((await call(bundle.port, '/config.json', { headers: { host } })).json()).toMatchObject({ watcherUrl: `http://${host}` });
    const via = await call(bundle.port, '/watch/v1/info');
    expect(via.status).toBe(200);
    expect(via.json()).toMatchObject({ solana: keys[1], ethereum: keys[2] });
    expect(via.headers['cache-control']).toBe('no-store');
    // A watch request that is not one is refused by the watcher itself, and its refusal comes back unchanged.
    const bad = await call(bundle.port, '/watch/v1/swaps', { body: '{"v":2}', headers: { 'content-type': 'application/json' } });
    expect(bad.status).toBe(400);
    expect(bad.json()).toHaveProperty('error');
    expect((await call(bundle.port, '/watch/v1/swaps/unknownswap')).status).toBe(404);
    // Only the watcher's own routes are forwarded.
    for (const p of ['/watch/v2/info', '/watch/v1/', '/watch/v1/info/extra', '/watch/v1/swaps/a/b', '/watch/v1/..%2f..%2frelay']) expect((await call(bundle.port, p)).json(), p).toEqual({ error: 'not_found' });
    expect((await call(bundle.port, '/watch/v1/info', { method: 'DELETE' })).status).toBe(405);
    expect((await call(bundle.port, '/watch/v1/swaps', { body: Buffer.alloc(5000, 0x20) })).status).toBe(413);
    expect((await call(bundle.port, '/watch/v1/info', { headers: { host: 'evil.example' } })).status).toBe(421);

    w.kill('SIGTERM');
    expect(await w.exited).toBe(0);
    // With the watcher gone the UI server says so, and the status command reports it as not running.
    expect((await call(bundle.port, '/watch/v1/info')).json()).toEqual({ error: 'watcher_unreachable' });
    const down = run(['watcher', 'status'], f.env);
    expect(await down.exited).toBe(1);
    expect((JSON.parse(down.out()) as { running: boolean }).running).toBe(false);
  });

  it('refuses to start without a passphrase, without a chain, or on a public address', async () => {
    const f = await setup();
    const { WATCHER_PASSPHRASE: _unused, ...noPass } = f.env;
    const a = run(['watcher', 'start'], noPass);
    expect(await a.exited).toBe(2);
    expect(a.err()).toContain('WATCHER_PASSPHRASE (the watcher keystore passphrase) is not set');
    const b = run(['watcher', 'start'], { ...f.env, WATCHER_BIND: '0.0.0.0:8790' });
    expect(await b.exited).toBe(2);
    expect(b.err()).toContain('is not a loopback address');
    const c = run(['watcher', 'start'], { XMRSWAP_SELFHOST_CONFIG: '/dev/null', WATCHER_PASSPHRASE: 'x' });
    expect(await c.exited).toBe(2);
    expect(c.err()).toContain('add a [watcher.solana] or a [watcher.ethereum] table');
    expect(await listening(f.watcherPort)).toBe(false);
    const d = run(['watcher'], f.env);
    expect(await d.exited).toBe(2);
  });
});
