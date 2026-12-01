// BUG-9: when several pending swaps want one single-use or limited resource, the swap that was
// opened FIRST ON CHAIN gets it, whatever order the daemon discovers, lists or steps them in.
// (The Ethereum key leaf has its own tests in ethereum.test.ts; everything else is here.)
import { beforeAll, describe, expect, it } from 'vitest';
import { init } from '@xmrswap/core-wasm';
import { SWAP_STATE } from '@xmrswap/protocol';
import { ata } from '@xmrswap/sdk';
import type { Daemon } from '../src/daemon.js';
import { chainOrder, inChainOrder } from '../src/swaps/order.js';
import { type OpenedSwap, XMR } from './sim.js';
import { BASE_TOML, type World, makeWorld } from './world.js';

beforeAll(async () => {
  await init();
});
const WINDOW = BASE_TOML.replace('[markets.sol.sell_xmr]\nenabled = true', '[markets.sol.sell_xmr]\nenabled = true\napproval_mode = "window"');
async function live(toml: string, opts: { outputs?: bigint[]; usdc?: bigint } = {}): Promise<{ w: World; d: Daemon }> {
  const w = await makeWorld(toml, opts.outputs ? { outputs: opts.outputs } : {});
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, opts.usdc ?? 1_000_000_000_000n, true);
  w.sim.fake.setAccount(ata(w.keystore.solana.publicKey, w.sim.usdcMint).toBase58(), 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data);
  const d = await w.boot();
  await d.start();
  return { w, d };
}
const lock = (w: World, slot: number, xmr = 2n * XMR) => w.sim.open({ direction: 0, mode: 1, xmr, slot });
const verdict = (w: World, s: OpenedSwap): 'approved' | 'rejected' | 'pending' => (w.sim.names(s.pda).includes('approve') ? 'approved' : w.sim.names(s.pda).includes('reject') ? 'rejected' : 'pending');
/** The contenders are opened in the same second; `discovery` is the order the chain lists them in (the order the daemon finds them). */
function contenders(w: World, slots: number[], discovery: number[], xmr = 2n * XMR): OpenedSwap[] {
  const out: OpenedSwap[] = [];
  for (const i of discovery) out[i] = lock(w, slots[i]!, xmr);
  return out;
}
const ORDERS2 = [[0, 1], [1, 0]];
const ORDERS3 = [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]];

describe('the order itself', () => {
  const row = (ref: string, chain: 'solana' | 'ethereum', opened_at: number, openOrder?: [number, number]) => ({ ref, chain, opened_at, facts: openOrder ? { openOrder } : {} });
  it('open time first; within a chain the block (or slot), then the log index; a tie falls back to the swap reference', () => {
    const a = row('b', 'ethereum', 100, [7, 3]);
    expect(chainOrder(a, row('a', 'ethereum', 101, [6, 0]))).toBeLessThan(0); // time decides before anything else
    expect(chainOrder(a, row('a', 'ethereum', 100, [8, 0]))).toBeLessThan(0); // same second: block
    expect(chainOrder(a, row('a', 'ethereum', 100, [7, 4]))).toBeLessThan(0); // same block: log index
    expect(chainOrder(a, row('a', 'ethereum', 100, [7, 3]))).toBeGreaterThan(0); // identical position: the reference
    expect(chainOrder(row('x', 'solana', 100, [50, 0]), row('a', 'ethereum', 100, [1, 0]))).toBeGreaterThan(0); // different chains, same second: the reference
    expect(chainOrder(a, row('a', 'ethereum', 100))).toBeLessThan(0); // a position that could not be read sorts after one that could
    expect(inChainOrder([row('c', 'solana', 5, [9, 0]), row('b', 'solana', 5, [8, 0]), row('a', 'solana', 6, [1, 0])]).map((r) => r.ref)).toEqual(['b', 'c', 'a']);
  });
  it('the position of each swap is recorded when it is adopted, and the listing order of the console is untouched', async () => {
    const { w, d } = await live(WINDOW);
    const late = lock(w, 902);
    const early = lock(w, 901);
    await d.executor.scan();
    expect(d.store.swap(early.pda)!.facts.openOrder).toEqual([901, 0]);
    expect(d.store.swap(late.pda)!.facts.openOrder).toEqual([902, 0]);
    // `swaps()` (the console's list) stays newest first by open time, then reference: the executor has its own order.
    expect(d.store.swaps().map((r) => r.ref)).toEqual([early.pda, late.pda].sort());
    d.store.close();
  });
});

