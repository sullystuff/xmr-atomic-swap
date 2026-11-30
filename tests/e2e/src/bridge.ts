// The wXMR bridge as the test chain can honestly have it: its ACCOUNTS, written into svm-rpc at
// the bridge's own addresses in the layouts its IDL gives (packages/rebalancer/vendor, read
// through the package's own IDL reader). There is no bridge PROGRAM here: no instruction of the
// bridge can execute on this chain, and nothing in this file pretends one did. What these
// accounts make possible is the daemon's read-only probe, against a bridge that looks right and
// against ones that are deliberately wrong.
//
// Also here: the loopback HTTPS proxy the daemon is given, so that no request of a venue adapter
// (the bridge's DEX leg asks Jupiter over HTTPS) can leave this machine. It refuses every tunnel
// and records which hosts were asked for.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { PublicKey } from '@solana/web3.js';
import { BPF_UPGRADEABLE_LOADER_ID, BRIDGE_AUTHORITY, BRIDGE_PROGRAM_ID, TOKEN_PROGRAM_ID, WXMR_MINT, bridgePdas, idlAccount } from '@xmrswap/rebalancer';
import type { SolWorld } from './chains.js';

export interface RawAccount {
  owner: string;
  data: Uint8Array;
  lamports: bigint;
}
const P = bridgePdas();
export const BRIDGE = { program: BRIDGE_PROGRAM_ID.toBase58(), mint: WXMR_MINT.toBase58(), pdas: P };

