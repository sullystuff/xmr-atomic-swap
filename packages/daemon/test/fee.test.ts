// Amendment 2: the protocol fee is the admin's setting, read from chain, zero on a fresh deployment,
// pinned into each swap at its open, and paid by the claimer (the maker when it sells XMR).
import { beforeAll, describe, expect, it } from 'vitest';
import { init } from '@xmrswap/core-wasm';
import { COUNTER, SWAP_STATE } from '@xmrswap/protocol';
import { ata, seedSigner, swapClaimPayout } from '@xmrswap/sdk';
import { loadConfig } from '../src/config/load.js';
import type { Daemon } from '../src/daemon.js';
import { Fees } from '../src/fees/index.js';
import { grossUp } from '../src/offers/price.js';
import { spreadUsd } from '../src/swaps/executor.js';
import { swapSummary } from '../src/swaps/views.js';
import { XMR, viewOf } from './sim.js';
import { BASE_TOML, type World, makeWorld } from './world.js';

beforeAll(async () => {
  await init();
});
const OWNER = seedSigner(new Uint8Array(32).fill(2)).publicKey;
const sell = (extra: string, toml = BASE_TOML): string => toml.replace('[markets.sol.sell_xmr]\nenabled = true', `[markets.sol.sell_xmr]\nenabled = true\n${extra}`);
async function live(toml = BASE_TOML, before: (w: World) => void = () => {}): Promise<{ w: World; d: Daemon }> {
  const w = await makeWorld(toml);
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, 1_000_000_000_000n, true);
  w.sim.fake.setAccount(ata(w.keystore.solana.publicKey, w.sim.usdcMint).toBase58(), 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data);
  before(w);
  const d = await w.boot();
  await d.start();
  return { w, d };
}
const offerOf = (d: Daemon, market = 'sol', direction = 'sell_xmr') => d.offers.latest().find((c) => c.offer.market === market && c.offer.direction === direction)!;
const viewOfOffer = (d: Daemon, market = 'sol', direction = 'sell_xmr') => d.offers.views().find((v) => v.market === market && v.direction === direction) as unknown as Record<string, unknown>;
/** The price the formula gives at the world's prices: 150 / 100 USD × (1 + 2%) = 1.53 SOL per XMR. */
const PRICE = 1_530_000_000n;
/** Run a sell-XMR swap to its claim. */
async function complete(w: World, d: Daemon, pda: string): Promise<void> {
  await d.executor.tick();
  w.xmr.mine(2);
  w.sim.warp(120);
  w.sim.takerCall(pda, { name: 'set_ready' });
  await d.executor.tick();
}

describe('configuration: max_fee_bps', () => {
  const load = (toml: string) => loadConfig(toml.replaceAll('__OWNER__', OWNER));
  it('defaults to "current"; accepts a whole number 0 to 5; refuses anything else', () => {
    expect(load(BASE_TOML).config!.offers.find((o) => o.market === 'sol' && o.direction === 'sell_xmr')!.maxFeeBps).toBe('current');
    expect(load(sell('max_fee_bps = 3')).config!.offers.find((o) => o.market === 'sol' && o.direction === 'sell_xmr')!.maxFeeBps).toBe(3);
    expect(load(sell('max_fee_bps = 0')).validation.errors).toEqual([]);
    for (const bad of ['6', '-1', '2.5', '"always"']) expect(load(sell(`max_fee_bps = ${bad}`)).validation.errors[0]!.path, bad).toBe('markets.sol.sell_xmr.max_fee_bps');
  });
  it('the limit an offer publishes: the fee in force for "current", the maker\'s own number otherwise, never above the ceiling', () => {
    expect(Fees.limit('current', { feeBps: 0, maxFeeBps: 5 })).toBe(0);
    expect(Fees.limit('current', { feeBps: 4, maxFeeBps: 5 })).toBe(4);
    expect(Fees.limit(2, { feeBps: 4, maxFeeBps: 5 })).toBe(2);
    expect(Fees.limit(5, { feeBps: 0, maxFeeBps: 3 })).toBe(3);
  });
});

