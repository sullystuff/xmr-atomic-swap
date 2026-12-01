// The two chains of the harness, both on loopback and both throw-away:
//   - Solana: the built program inside tools/svm-rpc (an in-memory LiteSVM behind JSON-RPC; not a
//     validator, not a cluster), initialised, with a mock USDC mint.
//   - Ethereum: a local anvil (chain id 31337, never a fork) with the contract deployed behind its
//     proxy by WP3's anvil-only forge script, and its mock USDC.
// Time is driven explicitly with `advance`. svm-rpc's clock moves only on `svm_warp`. anvil is started
// with `--block-time 1`: a block every second from the first, so the `finalized` tag (two blocks behind
// the head here) keeps moving by itself. `startEthProxy` puts a JSON-RPC proxy in front of it that can
// hold `finalized` back for one party, which is how a realistic finality delay is played.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Connection, PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import { type Address, type Hex, PROGRAM_ID, base58Decode } from '@xmrswap/protocol';
import { type EthCall, type EthTransport, EthereumClient, SolanaClient, type SolanaSigner, type SolanaTransport, type SwapView, ata, connectionTransport, hex0x, seedSigner, treasuryPda, treasuryVaultPda } from '@xmrswap/sdk';
import { type SvmRpc, startSvmRpc } from '@xmrswap/svm-rpc';
import { encodeFunctionData, parseAbi } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { type Proc, startProc } from './procs.js';
import { fill, freePort, jsonRpc, repoRoot, waitFor } from './util.js';

const SO = process.env['XMR_SWAP_SO'] ?? path.join(repoRoot, 'solana/program/target/deploy/xmr_swap.so');
/** anvil's first development account: the unlocked sender of the deploy script. Only its address is used. */
const DEPLOYER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
export const USDC_ABI = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function setBlacklisted(address who, bool on)',
  'function blacklist(address who)',
  'function unBlacklist(address who)',
]);
export const ETH_NATIVE = '0x0000000000000000000000000000000000000000' as Address;

// ------------------------------------------------------------------ Solana

export interface SolWorld {
  svm: SvmRpc;
  url: string;
  transport: SolanaTransport;
  client: SolanaClient;
  usdc: string;
  genesis: string;
  admin: SolanaSigner;
  /** `set_caps` by the admin (SPEC 11.1): index 0 SOL (lamports), 1 USDC. A fresh program opens nothing until this ran. */
  setCaps(maxSwap: [bigint, bigint], maxOpen: [bigint, bigint], on?: boolean): Promise<void>;
  /** `set_fee` by the admin (Amendment 2): the protocol fee in force, in basis points. 0 on a fresh deployment; the ceiling is 5. */
  setFee(bps: number): Promise<void>;
  feeBps(): Promise<number>;
  taker: SolanaSigner;
  taker2: SolanaSigner;
  stranger: SolanaSigner;
  rent0: bigint;
  now(): Promise<bigint>;
  warp(secs: number | bigint): Promise<void>;
  warpTo(t: bigint): Promise<void>;
  send(ixs: TransactionInstruction[], signers: SolanaSigner[]): Promise<string>;
  swap(ref: string): Promise<SwapView | null>;
  balance(pubkey: string): Promise<bigint>;
  /** USDC of an owner's associated token account (0 when it has none). */
  usdcBalance(owner: string): Promise<bigint>;
  /** What the protocol treasury holds: lamports above rent, and USDC in its vault. */
  treasury(): Promise<{ sol: bigint; usdc: bigint }>;
  fund(pubkey: string, lamports?: bigint, usdc?: bigint): Promise<void>;
  stop(): Promise<void>;
}

/** Caps wide enough that no ordinary scenario meets them. */
export const WIDE_CAPS = { sol: [10_000n * 1_000_000_000n, 1_000_000n * 1_000_000_000n], usdc: [1_000_000n * 1_000_000n, 100_000_000n * 1_000_000n] } as const;

