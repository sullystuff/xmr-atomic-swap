// Amendment 2 with the REAL daemon: the built Solana program inside tools/svm-rpc, the contract
// on a local anvil, real XMR on the Monero regtest. Loopback only; no validator, no live network.
//
// A fresh deployment charges nothing; the admin may set up to 5 bps. The fee is pinned into a
// swap at its open and paid by the claimer: the maker when it sells XMR. Scenarios: a full swap
// in each direction at a fee of 0 with the maker's exact balances; the same at 5 bps; the fee
// raised above an offer's own limit (the next lock is refused on chain, the offer is flagged,
// re-publication follows the setting); a swap opened at 0 that the daemon claims after a raise.
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { init } from '@xmrswap/core-wasm';
import { DEV_PROGRAM_ID, SWAP_STATE } from '@xmrswap/protocol';
import { type SwapView, buildNotice, decodeSignedQuote, hex, makerShareKeys, openNotice, planSolanaOpen, seedSigner, solanaInstruction, swapClaimPayout, swapJointAddress, verifyLock } from '@xmrswap/sdk';
import { type EthWorld, startEthereum } from '../../../sdk/test/integration/eth.js';
import { type SolWorld, startSolana } from '../../../sdk/test/integration/sol.js';
import { Daemon } from '../../src/daemon.js';
import { Keystore } from '../../src/keystore/index.js';
import { WalletRpc } from '../../src/monero/wallet.js';
import { grossUp } from '../../src/offers/price.js';
import type { PriceSourceClient } from '../../src/pricing/sources.js';

const NODE_A = process.env['XMR_DAEMON_URL'] ?? 'http://127.0.0.1:48081';
const NODE_B = process.env['XMR_DAEMON_URL_B'] ?? 'http://127.0.0.1:48085';
const WALLET = process.env['XMR_WALLET_URL'] ?? 'http://127.0.0.1:48083';
for (const u of [NODE_A, NODE_B, WALLET]) if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(u)) throw new Error(`integration endpoints are loopback only, not ${u}`);
const XMR = 1_000_000_000_000n;
const REGTEST_MAX_FEE = 100_000_000_000n;
const fill = (n: number) => new Uint8Array(32).fill(n);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let seedCounter = 0x70;
const freshSeed = () => fill(++seedCounter);
/** The formula's prices at the world's references: 150 / 100 USD × 1.02 SOL per XMR; 150 × 0.98 USDC per XMR. */
const SELL = 1_530_000_000n;
const BUY = 147_000_000n;