describe('the in-flight exposure limit', () => {
  const toml = WINDOW.replace('[liquidity]', '[liquidity]\nmax_in_flight_xmr = 3');
  it.each(ORDERS2)('two locks of 2 XMR, one fits: the earlier slot is approved, the later rejected (discovered %i then %i)', async (...discovery) => {
    const { w, d } = await live(toml);
    const [early, late] = contenders(w, [700, 701], discovery);
    await d.executor.tick();
    expect([verdict(w, early!), verdict(w, late!)]).toEqual(['approved', 'rejected']);
    expect(d.store.swap(late!.pda)!.facts.approval).toEqual({ approve: false, reason: 0 });
    d.store.close();
  });
  it.each(ORDERS3)('three locks, room for two (limit 4): the two earliest are approved (discovered %i, %i, %i)', async (...discovery) => {
    const { w, d } = await live(toml.replace('max_in_flight_xmr = 3', 'max_in_flight_xmr = 4'));
    const c = contenders(w, [700, 701, 702], discovery);
    await d.executor.tick();
    expect(c.map((s) => verdict(w, s))).toEqual(['approved', 'approved', 'rejected']);
    d.store.close();
  });
  it('stepping the later one first (as an event would) changes nothing; nor does a restart between seeing and deciding', async () => {
    const { w, d } = await live(toml);
    const late = lock(w, 701);
    const early = lock(w, 700);
    // The later lock is stepped alone, before any pass: the earlier one is found and judged first all the same.
    await d.executor.step(late.pda).catch(() => undefined);
    await d.executor.scan();
    await d.executor.step(late.pda);
    expect(verdict(w, late)).toBe('rejected');
    await d.executor.step(early.pda);
    expect(verdict(w, early)).toBe('approved');
    d.store.close();

    const r = await live(toml);
    const late2 = lock(r.w, 701);
    const early2 = lock(r.w, 700);
    await r.d.executor.scan(); // seen, not decided
    expect(r.d.store.swaps().every((s) => s.facts.approval === undefined)).toBe(true);
    r.d.store.close();
    const again = await r.w.boot();
    await again.executor.step(late2.pda);
    await again.executor.step(early2.pda);
    expect([verdict(r.w, early2), verdict(r.w, late2)]).toEqual(['approved', 'rejected']);
    again.store.close();
  });
  it('an earlier lock already approved, its approval still in flight, is not displaced by a later one, across a restart too', async () => {
    const { w, d } = await live(toml);
    const early = lock(w, 700);
    // The approval is signed and broadcast but does not land.
    w.sim.dropSends = 1;
    await d.executor.tick();
    expect(d.store.swap(early.pda)!.facts.approval).toEqual({ approve: true });
    expect(verdict(w, early)).toBe('pending');
    const late = lock(w, 701);
    await d.executor.tick();
    expect(verdict(w, late)).toBe('rejected');
    d.store.close();
    // Restart: the earlier approval is still the daemon's word. Its transaction expired, so it is sent again and lands.
    w.sim.blockHeight += 5_000;
    const again = await w.boot();
    const third = lock(w, 702);
    await again.recover();
    await again.executor.tick();
    expect([verdict(w, early), verdict(w, third)]).toEqual(['approved', 'rejected']);
    expect(w.sim.names(early.pda).filter((n) => n === 'approve')).toHaveLength(1);
    again.store.close();
  });
  it('the same second, the same slot: the lower swap reference wins, whatever the discovery order', async () => {
    for (const discovery of ORDERS2) {
      const { w, d } = await live(toml);
      const c = contenders(w, [700, 700], discovery);
      await d.executor.tick();
      const winner = [c[0]!.pda, c[1]!.pda].sort()[0];
      expect(c.find((s) => verdict(w, s) === 'approved')!.pda).toBe(winner);
      expect(c.filter((s) => verdict(w, s) === 'rejected')).toHaveLength(1);
      d.store.close();
    }
  });
  it('an earlier SECOND beats a lower slot number or reference: on-chain time first', async () => {
    const { w, d } = await live(toml);
    const first = lock(w, 900);
    w.sim.warp(1);
    const second = lock(w, 100);
    await d.executor.step(second.pda).catch(() => undefined);
    await d.executor.tick();
    expect([verdict(w, first), verdict(w, second)]).toEqual(['approved', 'rejected']);
    d.store.close();
  });
});

describe('the per-taker limit and the daily cap', () => {
  it.each(ORDERS2)('per taker (3 XMR): the earlier of two 2 XMR locks of one taker is approved (discovered %i then %i)', async (...discovery) => {
    const { w, d } = await live(WINDOW.replace('[liquidity]', '[liquidity]\nmax_per_taker_xmr = 3'));
    const [early, late] = contenders(w, [700, 701], discovery);
    await d.executor.tick();
    expect([verdict(w, early!), verdict(w, late!)]).toEqual(['approved', 'rejected']);
    d.store.close();
  });
  it.each(ORDERS3)('daily cap (4 XMR): the two earliest of three are approved (discovered %i, %i, %i)', async (...discovery) => {
    const { w, d } = await live(WINDOW.replace('approval_mode = "window"', 'approval_mode = "window"\ndaily_cap_xmr = 4'));
    const c = contenders(w, [700, 701, 702], discovery);
    await d.executor.tick();
    expect(c.map((s) => verdict(w, s))).toEqual(['approved', 'approved', 'rejected']);
    d.store.close();
  });
});