export async function startSolana(o: { caps?: 'wide' | 'unset'; feeBps?: number } = {}): Promise<SolWorld> {
  if (!existsSync(SO)) throw new Error(`e2e: ${SO} is missing; build it with \`cd solana/program && cargo build-sbf\``);
  // Chain time starts at the wall clock, so clock-skew warnings appear only after a test warped far ahead.
  const svm = await startSvmRpc({ programs: [{ programId: PROGRAM_ID, soPath: SO }], unixTimestamp: Math.floor(Date.now() / 1000) });
  const transport = connectionTransport(new Connection(svm.url, 'confirmed'), { subscriptions: false });
  const [admin, taker, stranger, taker2] = [1, 5, 6, 7].map((n) => seedSigner(fill(n))) as [SolanaSigner, SolanaSigner, SolanaSigner, SolanaSigner];
  for (const s of [admin, taker, stranger, taker2]) await svm.airdrop(s.publicKey, 1_000_000_000_000n);
  await svm.setUpgradeAuthority(PROGRAM_ID, admin.publicKey);
  const usdc = await svm.createMint(6, admin.publicKey);
  for (const s of [taker, taker2]) await svm.mintTo(usdc, s.publicKey, 1_000_000_000_000n);
  const client = new SolanaClient({ transport, programId: PROGRAM_ID, usdcMint: usdc, subscriptions: false });
  const genesis = await transport.getGenesisHash();
  const send = (ixs: TransactionInstruction[], signers: SolanaSigner[]) => client.sendAndConfirm(ixs, signers, { intervalMs: 20 });
  await send([client.program.initialize({ authority: admin.publicKey, usdcMint: usdc, clusterTag: base58Decode(genesis), treasuryAuthority: admin.publicKey, splitMode: 0 })], [admin]);
  const rent0 = await transport.getMinimumBalanceForRentExemption(0);
  const tokenAmount = async (account: string): Promise<bigint> => {
    const a = await transport.getAccount(account);
    return a && a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : 0n;
  };
  const treasuryKey = treasuryPda(PROGRAM_ID).toBase58();
  const treasuryBase = (await transport.getAccount(treasuryKey))?.lamports ?? 0n;
  const w: SolWorld = {
    svm, url: svm.url, transport, client, usdc, genesis, admin, taker, taker2, stranger, rent0,
    now: () => client.chainTime(),
    warp: async (secs) => void (await svm.warp(Number(secs))),
    async warpTo(t) {
      const now = await client.chainTime();
      if (t > now) await svm.warp(Number(t - now));
    },
    send,
    setCaps: async (maxSwap, maxOpen, on = true) => void (await send([client.program.setCaps(admin.publicKey, { capsOn: on, maxSwap, maxOpen })], [admin])),
    setFee: async (bps) => void (await send([client.program.setFee(admin.publicKey, bps)], [admin])),
    feeBps: async () => (await client.getFee()).feeBps,
    swap: (ref) => client.getSwap(ref),
    balance: async (pubkey) => (await transport.getAccount(pubkey))?.lamports ?? 0n,
    usdcBalance: (owner) => tokenAmount(ata(owner, usdc).toBase58()),
    treasury: async () => ({ sol: ((await transport.getAccount(treasuryKey))?.lamports ?? 0n) - treasuryBase, usdc: await tokenAmount(treasuryVaultPda(PROGRAM_ID, usdc).toBase58()) }),
    async fund(pubkey, lamports = 1_000_000_000_000n, usdcAmount = 0n) {
      if (lamports > 0n) await svm.airdrop(pubkey, lamports);
      await svm.mintTo(usdc, pubkey, usdcAmount);
    },
    stop: () => svm.stop(),
  };
  // Blocks keep coming, as on a cluster (about 2.5 a second). In svm-rpc the slot and the block height move only when a
  // transaction lands or the clock is warped; a chain whose height stands still never lets a blockhash expire, and the daemon
  // (rightly) decides the fate of an unconfirmed transaction by block height. A key of its own sends itself one lamport.
  const ticker = seedSigner(fill(250));
  await svm.airdrop(ticker.publicKey, 1_000_000_000_000n);
  let ticking = false;
  let n = 0;
  const tick = setInterval(() => {
    if (ticking) return;
    ticking = true;
    const key = new PublicKey(ticker.publicKey);
    client.send([SystemProgram.transfer({ fromPubkey: key, toPubkey: key, lamports: 1 + (n++ % 1000) })], [ticker]).catch(() => undefined).finally(() => (ticking = false));
  }, 400);
  tick.unref();
  const stopSvm = w.stop;
  w.stop = async () => {
    clearInterval(tick);
    await stopSvm();
  };
  if (o.caps !== 'unset') await w.setCaps([WIDE_CAPS.sol[0], WIDE_CAPS.usdc[0]], [WIDE_CAPS.sol[1], WIDE_CAPS.usdc[1]]);
  // A fresh deployment charges no protocol fee; a world that wants one says so.
  if (o.feeBps) await w.setFee(o.feeBps);
  return w;
}