const wallet = new WalletRpc(WALLET);
async function nodeRpc(method: string, params: unknown): Promise<any> {
  const res = await fetch(`${NODE_A}/json_rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }) });
  const r = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}
const height = async (url: string): Promise<{ height: number; hash: string }> => {
  const r = (await (await fetch(`${url}/json_rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info' }) })).json()) as { result: { height: number; top_block_hash: string } };
  return { height: r.result.height, hash: r.result.top_block_hash };
};
let takerXmrAddress = '';
let makerXmrAddress = '';
async function mine(n: number, to = takerXmrAddress): Promise<void> {
  for (let left = n; left > 0; left -= 50) await nodeRpc('generateblocks', { amount_of_blocks: Math.min(left, 50), wallet_address: to, starting_nonce: 0 });
  for (let i = 0; i < 600; i++) {
    const [a, b] = await Promise.all([height(NODE_A), height(NODE_B)]);
    if (a.height === b.height && a.hash === b.hash) return;
    await sleep(100);
  }
  throw new Error('the regtest nodes did not converge');
}
const openWallet = async (name: string): Promise<string> => {
  await wallet.call('close_wallet').catch(() => undefined);
  await wallet.openOrCreate(name);
  await wallet.refresh();
  return wallet.address();
};
async function takerPays(address: string, amount: bigint): Promise<string> {
  await openWallet('daemon-a2-taker');
  try {
    return (await wallet.call<{ tx_hash: string }>('transfer', { destinations: [{ address, amount: Number(amount) }], account_index: 0, priority: 0, ring_size: 16, unlock_time: 0 })).tx_hash;
  } finally {
    await openWallet('daemon-a2-maker');
  }
}

let sol: SolWorld;
let eth: EthWorld;
let d: Daemon;
let configPath = '';
const prices = { xmr: 150, sol: 100, eth: 3000 };
async function drive(until: () => Promise<boolean>, between: () => Promise<void> = async () => {}, rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (await until()) return;
    await d.tickOnce();
    if (await until()) return;
    await between();
  }
  throw new Error(`the daemon did not get there: ${JSON.stringify(d.store.swaps({ open: true }).map((s) => ({ ref: s.ref, phase: s.phase, err: s.last_error })))} alerts ${JSON.stringify(d.alerts.list(5).map((a) => a.message))}`);
}
const errorCode = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    return typeof code === 'string' ? code : `other: ${(e as Error).message}`;
  }
  return 'accepted';
};
/** `usdcSellLimit`: the `max_fee_bps` of the USDC sell-XMR offer (the SOL one is always "current"). */
const toml = (usdcSellLimit: number | 'current'): string => `
[daemon]
mode = "live"

[solana]
rpc_url_env = "IT_SOL"
program_id = "${DEV_PROGRAM_ID}"
expected_genesis = "${sol.genesis}"
maker_owner = "${sol.owner.publicKey}"
subscriptions = false

[ethereum]
rpc_url_env = "IT_ETH"
contract = "${eth.contract}"
chain_id = 31337
maker_owner = "${eth.owner.address.toLowerCase()}"

[monero]
network = "regtest"
node_url_envs = ["IT_XMR_A", "IT_XMR_B"]
wallet_rpc_url_env = "IT_XMR_WALLET"
sweep_max_fee = ${REGTEST_MAX_FEE}

[tor]
enabled = true
listen = "127.0.0.1:0"

[offers]
eth_pool_size = 4

[pricing]
max_age_seconds = 864000

[markets.sol.sell_xmr]
enabled = true
max_xmr = 5
confirmation_depth = [{ above_xmr = 0, depth = 2 }]

[markets.usdc_sol.sell_xmr]
enabled = true
max_xmr = 5
max_fee_bps = ${typeof usdcSellLimit === 'number' ? usdcSellLimit : '"current"'}
confirmation_depth = [{ above_xmr = 0, depth = 2 }]

[markets.usdc_sol.buy_xmr]
enabled = true
max_xmr = 5
deposit_pct = 1
confirmation_depth = [{ above_xmr = 0, depth = 2 }]

[markets.eth.sell_xmr]
enabled = true
max_xmr = 5
confirmation_depth = [{ above_xmr = 0, depth = 2 }]
`;

beforeAll(async () => {
  await init();
  // Fresh deployments: no protocol fee on either chain.
  sol = await startSolana({ feeBps: 0 });
  eth = await startEthereum({ feeBps: 0 });
  await eth.finalize();
  makerXmrAddress = await openWallet('daemon-a2-maker');
  takerXmrAddress = await openWallet('daemon-a2-taker');
  await mine(14, makerXmrAddress);
  const h = (await height(NODE_A)).height;
  await mine(Math.max(100, 730 - h), takerXmrAddress);
  await openWallet('daemon-a2-maker');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xmrswap-daemon-a2-'));
  configPath = path.join(dir, 'maker.toml');
  writeFileSync(configPath, toml(2));
  const env: Record<string, string> = { IT_SOL: sol.svm.url, IT_ETH: eth.url, IT_XMR_A: NODE_A, IT_XMR_B: NODE_B, IT_XMR_WALLET: WALLET };
  const source = (name: 'coingecko' | 'coinmarketcap'): PriceSourceClient => ({ name, fetch: async () => ({ ...prices }) });
  d = await Daemon.create({
    configPath, dataDir: dir, env: (n) => env[n], timers: false,
    keystore: new Keystore({ seed: fill(77), solanaOperator: fill(3), ethereumOperator: fill(12) }),
    initialEncSecret: makerShareKeys(fill(77), 'solana', new Uint8Array(16).fill(1)).encSecret,
    priceSources: { coingecko: source('coingecko'), coinmarketcap: source('coinmarketcap') },
    sweepMaxFee: REGTEST_MAX_FEE,
  });
  await d.start();
  await d.offers.poolsReady();
  await d.offers.tick(true);
});
afterAll(async () => {
  await d?.stop();
  await wallet.call('close_wallet').catch(() => undefined);
  await sol?.stop();
  await eth?.stop();
});