/** Borsh-encode a bridge account exactly as the IDL lays it out: discriminator, then each field in order. */
export function fromIdl(name: string, values: Record<string, unknown>): RawAccount {
  const { discriminator, fields } = idlAccount(name);
  const parts: Buffer[] = [Buffer.from(discriminator)];
  for (const f of fields) {
    const v = values[f.name];
    if (v === undefined) throw new Error(`${name}.${f.name} has no value`);
    const b = (n: number): Buffer => Buffer.alloc(n);
    switch (f.type) {
      case 'pubkey': parts.push(new PublicKey(v as string).toBuffer()); break;
      case 'u64': { const x = b(8); x.writeBigUInt64LE(v as bigint); parts.push(x); break; }
      case 'i64': { const x = b(8); x.writeBigInt64LE(BigInt(v as number)); parts.push(x); break; }
      case 'u16': { const x = b(2); x.writeUInt16LE(v as number); parts.push(x); break; }
      case 'u8': case 'enum': parts.push(Buffer.from([v as number])); break;
      case 'bool': parts.push(Buffer.from([v ? 1 : 0])); break;
      case 'bytes32': parts.push(v as Buffer); break;
      case 'string': case 'bytes': { const data = Buffer.from(v as string | Buffer); const x = b(4); x.writeUInt32LE(data.length); parts.push(x, data); break; }
      default: throw new Error(`${name}.${f.name}: type ${String(f.type)} is not handled`);
    }
  }
  return { owner: BRIDGE.program, data: new Uint8Array(Buffer.concat(parts)), lamports: 10_000_000n };
}
/** An SPL Token mint (82 bytes), from the token program's layout. */
export function mintAccount(o: { authority: PublicKey | null; supply: bigint; decimals: number }): RawAccount {
  const d = Buffer.alloc(82);
  if (o.authority) { d.writeUInt32LE(1, 0); o.authority.toBuffer().copy(d, 4); }
  d.writeBigUInt64LE(o.supply, 36);
  d[44] = o.decimals;
  d[45] = 1;
  return { owner: TOKEN_PROGRAM_ID.toBase58(), data: new Uint8Array(d), lamports: 10_000_000n };
}
/** An SPL Token account (165 bytes), initialised. */
export function tokenAccount(mint: PublicKey, owner: PublicKey, amount: bigint): RawAccount {
  const d = Buffer.alloc(165);
  mint.toBuffer().copy(d, 0);
  owner.toBuffer().copy(d, 32);
  d.writeBigUInt64LE(amount, 64);
  d[108] = 1;
  return { owner: TOKEN_PROGRAM_ID.toBase58(), data: new Uint8Array(d), lamports: 10_000_000n };
}
/** The ProgramData account of an upgradeable program: variant 3, a slot, the optional upgrade authority. */
export function programData(authority: PublicKey | null): RawAccount {
  const head = Buffer.alloc(12);
  head.writeUInt32LE(3, 0);
  head.writeBigUInt64LE(1n, 4);
  return { owner: BPF_UPGRADEABLE_LOADER_ID.toBase58(), data: new Uint8Array(Buffer.concat([head, authority ? Buffer.concat([Buffer.from([1]), authority.toBuffer()]) : Buffer.from([0]), Buffer.alloc(64)])), lamports: 10_000_000n };
}
/** The bridge's heartbeat (a root and its gzip pages) saying the relayer observed the reserves `observedAt`. */
export function heartbeat(o: { generation: bigint; updatedAt: number; observedAt: number; unlocked: bigint; balance: bigint }): [string, RawAccount][] {
  const payload = { format: 'wxmr-heartbeat-v1', observedAt: o.observedAt, moneroHeight: 3_500_000, balanceAtomic: o.balance.toString(), unlockedAtomic: o.unlocked.toString(), targetAtomic: '0', unlocks: [], deposits: [], latestReserve: null };
  const gz = gzipSync(Buffer.from(JSON.stringify(payload)));
  return [
    [P.heartbeat().toBase58(), fromIdl('Heartbeat', { generation: o.generation, updated_at: o.updatedAt, page_count: 1, digest: createHash('sha256').update(gz).digest() })],
    [P.heartbeatPage(o.generation, 0).toBase58(), fromIdl('HeartbeatPage', { generation: o.generation, index: 0, data: gz })],
  ];
}
/** Every account the adapter reads of a bridge in the state it expects, as of chain time `now`. Returned by address so a scenario can replace one with a wrong one. */
export function healthyBridge(now: number): Map<string, RawAccount> {
  const m = new Map<string, RawAccount>();
  m.set(BRIDGE.program, { owner: BPF_UPGRADEABLE_LOADER_ID.toBase58(), data: new Uint8Array(36), lamports: 10_000_000n });
  m.set(P.programData().toBase58(), programData(new PublicKey('4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T')));
  m.set(P.config().toBase58(), fromIdl('BridgeConfig', { authority: BRIDGE_AUTHORITY.toBase58(), wxmr_mint: BRIDGE.mint, total_deposits: 5_000_000_000_000_000n, total_withdrawals: 4_200_000_000_000_000n, bump: 254, fee_bps: 10 }));
  m.set(BRIDGE.mint, mintAccount({ authority: P.config(), supply: 800_000_000_000_000n, decimals: 12 }));
  m.set(P.feeTreasury().toBase58(), tokenAccount(WXMR_MINT, P.config(), 3_000_000_000_000n));
  for (const [k, a] of heartbeat({ generation: 12n, updatedAt: now - 30, observedAt: now - 40, unlocked: 850_000_000_000_000n, balance: 900_000_000_000_000n })) m.set(k, a);
  return m;
}
/** Write accounts into svm-rpc (`null` removes one). */
export async function place(sol: SolWorld, accounts: Iterable<[string, RawAccount | null]>): Promise<void> {
  for (const [address, a] of accounts) await sol.svm.setAccount(address, a ? { lamports: a.lamports, owner: a.owner, data: a.data } : null);
}

export interface JupiterStandIn {
  /** The test CA the daemon is told to trust (NODE_EXTRA_CA_CERTS), so that this server can answer for Jupiter's host name on loopback. */
  caFile: string;
  port: number;
  /** Every request it answered: method and path with query. */
  requests: string[];
  close(): Promise<void>;
}
/**
 * A loopback stand-in for Jupiter's `swap/v1` API (the bridge's DEX leg), as the loopback price server stands in for the
 * price API. It answers `GET /quote` at fixed prices (150 USDC and 1.5 SOL per XMR, less 0.3%), so that the daemon can
 * make a real proposal. It does NOT hand out a swap transaction: there is no DEX on this chain that one could trade
 * against, and the adapter rightly accepts only a transaction its own wallet alone signs. `POST /swap` answers 503.
 */