// ------------------------------------------------------------------ Ethereum

export interface EthWorld {
  url: string;
  proc: Proc;
  transport: EthTransport;
  client: EthereumClient;
  contract: Address;
  usdc: Address;
  treasury: Address;
  taker: PrivateKeyAccount;
  taker2: PrivateKeyAccount;
  /** A wallet no other scenario uses (for scenarios that need a browser profile with no earlier swaps on its wallet). */
  taker3: PrivateKeyAccount;
  stranger: PrivateKeyAccount;
  rpc<T = unknown>(method: string, params?: unknown[]): Promise<T>;
  now(): Promise<bigint>;
  advance(secs: number | bigint): Promise<void>;
  advanceTo(t: bigint): Promise<void>;
  /** Mine until the `finalized` tag has passed the current head. */
  finalize(): Promise<void>;
  /** Simulate, sign, send and wait for the receipt. */
  send(call: EthCall, from: PrivateKeyAccount, opts?: { secret?: boolean }): Promise<Hex>;
  swap(id: Uint8Array): Promise<SwapView | null>;
  balance(a: string): Promise<bigint>;
  usdcBalance(a: string): Promise<bigint>;
  usdcApprove(from: PrivateKeyAccount, amount: bigint): Promise<void>;
  setBlacklisted(who: string, on: boolean): Promise<void>;
  treasuryAccrued(): Promise<{ eth: bigint; usdc: bigint }>;
  fund(a: string, wei?: bigint, usdc?: bigint): Promise<void>;
  /** A call sent by the contract's owner (anvil's first account, unlocked), mined before this returns. */
  asOwner(call: EthCall): Promise<void>;
  /** `setCaps` by the owner (SPEC 11.1); `token` is ETH_NATIVE or the USDC address. */
  setCaps(token: Address, maxSwap: bigint, maxOpen: bigint): Promise<void>;
  /** `setFeeBps` by the owner (Amendment 2). The deploy script leaves 0. */
  setFee(bps: number): Promise<void>;
  feeBps(): Promise<number>;
  stop(): Promise<void>;
}

export const ethAccount = (n: number): PrivateKeyAccount => privateKeyToAccount(hex0x(fill(n)));