const wallets = async () => {
  const m = await sol.maker();
  return { operator: m.operator, payout: m.payout };
};
const offerOf = async (asset: number, direction: number) => {
  await d.offers.tick(true);
  return (await sol.client.getOffer(sol.makerPda, asset, direction))!;
};
/** The taker buys XMR with SOL (direction A); returns once the daemon's claim is final. The maker's payout address receives `amount − fee`. */
async function buyWithSol(xmr: bigint, raiseBeforeClaim?: number): Promise<{ s: SwapView; received: bigint }> {
  const offer = await offerOf(0, 0);
  const plan = planSolanaOpen({ program: sol.client.program, taker: sol.taker.publicKey, makerPda: sol.makerPda, maker: await sol.maker(), seed: freshSeed(), xmr, source: { offer }, rentExemptMinimum: sol.rent0, fee: await sol.client.getFee() });
  await sol.send(plan.instructions, [sol.taker]);
  const session = seedSigner(plan.keys.sessionSecret);
  const before = await sol.balance(sol.payout.publicKey);
  await drive(async () => (await sol.swap(plan.swapPda))!.state === SWAP_STATE.NOTICED && d.store.lockTx(plan.swapPda)?.relayed_at != null);
  await mine(2);
  let s = (await sol.swap(plan.swapPda))!;
  const opened = openNotice(s, plan.keys.encSecret)!;
  const joint = swapJointAddress(s, opened.view, 'regtest');
  for (let i = 0; i < 60; i++) {
    const lock = await verifyLock({ nodes: [NODE_A, NODE_B], txid: hex(opened.txid), viewPriv: hex(joint.viewPriv), spendPub: hex(joint.spendPub), minAmount: s.xmr, minConf: s.depth });
    if (lock.state === 'confirmed') break;
    await sleep(200);
  }
  if (raiseBeforeClaim !== undefined) await sol.setFee(raiseBeforeClaim);
  const ready = s.tNotice + BigInt(s.depth * 60);
  if ((await sol.now()) < ready) await sol.warpTo(ready);
  await sol.send([solanaInstruction(sol.client.program, s, await wallets(), session.publicKey, { name: 'set_ready' })], [session]);
  await drive(async () => d.store.swap(plan.swapPda)!.terminal === 1);
  s = fromSnapshot(plan.swapPda);
  return { s, received: (await sol.balance(sol.payout.publicKey)) - before };
}
const fromSnapshot = (ref: string): SwapView => {
  const row = d.store.swap(ref)!;
  return JSON.parse(row.snapshot!, (_k, v) => (v && typeof v === 'object' && '$big' in v ? BigInt(v.$big) : v && typeof v === 'object' && '$hex' in v ? Uint8Array.from(Buffer.from(v.$hex, 'hex')) : v)) as SwapView;
};
/** The taker sells XMR for USDC (direction B): the daemon funds `amount`, the taker claims `amount − fee + deposit`. */
async function sellForUsdc(xmr: bigint): Promise<{ s: SwapView; makerPaid: bigint; takerNet: bigint }> {
  const offer = await offerOf(1, 1);
  const operatorBefore = await sol.tokenBalance(sol.operator.publicKey);
  const takerBefore = await sol.tokenBalance(sol.taker.publicKey);
  const plan = planSolanaOpen({ program: sol.client.program, taker: sol.taker.publicKey, makerPda: sol.makerPda, maker: await sol.maker(), seed: freshSeed(), xmr, source: { offer }, rentExemptMinimum: sol.rent0, slippageBps: 10, fee: await sol.client.getFee() });
  await sol.send(plan.instructions, [sol.taker]);
  const session = seedSigner(plan.keys.sessionSecret);
  await drive(async () => (await sol.swap(plan.swapPda))!.state === SWAP_STATE.ACTIVE);
  let s = (await sol.swap(plan.swapPda))!;
  const joint = swapJointAddress(s, plan.keys.view, 'regtest');
  const paid = await takerPays(joint.address, s.xmr);
  await sol.send([solanaInstruction(sol.client.program, s, await wallets(), session.publicKey, { name: 'post_notice' }, { notice: buildNotice(s, plan.keys.encSecret, Uint8Array.from(Buffer.from(paid, 'hex')), plan.keys.view) })], [session]);
  await mine(2);
  s = (await sol.swap(plan.swapPda))!;
  const ready = s.tNotice + BigInt(s.depth * 60);
  if ((await sol.now()) < ready) await sol.warpTo(ready);
  await drive(async () => (await sol.swap(plan.swapPda))!.state === SWAP_STATE.READY, () => sleep(300));
  s = (await sol.swap(plan.swapPda))!;
  await sol.send([solanaInstruction(sol.client.program, s, await wallets(), session.publicKey, { name: 'claim' }, { secret: plan.keys.spend })], [session]);
  return { s, makerPaid: operatorBefore - (await sol.tokenBalance(sol.operator.publicKey)), takerNet: (await sol.tokenBalance(sol.taker.publicKey)) - takerBefore };
}
const offerView = (market: string, direction: string) => d.offers.views().find((v) => v.market === market && v.direction === direction) as unknown as Record<string, unknown>;