describe('pricing: the maker nets the configured deviation at the fee in force', () => {
  it('published = ceil(price × 10^4 / (10^4 − fee)); exact identity at a fee of zero; untouched when the maker buys', () => {
    expect(grossUp(PRICE, 'sell_xmr', 0)).toBe(PRICE);
    expect(grossUp(PRICE, 'buy_xmr', 5)).toBe(PRICE);
    const p = grossUp(PRICE, 'sell_xmr', 5);
    expect(p).toBe(1_530_765_383n); // ceil(1,530,000,000 × 10,000 / 9,995)
    // What the maker nets on any size is at least the formula's price, and at most one base unit per swap more than it needs.
    for (const xmr of [XMR / 10n, XMR, 3n * XMR, 20n * XMR]) {
      const amount = (xmr * p + XMR - 1n) / XMR;
      const net = amount - swapClaimPayout({ direction: 0, amount, deposit: 0n, feeBps: 5 }).fee;
      const wanted = (xmr * PRICE + XMR - 1n) / XMR;
      expect(net >= wanted, String(xmr)).toBe(true);
      expect(net - wanted <= amount / 1_000_000n + 2n, String(xmr)).toBe(true);
    }
  });
});

describe('a fresh deployment: no protocol fee', () => {
  it('offers are published with a limit of 0 at the formula\'s price; nothing reserves or charges a fee; the maker nets the full amount', async () => {
    const { w, d } = await live();
    expect(w.sim.config().feeBps).toBe(0);
    expect(w.sim.offer(0, 0)).toMatchObject({ enabled: 1, maxFeeBps: 0, prices: [PRICE, 0n, 0n] });
    expect(w.sim.offer(1, 1)).toMatchObject({ enabled: 1, prices: [147_000_000n, 0n, 0n] });
    expect(viewOfOffer(d)).toMatchObject({ max_fee_bps: 0, max_fee_setting: 'current', fee_bps: 0, fee_limit: null, state: 'live' });
    expect((await d.status()).fees).toEqual([{ chain: 'solana', fee_bps: 0, max_fee_bps: 5, accepted_max_fee_bps: 0, seen_changed_at: null, previous_fee_bps: null }]);
    const s = w.sim.open({ direction: 0, xmr: 2n * XMR, price: PRICE, makerSpendPub: w.sim.takePoolKey(0) });
    expect(w.sim.swap(s.pda)!.feeBps).toBe(0);
    await complete(w, d, s.pda);
    expect(w.sim.swap(s.pda)).toMatchObject({ state: SWAP_STATE.DONE, outcome: COUNTER.completed });
    const summary = swapSummary(d.store.swap(s.pda)!, Number(w.sim.now), d.store) as unknown as { fee_bps: number; fee: { payer: string; amount: string; claim_pays: string } };
    expect(summary.fee_bps).toBe(0);
    expect(summary.fee).toEqual({ payer: 'maker', amount: '0', claim_pays: (2n * PRICE).toString() });
    // 3.06 SOL at 100 USD against 2 XMR at 150 USD: exactly the 2% deviation, nothing taken off.
    expect(d.store.fills()[0]!.spread_usd).toBeCloseTo(6, 9);
    expect(d.alerts.list(50).filter((a) => /fee/.test(a.kind) && a.kind !== 'fee_runway')).toEqual([]);
    d.store.close();
  });
});