export async function startEthereum(o: { caps?: 'wide' | 'unset'; feeBps?: number } = {}): Promise<EthWorld> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  // --slots-in-an-epoch 1: `safe` is one block and `finalized` two blocks behind the head, so finality
  // costs seconds, not the 64 blocks of the default. --block-time 1: blocks keep coming on their own.
  const proc = startProc('anvil', process.env['ANVIL'] ?? 'anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--slots-in-an-epoch', '1', '--block-time', '1', '--silent']);
  const rpc = <T = unknown>(method: string, params: unknown[] = []): Promise<T> => jsonRpc<T>(url, method, params);
  await waitFor('anvil', async () => (await rpc<string>('eth_chainId')) === '0x7a69', { timeoutMs: 30_000, intervalMs: 100 });
  // XMRSWAP_DEPLOY_OUT=-: the script writes no file; the addresses are read from its output.
  const out = execFileSync('forge', ['script', 'script/DeployAnvil.s.sol', '--rpc-url', url, '--broadcast', '--unlocked', '--sender', DEPLOYER], { cwd: path.join(repoRoot, 'ethereum'), env: { ...process.env, XMRSWAP_DEPLOY_OUT: '-' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const addr = (label: string): Address => {
    const m = new RegExp(`${label}:\\s+(0x[0-9a-fA-F]{40})`).exec(out);
    if (!m) throw new Error(`the deploy script did not print ${label}:\n${out}`);
    return m[1]!.toLowerCase() as Address;
  };
  const contract = addr('XmrSwap proxy');
  const usdc = addr('USDC');
  const treasury = addr('treasury');
  const transport: EthTransport = { request: ({ method, params }) => rpc(method, (params as unknown[]) ?? []) };
  const client = new EthereumClient({ transport, contract });
  await client.verifyChainId(31337);
  const [taker, stranger, taker2, taker3] = [14, 15, 16, 17].map(ethAccount) as [PrivateKeyAccount, PrivateKeyAccount, PrivateKeyAccount, PrivateKeyAccount];
  const read = async (to: string, data: Hex): Promise<bigint> => BigInt(await rpc<Hex>('eth_call', [{ to, data }, 'latest']));
  const SWAP_ABI = parseAbi(['function treasuryAccrued(address token) view returns (uint256)']);
  const w: EthWorld = {
    url, proc, transport, client, contract, usdc, treasury, taker, taker2, taker3, stranger, rpc,
    now: () => client.chainTime('latest'),
    async advance(secs) {
      await rpc('evm_increaseTime', [`0x${BigInt(secs).toString(16)}`]);
      await rpc('evm_mine', []);
    },
    async advanceTo(t) {
      const now = await client.chainTime('latest');
      if (t > now) await w.advance(t - now);
    },
    finalize: async () => void (await rpc('anvil_mine', ['0x3', '0x1'])),
    async send(call, from, opts = {}) {
      const hash = await client.send(call, from, opts);
      await client.waitMined(hash, { intervalMs: 100 });
      return hash;
    },
    swap: (id) => client.getSwap(id, 'latest'),
    balance: async (a) => BigInt(await rpc<string>('eth_getBalance', [a, 'latest'])),
    usdcBalance: (a) => read(usdc, encodeFunctionData({ abi: USDC_ABI, functionName: 'balanceOf', args: [a as Address] })),
    async usdcApprove(from, amount) {
      await w.send({ to: usdc, data: encodeFunctionData({ abi: USDC_ABI, functionName: 'approve', args: [contract, amount] }), value: 0n }, from);
    },
    async setBlacklisted(who, on) {
      await w.send({ to: usdc, data: encodeFunctionData({ abi: USDC_ABI, functionName: 'setBlacklisted', args: [who as Address, on] }), value: 0n }, stranger);
    },
    treasuryAccrued: async () => ({
      eth: await read(contract, encodeFunctionData({ abi: SWAP_ABI, functionName: 'treasuryAccrued', args: [ETH_NATIVE] })),
      usdc: await read(contract, encodeFunctionData({ abi: SWAP_ABI, functionName: 'treasuryAccrued', args: [usdc] })),
    }),
    async fund(a, wei = 1000n * 10n ** 18n, usdcAmount = 0n) {
      if (wei > 0n) await rpc('anvil_setBalance', [a, `0x${wei.toString(16)}`]);
      if (usdcAmount > 0n) await w.send({ to: usdc, data: encodeFunctionData({ abi: USDC_ABI, functionName: 'mint', args: [a as Address, usdcAmount] }), value: 0n }, stranger);
    },
    async asOwner(call) {
      const hash = await rpc<Hex>('eth_sendTransaction', [{ from: DEPLOYER, to: call.to, data: call.data, value: `0x${(call.value ?? 0n).toString(16)}` }]);
      await client.waitMined(hash, { intervalMs: 100 });
    },
    setCaps: (token, maxSwap, maxOpen) => w.asOwner(client.contract.setCaps(token, maxSwap, maxOpen)),
    setFee: (bps) => w.asOwner(client.contract.setFeeBps(bps)),
    feeBps: async () => (await client.getFee('latest')).feeBps,
    stop: () => proc.stop(2_000),
  };
  // The deploy script leaves explicit caps (100 ETH / 1,000 ETH, 250,000 / 2,500,000 USDC) with the switch on.
  // 'unset' puts back what a real fresh deployment has: switch on, every cap zero.
  if (o.caps === 'unset') for (const t of [ETH_NATIVE, usdc]) await w.setCaps(t, 0n, 0n);
  if (o.feeBps) await w.setFee(o.feeBps);
  await w.fund(stranger.address);
  for (const a of [taker, taker2, taker3]) await w.fund(a.address, 1000n * 10n ** 18n, 1_000_000_000_000n);
  return w;
}

// ------------------------------------------------------------------ finality as one party sees it

export interface EthProxy {
  url: string;
  /** While set, `finalized` and `safe` never name a block above this one for whoever reads through the proxy. */
  heldAt: bigint | null;
  /** Hold finality at the current head: nothing mined from now on becomes final for this reader until `release`. */
  hold(): Promise<bigint>;
  release(): void;
  close(): Promise<void>;
}

/** A pass-through JSON-RPC proxy in front of anvil (with CORS, so a page can use it) that can hold the finality tags back. */
export async function startEthProxy(target: string): Promise<EthProxy> {
  const http = await import('node:http');
  const p: EthProxy = { url: '', heldAt: null, hold: async () => 0n, release: () => undefined, close: async () => undefined };
  const call = async (body: unknown): Promise<any> => (await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  const rewrite = async (req: { method?: string; params?: unknown[] }): Promise<void> => {
    if (p.heldAt === null || !Array.isArray(req.params)) return;
    const real = BigInt(((await call({ jsonrpc: '2.0', id: 0, method: 'eth_getBlockByNumber', params: ['finalized', false] })) as { result: { number: string } }).result.number);
    const tag = `0x${(real < p.heldAt ? real : p.heldAt).toString(16)}`;
    const swap = (v: unknown): unknown => (v === 'finalized' || v === 'safe' ? tag : v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, k === 'toBlock' || k === 'fromBlock' || k === 'blockNumber' ? swap(x) : x])) : v);
    req.params = req.params.map(swap);
  };
  const server = http.createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (req.method === 'OPTIONS') return void res.writeHead(204, cors).end();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { method?: string; params?: unknown[] } | { method?: string; params?: unknown[] }[];
          for (const r of Array.isArray(body) ? body : [body]) await rewrite(r);
          const out = await call(body);
          res.writeHead(200, { ...cors, 'content-type': 'application/json' });
          res.end(JSON.stringify(out));
        } catch {
          res.writeHead(502, cors).end();
        }
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  p.hold = async () => {
    p.heldAt = BigInt(((await call({ jsonrpc: '2.0', id: 0, method: 'eth_blockNumber', params: [] })) as { result: string }).result);
    return p.heldAt;
  };
  p.release = () => void (p.heldAt = null);
  p.close = () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  return p;
}