describe('the protocol fee (Amendment 2)', () => {
  it('a fresh deployment: fee 0 on both chains; every offer and signed quote states the maker\'s limit; prices are the formula\'s', async () => {
    const st = await d.status();
    expect(st.fees).toEqual([
      { chain: 'solana', fee_bps: 0, max_fee_bps: 5, accepted_max_fee_bps: 2, seen_changed_at: null, previous_fee_bps: null },
      { chain: 'ethereum', fee_bps: 0, max_fee_bps: 5, accepted_max_fee_bps: 0, seen_changed_at: null, previous_fee_bps: null },
    ]);
    expect((await sol.client.getOffer(sol.makerPda, 0, 0))!).toMatchObject({ enabled: 1, maxFeeBps: 0, prices: [SELL, 0n, 0n] });
    expect((await sol.client.getOffer(sol.makerPda, 1, 0))!).toMatchObject({ enabled: 1, maxFeeBps: 2, prices: [153_000_000n, 0n, 0n] });
    expect((await sol.client.getOffer(sol.makerPda, 1, 1))!).toMatchObject({ enabled: 1, prices: [BUY, 0n, 0n] });
    const slot = (await sol.client.getEthBoard(sol.makerPda))!.slots[0]!;
    expect(decodeSignedQuote(Uint8Array.from([...slot.quote, ...slot.sig])).quote).toMatchObject({ maxFeeBps: 0, tierPrice: [51_000_000_000_000_000n, 0n, 0n] });
  });

  it('fee 0, both directions, the maker\'s exact balances: it receives the whole amount selling XMR and pays exactly the amount buying it', async () => {
    const a = await buyWithSol(2n * XMR);
    expect(a.s).toMatchObject({ feeBps: 0, amount: 2n * SELL });
    expect(swapClaimPayout(a.s)).toEqual({ fee: 0n, paid: 2n * SELL });
    expect(a.received).toBe(2n * SELL);
    expect(d.store.fills().at(-1)!.spread_usd).toBeCloseTo(6, 9);
    const b = await sellForUsdc(3n * XMR);
    expect(b.s).toMatchObject({ feeBps: 0, amount: 3n * BUY });
    expect(b.makerPaid).toBe(3n * BUY);
    // The taker got the whole amount (its deposit went out and came back).
    expect(b.takerNet).toBe(3n * BUY);
  });

  it('a swap opened at 0 that the daemon claims after the admin raised the fee to 5 bps still nets the full amount', async () => {
    const a = await buyWithSol(2n * XMR, 5);
    expect((await sol.client.getFee()).feeBps).toBe(5);
    expect(a.s).toMatchObject({ feeBps: 0, amount: 2n * SELL });
    expect(a.received).toBe(2n * SELL);
    expect(d.store.fills().at(-1)!.spread_usd).toBeCloseTo(6, 9);
  });

  it('at 5 bps: "current" offers are re-published with the new limit and a grossed-up price; the maker nets the formula\'s price selling, and pays exactly the amount buying', async () => {
    // The fee was raised in the previous scenario; the next pass sees it.
    const offer = await offerOf(0, 0);
    const price = grossUp(SELL, 'sell_xmr', 5);
    expect(offer).toMatchObject({ enabled: 1, maxFeeBps: 5, prices: [price, 0n, 0n] });
    expect(d.alerts.list(50).some((x) => x.kind === 'fee_changed' && /solana changed from 0 to 5 bps/.test(x.message))).toBe(true);
    expect((await d.status()).fees[0]).toMatchObject({ chain: 'solana', fee_bps: 5, max_fee_bps: 5, previous_fee_bps: 0 });
    const a = await buyWithSol(2n * XMR);
    expect(a.s).toMatchObject({ feeBps: 5, amount: 2n * price });
    const fee = (2n * price * 5n) / 10_000n;
    expect(a.received).toBe(2n * price - fee);
    // What is left after the fee is the formula's price (to within the rounding of one base unit per XMR).
    expect(a.received >= 2n * SELL && a.received - 2n * SELL <= 4n).toBe(true);
    expect(d.store.fills().at(-1)!.spread_usd).toBeCloseTo(6, 5);
    // Buying XMR: the price did not move; the taker pays the fee out of its proceeds.
    expect((await sol.client.getOffer(sol.makerPda, 1, 1))!.prices[0]).toBe(BUY);
    const b = await sellForUsdc(3n * XMR);
    expect(b.s).toMatchObject({ feeBps: 5, amount: 3n * BUY });
    expect(b.makerPaid).toBe(3n * BUY);
    expect(b.takerNet).toBe(3n * BUY - (3n * BUY * 5n) / 10_000n);
  });

  it('the fee is above an offer\'s own limit: a lock against it is refused on chain, the offer is flagged and withdrawn, and re-publication follows the setting', async () => {
    // The USDC sell-XMR offer accepts up to 2 bps; the fee in force is 5.
    const flagged = await offerOf(1, 0);
    expect(flagged).toMatchObject({ enabled: 0, maxFeeBps: 2, capacityXmr: 0n });
    expect(offerView('usdc_sol', 'sell_xmr')).toMatchObject({ enabled: false, state: 'fee_above_limit', disabled_code: 'fee_above_limit', fee_limit: { fee_bps: 5, max_fee_bps: 2 }, disabled_reason: 'fee above your limit: the protocol fee is now 5 bps, this offer accepts up to 2 bps' });
    expect(d.alerts.list(50).some((x) => x.kind === 'fee_above_limit' && /usdc_sol sell_xmr is withdrawn/.test(x.message))).toBe(true);
    expect((await d.status()).fees[0]).toMatchObject({ fee_bps: 5, accepted_max_fee_bps: 5 });
    // The fee drops to 2: within the limit, published again by itself, re-priced, the limit unchanged.
    await sol.setFee(2);
    const back = await offerOf(1, 0);
    expect(back).toMatchObject({ enabled: 1, maxFeeBps: 2, prices: [grossUp(153_000_000n, 'sell_xmr', 2), 0n, 0n] });
    // Raised to 4 while the board still shows the offer: the taker's lock is refused by the program (and by the client that reads the fee).
    await sol.setFee(4);
    const base = { program: sol.client.program, taker: sol.taker.publicKey, makerPda: sol.makerPda, maker: await sol.maker(), seed: freshSeed(), xmr: XMR, source: { offer: back }, rentExemptMinimum: sol.rent0 };
    expect(await errorCode(async () => planSolanaOpen({ ...base, fee: await sol.client.getFee() }))).toBe('FeeAboveMax');
    const blind = planSolanaOpen(base);
    expect(await errorCode(sol.send(blind.instructions, [sol.taker]))).toBe('FeeAboveMax');
    expect(await sol.swap(blind.swapPda)).toBeNull();
    // The daemon's next pass flags it again; the numeric limit is NOT raised.
    expect(await offerOf(1, 0)).toMatchObject({ enabled: 0, maxFeeBps: 2 });
    expect(offerView('usdc_sol', 'sell_xmr')).toMatchObject({ state: 'fee_above_limit', max_fee_bps: 2, max_fee_setting: 2, fee_bps: 4 });
    // The SOL offer ("current") followed the fee by itself.
    expect((await sol.client.getOffer(sol.makerPda, 0, 0))!).toMatchObject({ enabled: 1, maxFeeBps: 4, prices: [grossUp(SELL, 'sell_xmr', 4), 0n, 0n] });
    // The maker switches the flagged offer to "current": re-published at the fee in force.
    d.applyConfig(toml('current'), 'api');
    expect(await offerOf(1, 0)).toMatchObject({ enabled: 1, maxFeeBps: 4, prices: [grossUp(153_000_000n, 'sell_xmr', 4), 0n, 0n] });
    expect(offerView('usdc_sol', 'sell_xmr')).toMatchObject({ state: 'live', max_fee_setting: 'current', fee_limit: null });
    expect(d.alerts.list(80).filter((x) => x.level === 'critical')).toEqual([]);
  });

  it('Ethereum: the owner sets 5 bps; the signed quote is re-issued with the new limit and a grossed-up price', async () => {
    await eth.setFee(5);
    await d.offers.tick(true);
    const slot = (await sol.client.getEthBoard(sol.makerPda))!.slots[0]!;
    expect(decodeSignedQuote(Uint8Array.from([...slot.quote, ...slot.sig])).quote).toMatchObject({ maxFeeBps: 5, tierPrice: [grossUp(51_000_000_000_000_000n, 'sell_xmr', 5), 0n, 0n] });
    expect((await d.status()).fees[1]).toMatchObject({ chain: 'ethereum', fee_bps: 5, max_fee_bps: 5, accepted_max_fee_bps: 5, previous_fee_bps: 0 });
  });
});