describe('XMR inventory outputs', () => {
  it.each(ORDERS2)('window mode, one unlocked output: the earlier lock is approved, the later rejected for want of an output (discovered %i then %i)', async (...discovery) => {
    const { w, d } = await live(WINDOW, { outputs: [5_050_000_000_000n] });
    const [early, late] = contenders(w, [700, 701], discovery);
    await d.executor.tick();
    expect([verdict(w, early!), verdict(w, late!)]).toEqual(['approved', 'rejected']);
    d.store.close();
  });
  it.each(ORDERS2)('auto mode (both already ACTIVE on chain), one output: the earlier gets its lock; the later walks away at once (discovered %i then %i)', async (...discovery) => {
    const { w, d } = await live(BASE_TOML, { outputs: [5_050_000_000_000n] });
    const c: OpenedSwap[] = [];
    for (const i of discovery) c[i] = w.sim.open({ direction: 0, xmr: 2n * XMR, slot: 700 + i, makerSpendPub: w.sim.takePoolKey(0) });
    // The later one is stepped first, alone: it yields to the earlier one instead of taking the only output.
    await d.executor.scan();
    expect(await d.executor.step(c[1]!.pda)).toMatchObject({ kind: 'waiting', on: 'earlier-lock' });
    expect(d.store.lockTx(c[1]!.pda)).toBeUndefined();
    await d.executor.tick();
    await d.executor.tick();
    expect(w.sim.names(c[0]!.pda)).toEqual(['lock', 'post_notice']);
    expect(w.sim.names(c[1]!.pda)).toEqual(['lock', 'abort']);
    expect(w.xmr.relaysOf('wallet')).toHaveLength(1);
    d.store.close();
  });
  it('with outputs for both, nobody waits', async () => {
    const { w, d } = await live(BASE_TOML);
    const late = w.sim.open({ direction: 0, xmr: 2n * XMR, slot: 701, makerSpendPub: w.sim.takePoolKey(0) });
    const early = w.sim.open({ direction: 0, xmr: 2n * XMR, slot: 700, makerSpendPub: w.sim.takePoolKey(0) });
    await d.executor.scan();
    await d.executor.step(late.pda);
    await d.executor.step(early.pda);
    expect([w.sim.swap(early.pda)!.state, w.sim.swap(late.pda)!.state]).toEqual([SWAP_STATE.NOTICED, SWAP_STATE.NOTICED]);
    d.store.close();
  });
});

describe('the paying balance (buy-XMR)', () => {
  it.each(ORDERS2)('the operator can fund one take of two: the earlier is funded, the later left to lapse (discovered %i then %i)', async (...discovery) => {
    // 500 USDC in the operator's account; each 3 XMR take needs 450.
    const { w, d } = await live(BASE_TOML, { usdc: 500_000_000n });
    const c: OpenedSwap[] = [];
    for (const i of discovery) c[i] = w.sim.open({ direction: 1, asset: 1, xmr: 3n * XMR, slot: 700 + i });
    // The earlier take's funding is signed and broadcast but has not landed when the later one is judged: the balance on chain
    // still shows 500, and 450 of it is already promised.
    w.sim.dropSends = 1;
    await d.executor.tick();
    expect(d.store.swap(c[0]!.pda)!.facts.approval).toEqual({ approve: true });
    expect(d.store.swap(c[1]!.pda)!.facts.approval).toEqual({ approve: false, reason: 0 });
    expect(await d.payingAvailable('usdc_sol')).toBe(50_000_000n);
    // The funding that vanished can no longer land: it is sent again, and only the earlier take is ever funded.
    w.sim.blockHeight += 5_000;
    await d.executor.tick();
    await d.executor.tick();
    expect(w.sim.names(c[0]!.pda)).toEqual(['take', 'fund']);
    expect(w.sim.names(c[1]!.pda)).toEqual(['take']);
    d.store.close();
  });
});

describe('a lock left to the maker holds its place', () => {
  it('an earlier lock above auto_max_xmr waits for the maker and keeps its claim: a later one that only fits without it is rejected; once the maker says no, the next one fits', async () => {
    const toml = `${WINDOW.replace('[liquidity]', '[liquidity]\nmax_in_flight_xmr = 3')}\n[approvals]\nauto_max_xmr = 1.5\n`;
    const { w, d } = await live(toml);
    const late = lock(w, 701, XMR + XMR / 2n);
    const early = lock(w, 700, 2n * XMR);
    await d.executor.tick();
    // The earlier lock: recommended, undecided, held. The later one (1.5 XMR, within the automatic size) does not get its room.
    expect(verdict(w, early)).toBe('pending');
    expect(d.store.swap(early.pda)!.facts).toMatchObject({ held: true });
    expect(d.store.swap(early.pda)!.facts.approval).toBeUndefined();
    expect(verdict(w, late)).toBe('rejected');
    // The maker turns the earlier one down: a lock that arrives now has the room.
    await d.executor.manual(early.pda, { approve: false, rejectReason: 0 });
    expect(verdict(w, early)).toBe('rejected');
    const next = lock(w, 703, XMR + XMR / 2n);
    await d.executor.tick();
    expect(verdict(w, next)).toBe('approved');
    d.store.close();
  });
});