describe('the admin raises the fee', () => {
  it('"current": the offer is re-published at once with the new limit and a price grossed up so the maker still nets the deviation', async () => {
    const { w, d } = await live();
    const termsBefore = w.sim.names().filter((n) => n === 'set_offer').length;
    w.sim.setFee(5);
    // Until the daemon's next pass the board still carries the old limit: a lock against it is refused on chain.
    expect(() => w.sim.open({ direction: 0, xmr: XMR, price: PRICE, makerSpendPub: new Uint8Array(32) })).toThrow('FeeAboveMax');
    expect((await d.offers.tick()).published).toBe(true); // not forced: the fee change alone makes the refresh due
    expect(w.sim.offer(0, 0)).toMatchObject({ enabled: 1, maxFeeBps: 5, prices: [1_530_765_383n, 0n, 0n] });
    expect(w.sim.names().filter((n) => n === 'set_offer').length).toBeGreaterThan(termsBefore);
    // Buying XMR: the taker pays the fee; the maker's price does not move.
    expect(w.sim.offer(1, 1)!.prices[0]).toBe(147_000_000n);
    expect(viewOfOffer(d)).toMatchObject({ max_fee_bps: 5, max_fee_setting: 'current', fee_bps: 5, state: 'live', fee_limit: null });
    expect(d.alerts.list().find((a) => a.kind === 'fee_changed')).toMatchObject({ level: 'warning', message: expect.stringMatching(/changed from 0 to 5 bps/) });
    const st = await d.status();
    expect(st.fees).toEqual([{ chain: 'solana', fee_bps: 5, max_fee_bps: 5, accepted_max_fee_bps: 5, seen_changed_at: Number(w.sim.now), previous_fee_bps: 0 }]);
    // A swap at the new fee: 5 bps come off the maker's claim, and what is left is the formula's price.
    const price = w.sim.offer(0, 0)!.prices[0]!;
    const s = w.sim.open({ direction: 0, xmr: 2n * XMR, price, makerSpendPub: w.sim.takePoolKey(0) });
    expect(w.sim.swap(s.pda)!.feeBps).toBe(5);
    await complete(w, d, s.pda);
    const v = d.store.swap(s.pda)!;
    const summary = swapSummary(v, Number(w.sim.now), d.store) as unknown as { fee_bps: number; fee: { payer: string; amount: string; claim_pays: string } };
    const amount = 2n * price;
    expect(summary.fee_bps).toBe(5);
    expect(summary.fee).toEqual({ payer: 'maker', amount: ((amount * 5n) / 10_000n).toString(), claim_pays: (amount - (amount * 5n) / 10_000n).toString() });
    expect(BigInt(summary.fee.claim_pays) >= 2n * PRICE).toBe(true);
    expect(d.store.fills()[0]!.spread_usd).toBeCloseTo(6, 5);
    d.store.close();
  });

  it('a numeric limit is never raised: above it the offer is withdrawn with its own state and code, and returns when the fee is back under it', async () => {
    const { w, d } = await live(sell('max_fee_bps = 2'));
    expect(w.sim.offer(0, 0)).toMatchObject({ enabled: 1, maxFeeBps: 2, prices: [PRICE, 0n, 0n] });
    w.sim.setFee(2);
    await d.offers.tick();
    // Within the limit: still published, re-priced for the fee, the limit untouched.
    expect(w.sim.offer(0, 0)).toMatchObject({ enabled: 1, maxFeeBps: 2, prices: [grossUp(PRICE, 'sell_xmr', 2), 0n, 0n] });
    w.sim.setFee(5);
    expect(() => w.sim.open({ direction: 0, xmr: XMR, price: PRICE, makerSpendPub: new Uint8Array(32) })).toThrow('FeeAboveMax');
    await d.offers.tick();
    expect(w.sim.offer(0, 0)).toMatchObject({ enabled: 0, maxFeeBps: 2, capacityXmr: 0n });
    expect(offerOf(d)).toMatchObject({ enabled: false, code: 'fee_above_limit', reason: 'fee above your limit: the protocol fee is now 5 bps, this offer accepts up to 2 bps' });
    expect(viewOfOffer(d)).toMatchObject({ enabled: false, state: 'fee_above_limit', disabled_code: 'fee_above_limit', max_fee_bps: 2, max_fee_setting: 2, fee_bps: 5, fee_limit: { fee_bps: 5, max_fee_bps: 2 }, disabled_reason: 'fee above your limit: the protocol fee is now 5 bps, this offer accepts up to 2 bps' });
    expect(d.alerts.list().find((a) => a.kind === 'fee_above_limit')).toMatchObject({ level: 'warning', message: expect.stringMatching(/sol sell_xmr is withdrawn: fee above your limit/) });
    expect((await d.status()).fees[0]).toMatchObject({ fee_bps: 5, accepted_max_fee_bps: 2 });
    // The other market (limit "current") goes on.
    expect(w.sim.offer(1, 1)!.enabled).toBe(1);
    // The maker raises its own limit in the file: published again, at the new fee.
    d.applyConfig(d.load.toml.replace('max_fee_bps = 2', 'max_fee_bps = 5'), 'api');
    await d.offers.tick();
    expect(w.sim.offer(0, 0)).toMatchObject({ enabled: 1, maxFeeBps: 5, prices: [grossUp(PRICE, 'sell_xmr', 5), 0n, 0n] });
    // A lowered fee needs no action: the limit stays, the price follows.
    w.sim.setFee(0);
    await d.offers.tick();
    expect(w.sim.offer(0, 0)).toMatchObject({ enabled: 1, maxFeeBps: 5, prices: [PRICE, 0n, 0n] });
    expect(d.alerts.list().find((a) => a.kind === 'fee_changed' && /from 5 to 0/.test(a.message))!.level).toBe('info');
    d.store.close();
  });
});