export async function startJupiterStandIn(dir: string): Promise<JupiterStandIn> {
  mkdirSync(dir, { recursive: true });
  const sh = (args: string[]): void => void execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  sh(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=xmrswap e2e test CA', '-days', '2']);
  sh(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=lite-api.jup.ag']);
  writeFileSync(path.join(dir, 'san.cnf'), 'subjectAltName=DNS:lite-api.jup.ag\n');
  sh(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '2', '-extfile', 'san.cnf']);
  const j: JupiterStandIn = { caFile: path.join(dir, 'ca.pem'), port: 0, requests: [], close: async () => undefined };
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const WSOL = 'So11111111111111111111111111111111111111112';
  // Units of the mint per whole XMR.
  const perXmr = (mint: string): bigint | null => (mint === USDC ? 150_000_000n : mint === WSOL ? 1_500_000_000n : null);
  const server = https.createServer({ key: readFileSync(path.join(dir, 'leaf.key')), cert: readFileSync(path.join(dir, 'leaf.pem')) }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://lite-api.jup.ag');
    j.requests.push(`${req.method} ${url.pathname}${url.search}`);
    const json = (status: number, body: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'GET' && url.pathname === '/swap/v1/quote') {
      const [inputMint, outputMint, amount] = [url.searchParams.get('inputMint') ?? '', url.searchParams.get('outputMint') ?? '', BigInt(url.searchParams.get('amount') ?? '0')];
      const wxmr = BRIDGE.mint;
      const rate = inputMint === wxmr ? perXmr(outputMint) : outputMint === wxmr ? perXmr(inputMint) : null;
      if (rate === null || amount <= 0n) return json(400, { error: 'no route' });
      const gross = inputMint === wxmr ? (amount * rate) / 1_000_000_000_000n : (amount * 1_000_000_000_000n) / rate;
      const out = (gross * 997n) / 1000n;
      return json(200, { inputMint, outputMint, inAmount: amount.toString(), outAmount: out.toString(), otherAmountThreshold: ((out * 995n) / 1000n).toString(), swapMode: 'ExactIn', slippageBps: 50, priceImpactPct: '0.0001', routePlan: [] });
    }
    if (req.method === 'POST' && url.pathname === '/swap/v1/swap') {
      req.resume();
      return json(503, { error: 'this stand-in quotes only: there is no pool on the test chain to build a swap transaction for' });
    }
    json(404, { error: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  j.port = (server.address() as AddressInfo).port;
  j.close = () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  return j;
}

export interface OutboundTrap {
  url: string;
  /** `host:port` of every HTTPS tunnel that was asked for (and refused), in order. */
  asked: string[];
  /** `host:port` → a loopback port to hand the tunnel to instead of refusing it (a stand-in the scenario switched on). */
  tunnels: Map<string, number>;
  close(): Promise<void>;
}
/** An HTTP proxy on loopback that refuses every CONNECT and every forwarded request, and remembers what was asked for. */
export async function startOutboundTrap(): Promise<OutboundTrap> {
  const t: OutboundTrap = { url: '', asked: [], tunnels: new Map(), close: async () => undefined };
  const server = http.createServer((req, res) => {
    t.asked.push(req.url ?? '?');
    res.writeHead(502, { 'content-type': 'text/plain' }).end('the end-to-end harness lets nothing leave loopback');
  });
  server.on('connect', (req, socket) => {
    t.asked.push(req.url ?? '?');
    const local = t.tunnels.get(req.url ?? '');
    if (local === undefined) return void socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    const up = net.connect(local, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.close = () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  return t;
}
