// The REAL watcher service (packages/watcher, SPEC 11.6) as its own process: the built CLI, a
// configuration file, a sealed keystore and a database under this package's state directory.
// Nothing here is a stand-in: the keys are the ones the service generated, and the only way the
// harness talks to it is the way a locker or an operator does (its HTTP API, its CLI).
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { EthWorld, SolWorld } from './chains.js';
import { type Proc, startProc } from './procs.js';
import { freePort, repoRoot, stateRoot, waitFor, runEnv } from './util.js';

const CLI = path.join(repoRoot, 'packages/watcher/dist/cli.js');
export const WATCHER_PASSPHRASE = 'e2e watcher passphrase: staple battery horse correct';

export interface WatchStatus {
  swap_ref: string;
  chain: string;
  status: string;
  reason: string | null;
  waiting_for: string | null;
  watching_until: number | null;
  freeze_decided: unknown;
  freeze_transactions: string[];
  ended_at: number | null;
}

export class WatcherService {
  proc: Proc | null = null;
  readonly dir: string;
  readonly configPath: string;
  url = '';
  /** The keys a swap names as watcher, as the service's own `pubkey` command prints them. */
  solana = '';
  ethereum = '';
  private port = 0;

  constructor(
    readonly sol: SolWorld,
    readonly eth: EthWorld | null,
    readonly moneroNodes: string[],
    readonly name = 'watcher',
  ) {
    this.dir = path.join(stateRoot, name);
    this.configPath = path.join(this.dir, 'watcher.toml');
  }

  private env(): NodeJS.ProcessEnv {
    return { ...runEnv(), PATH: process.env['PATH'], HOME: path.join(this.dir, 'home'), NODE_ENV: 'production', WATCHER_PASSPHRASE, E2E_WATCH_SOL: this.sol.url, ...(this.eth ? { E2E_WATCH_ETH: this.eth.url } : {}) };
  }

  /** Configuration, keystore (created by the service's own `pubkey`), fee balances. Does not start the service. */
  async prepare(): Promise<void> {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(path.join(this.dir, 'home'), { recursive: true });
    this.port = await freePort();
    this.url = `http://127.0.0.1:${this.port}`;
    writeFileSync(
      this.configPath,
      `# Written by the end-to-end harness. Loopback only.
bind = "127.0.0.1:${this.port}"
data_dir = "${path.join(this.dir, 'data')}"
passphrase_env = "WATCHER_PASSPHRASE"
network = "regtest"
poll_secs = 1
stop_confirmations = 2

[monero]
nodes = [${this.moneroNodes.map((n) => `"${n}"`).join(', ')}]

[rate_limit]
requests_per_minute = 600
registrations_per_minute = 60

[solana]
rpc_url_env = "E2E_WATCH_SOL"
program_id = "${this.sol.client.programId}"
genesis_hash = "${this.sol.genesis}"
${
  this.eth
    ? `
[ethereum]
rpc_url_env = "E2E_WATCH_ETH"
contract = "${this.eth.contract}"
chain_id = 31337
`
    : ''
}`,
    );
    const out = execFileSync(process.execPath, [CLI, 'pubkey', '--config', this.configPath], { env: this.env(), encoding: 'utf8' });
    const keys = JSON.parse(out) as { solana: string; ethereum: string };
    this.solana = keys.solana;
    this.ethereum = keys.ethereum;
    // A small fee balance and nothing else.
    await this.sol.fund(this.solana, 1_000_000_000n);
    if (this.eth) await this.eth.fund(this.ethereum, 10n ** 18n);
  }

  async start(): Promise<void> {
    this.proc = startProc(this.name, process.execPath, [CLI, 'start', '--config', this.configPath], { env: this.env(), logDir: this.dir });
    await waitFor('the watcher service to answer', async () => (await fetch(`${this.url}/watch/v1/info`).catch(() => null))?.ok, { timeoutMs: 60_000, intervalMs: 200, context: () => this.proc?.output().slice(-2000) });
  }
  /** SIGKILL, as a crash or a power cut: nothing is flushed. */
  async kill(): Promise<void> {
    await this.proc?.kill();
    this.proc = null;
  }
  async stop(): Promise<void> {
    await this.proc?.stop(5_000);
    this.proc = null;
  }

  async info(): Promise<{ solana: string; ethereum: string; max_swaps: number; monero_nodes: number }> {
    return (await fetch(`${this.url}/watch/v1/info`)).json() as Promise<{ solana: string; ethereum: string; max_swaps: number; monero_nodes: number }>;
  }
  async health(): Promise<Record<string, any>> {
    return (await fetch(`${this.url}/watch/v1/health`)).json() as Promise<Record<string, any>>;
  }
  /** What the service says about one swap; `null` when it has no watch under that reference. */
  async watch(ref: string): Promise<WatchStatus | null> {
    const res = await fetch(`${this.url}/watch/v1/swaps/${ref}`);
    return res.status === 404 ? null : ((await res.json()) as WatchStatus);
  }
  /**
   * The service's own `status` command: its exit code and what it printed. (Run without blocking this process: the
   * command asks the service for its health, and the service's second Monero node is a proxy that lives in this process.)
   */
  cliStatus(): Promise<{ code: number; out: any }> {
    return new Promise((resolve) => {
      execFile(process.execPath, [CLI, 'status', '--config', this.configPath], { env: this.env(), encoding: 'utf8' }, (err, stdout) => {
        let out: unknown = null;
        try {
          out = JSON.parse(stdout);
        } catch {
          // no output
        }
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out });
      });
    });
  }
  /** Lamports on the service's Solana fee key. */
  solBalance(): Promise<bigint> {
    return this.sol.balance(this.solana);
  }
}