describe('every figure of an existing swap uses the fee it opened with', () => {
  it('opened at 0, claimed after a raise to 5: the full amount, no fee, in the swap view and in the spread', async () => {
    const { w, d } = await live();
    const s = w.sim.open({ direction: 0, xmr: 2n * XMR, price: PRICE, makerSpendPub: w.sim.takePoolKey(0) });
    await d.executor.tick();
    w.sim.setFee(5);
    await d.offers.tick();
    w.xmr.mine(2);
    w.sim.warp(120);
    w.sim.takerCall(s.pda, { name: 'set_ready' });
    await d.executor.tick();
    expect(w.sim.swap(s.pda)).toMatchObject({ state: SWAP_STATE.DONE, feeBps: 0 });
    const summary = swapSummary(d.store.swap(s.pda)!, Number(w.sim.now), d.store) as unknown as { fee_bps: number; fee: { amount: string; claim_pays: string } };
    expect(summary).toMatchObject({ fee_bps: 0, fee: { amount: '0', claim_pays: (2n * PRICE).toString() } });
    expect(d.store.fills()[0]!.spread_usd).toBeCloseTo(6, 9);
    d.store.close();
  });

  it('opened at 5, the fee cut to 0 before the claim: still 5 bps, and the spread shows it', async () => {
    const { w, d } = await live(BASE_TOML, (w) => w.sim.setFee(5));
    // Locked at the bare formula price (as a quote signed before the raise would be): the fee comes off the maker's side.
    const s = w.sim.open({ direction: 0, xmr: 2n * XMR, price: PRICE, makerSpendPub: w.sim.takePoolKey(0) });
    await d.executor.tick();
    w.sim.setFee(0);
    await d.offers.tick();
    w.xmr.mine(2);
    w.sim.warp(120);
    w.sim.takerCall(s.pda, { name: 'set_ready' });
    await d.executor.tick();
    expect(w.sim.swap(s.pda)).toMatchObject({ state: SWAP_STATE.DONE, feeBps: 5 });
    const fee = (2n * PRICE * 5n) / 10_000n;
    expect((swapSummary(d.store.swap(s.pda)!, Number(w.sim.now), d.store) as unknown as { fee: unknown }).fee).toEqual({ payer: 'maker', amount: fee.toString(), claim_pays: (2n * PRICE - fee).toString() });
    // 6 USD of deviation less 5 bps of 306 USD.
    expect(d.store.fills()[0]!.spread_usd).toBeCloseTo(6 - 0.153, 6);
    expect(spreadUsd(viewOf(w.sim, s.pda), 'sol', 150, 100)).toBeCloseTo(6 - 0.153, 6);
    d.store.close();
  });

  it('buying XMR: the taker pays the fee; the maker funds and accounts the full amount', async () => {
    const { w, d } = await live(BASE_TOML, (w) => w.sim.setFee(5));
    expect(w.sim.offer(1, 1)!.prices[0]).toBe(147_000_000n);
    const s = w.sim.open({ direction: 1, asset: 1, xmr: 3n * XMR, price: 147_000_000n });
    await d.executor.tick();
    expect(w.sim.swap(s.pda)).toMatchObject({ state: SWAP_STATE.ACTIVE, feeBps: 5, amount: 441_000_000n });
    const summary = swapSummary(d.store.swap(s.pda)!, Number(w.sim.now), d.store) as unknown as { fee_bps: number; fee: { payer: string; amount: string } };
    expect(summary).toMatchObject({ fee_bps: 5, fee: { payer: 'taker', amount: '220500' } });
    // 450 USD of XMR bought for 441 USDC: 9 USD, whatever the fee.
    expect(spreadUsd(viewOf(w.sim, s.pda), 'usdc_sol', 150, 1)).toBeCloseTo(9, 9);
    // The taker's limit is its own: a take that accepts less than the fee in force is refused.
    expect(() => w.sim.open({ direction: 1, asset: 1, xmr: XMR, maxFeeBps: 4 })).toThrow('FeeAboveMax');
    d.store.close();
  });
});

describe('quotes carry the limit', () => {
  it('a quote on request posts the maker\'s limit with its terms', async () => {
    const { w, d } = await live(BASE_TOML, (w) => w.sim.setFee(3));
    const q = await d.offers.quoteOnRequest({ chain: 'solana', market: 'sol', direction: 'A', xmr: (2n * XMR).toString(), taker: w.sim.taker });
    expect(q.ok).toBe(true);
    const posted = w.sim.landed.find((l) => l.name === 'post_quote')!;
    expect((posted.args['terms'] as { maxFeeBps: number; amount: bigint }).maxFeeBps).toBe(3);
    // Priced with the fee in force: the amount is 2 XMR at the grossed-up price.
    expect((posted.args['terms'] as { amount: bigint }).amount).toBe(2n * grossUp(PRICE, 'sell_xmr', 3));
    d.store.close();
  });
});