// ------------------------------------------------------------------ the daemon's Solana endpoint, with a fault

export interface SolProxy {
  url: string;
  /** While set, a `sendTransaction` is neither forwarded nor answered: the sender has signed and journaled it, and it never reaches the chain. */
  holdSends: boolean;
  /** How many sends are being held right now. */
  held: number;
  /** Drop every held send (their connections are closed unanswered) and stop holding. */
  drop(): void;
  close(): Promise<void>;
}
/** A pass-through JSON-RPC proxy in front of svm-rpc that can swallow transaction sends (a network that fails at the worst moment). */
export async function startSolProxy(target: string): Promise<SolProxy> {
  const http = await import('node:http');
  const p: SolProxy = { url: '', holdSends: false, held: 0, drop: () => undefined, close: async () => undefined };
  const parked = new Set<import('node:http').ServerResponse>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (p.holdSends && raw.includes('"sendTransaction"')) {
        parked.add(res);
        p.held = parked.size;
        return;
      }
      fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw }).then(
        async (up) => void res.writeHead(up.status, { 'content-type': 'application/json' }).end(Buffer.from(await up.arrayBuffer())),
        () => void res.writeHead(502).end(),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  p.drop = () => {
    p.holdSends = false;
    for (const res of parked) res.destroy();
    parked.clear();
    p.held = 0;
  };
  p.close = () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  return p;
}
