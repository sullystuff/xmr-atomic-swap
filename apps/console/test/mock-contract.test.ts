/**
 * The mock daemon held to the daemon's contract (BUG-6: the mock once returned a reason the real
 * daemon never sends, and the tests passed on it).
 *
 * `src/mock/contract.ts` is the offer, status and swap shapes as run-time values; `tsc` keeps
 * them identical to the protocol's types plus the daemon's documented additions. Here every
 * answer of the mock, in every state the tests put it in, goes through them: a key outside the
 * contract, a missing key, a wrong type or a value outside an enumeration fails. The mock's
 * reasons are also checked against the daemon's own source text.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COUNTER_NAMES, MARKETS, SWAP_STATE_NAMES } from '@xmrswap/protocol';
import { DaemonClient } from '../src/api/client.js';
import { OFFER_OFF_CODES, OFFER_STATES, PRICE_WAIT_CODES, REBALANCE_REFUSALS, REDEEM_STATES, type OfferOffCode } from '../src/api/extensions.js';
import { bridgeProbe, findings, offerView, priceWait, rebalanceAdditions, redeemView, statusView, swapDetail, swapSummary } from '../src/mock/contract.js';
import { DAEMON_TEXT, MOCK_TOKEN, MockDaemon, offerState, type MockOptions } from '../src/mock/daemon.js';
import { REF } from '../src/mock/fixtures.js';
import { DESIGN_BOTH_TOML } from './design.js';
import { mockFetch } from '../src/mock/transport.js';

const T0 = 1_795_000_000;
const POOL_ONLY = '[pricing.sources.wxmr_pool]\ntoken = "T"\npool = "P"\nbase_vault = "B"\nquote_vault = "Q"\n[liquidity]\noutput_ladder = [{ size_xmr = 5, count = 4 }]\n[daemon]\nmode = "live"\n[markets.usdc_sol.sell_xmr]\nenabled = true\nsource = "wxmr_pool"\nfallbacks = ["coingecko"]\n[markets.usdc_eth.sell_xmr]\nenabled = true\n';

/** Every state the suite puts the mock in that changes an offer, the status or a swap. */
const WORLDS: Record<string, { options?: MockOptions; prepare?: (d: MockDaemon) => unknown }> = {
  'as it starts': {},
  'empty': { options: { empty: true } },
  'dry run': { options: { toml: DESIGN_BOTH_TOML } },
  'a frozen swap': { options: { frozen: true } },
  'no blob endpoint': { options: { blobEndpoint: false } },
  'the averaging window filling': { options: { toml: POOL_ONLY }, prepare: (d) => (d.poolWindow('wxmr_pool', { have: 40, of: 300 }), d.sourceFault('coingecko', { code: 'unavailable', message: 'HTTP 429' })) },
  'a source stale, the fallback pricing': { options: { toml: POOL_ONLY }, prepare: (d) => d.sourceFault('wxmr_pool', { code: 'stale', message: 'old' }) },
  'below minimum liquidity': { options: { toml: POOL_ONLY }, prepare: (d) => (d.sourceFault('wxmr_pool', { code: 'below_min_liquidity', message: 'thin' }), d.sourceFault('coingecko', { code: 'other', message: 'something else' })) },
  'a placeholder pool and its fallback down': { prepare: (d) => d.sourceFault('coingecko', { code: 'unavailable', message: 'HTTP 429' }) },
  'a protocol fee in force': { prepare: (d) => (d.setProtocolFee('solana', 3), d.setProtocolFee('ethereum', 5)) },
  'the fee above an offer’s limit': { options: { toml: `${POOL_ONLY.replace('source = "wxmr_pool"', 'source = "wxmr_pool"\nmax_fee_bps = 1')}` }, prepare: (d) => d.setProtocolFee('solana', 2) },
  'the fee unreadable on a chain': { prepare: (d) => d.setProtocolFee('ethereum', null) },
  'a guardrail stop': { prepare: (d) => d.guardrail({ code: 'volatility_pause', message: 'moved 6%' }) },
  'paused by the operator': { prepare: (d) => void d.handle({ method: 'POST', path: '/api/pause', authorization: `Bearer ${MOCK_TOKEN}` }) },
  'a chain down and caps unreadable': { prepare: (d) => ((d.disconnected = { ethereum: 'connection refused' }), d.setCaps('sol', null)) },
  'caps reached': { prepare: (d) => d.setCaps('usdc_sol', { on: true, max_swap: '1000000', max_open: '1000000', open_value: '1000000', frozen: true }) },
  'payouts parked': { prepare: (d) => (d.parkPayout(REF.done1, 'Maker', { ownerOnly: true }), d.parkPayout(REF.done2, 'Taker', { none: true }), d.parkPayout(REF.done3, 'Payout')) },
  'degraded for another reason': { prepare: (d) => ((d.extraDegraded = [{ code: 'x', message: 'y' }]), (d.watcherState = { reachable: false, solana: null, ethereum: null, watching: 0 })) },
};

describe('the mock answers inside the daemon’s contract', () => {
  it.each(Object.keys(WORLDS))('%s: every offer, the status and every swap conform', async (name) => {
    const world = WORLDS[name] as (typeof WORLDS)[string];
    const daemon = new MockDaemon({ now: () => T0, ...world.options });
    await world.prepare?.(daemon);
    const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(daemon) });
    const problems: string[] = [];
    const offers = (await client.call('offers')).offers;
    expect(offers).toHaveLength(8);
    offers.forEach((o) => problems.push(...findings(offerView, o, `offers.${o.market}.${o.direction}`)));
    problems.push(...findings(statusView, await client.call('status'), 'status'));
    const swaps = [...(await client.call('swaps', { body: { limit: 500 } })).swaps, ...(await client.call('swaps', { body: { open: false, limit: 500 } })).swaps];
    for (const s of swaps) {
      problems.push(...findings(swapSummary, s, `swaps.${s.ref.slice(0, 8)}`));
      problems.push(...findings(swapDetail, await client.call('swap', { params: { ref: s.ref } }), `swap.${s.ref.slice(0, 8)}`));
    }
    if (!world.options?.empty) expect(swaps.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
    // What an offer says of itself hangs together the way the daemon builds it.
    for (const o of offers) {
      if (o.live) expect(o.enabled).toBe(true);
      if (o.enabled) expect([o.disabled_reason, o.price_wait ?? null, o.terms.enabled]).toEqual([undefined, null, true]);
      if (o.price_wait) expect([o.enabled, o.terms.enabled, o.price_tiers]).toEqual([false, true, []]);
      if (!o.terms.enabled) expect(o.price_wait ?? null).toBeNull();
      // A31: `state` and `disabled_code` are the daemon's own function of each other, on every offer.
      expect(o.state).toBe(offerState(o.disabled_code as OfferOffCode | null));
      expect(o.disabled_code === null).toBe(o.enabled);
      expect(o.cap === null).toBe(o.disabled_code !== 'cap_reached');
      expect((o.price_wait ?? null) !== null).toBe(['price_waiting', 'price_paused', 'no_price'].includes(o.disabled_code ?? ''));
      if (!o.terms.enabled) expect(['switched_off', 'config']).toContain(o.disabled_code);
    }
  });

  it('the worlds above produce every price_wait code, every swap state the fixtures hold and both cap codes', async () => {
    const codes = new Set<string>();
    const caps = new Set<string>();
    const off = new Set<string>();
    for (const world of Object.values(WORLDS)) {
      const daemon = new MockDaemon({ now: () => T0, ...world.options });
      await world.prepare?.(daemon);
      const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(daemon) });
      for (const o of (await client.call('offers')).offers) {
        if (o.price_wait) [o.price_wait.code, ...(o.price_wait.tried ?? []).map((t) => t.code)].forEach((c) => codes.add(c));
        if (o.cap_reached) caps.add(o.cap_reached);
        if (o.disabled_code) off.add(o.disabled_code);
      }
    }
    for (const code of ['averaging_window', 'unavailable', 'below_min_liquidity', 'volatility_pause', 'other', 'missing_price']) expect([...codes]).toContain(code);
    for (const code of ['fee_above_limit', 'fee_unreadable', 'caps_unreadable', 'cap_reached', 'operator_pause', 'switched_off']) expect([...off]).toContain(code);
    for (const c of codes) expect(PRICE_WAIT_CODES as readonly string[]).toContain(c);
    expect([...caps]).toContain('OpenCapExceeded');
  });
});

describe('the shapes themselves refuse what the contract does not hold', () => {
  const daemon = new MockDaemon({ now: () => T0 });
  const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(daemon) });
  it('an unknown key, a missing key, a wrong type and a value outside an enumeration are each a finding', async () => {
    const offer = (await client.call('offers')).offers[0] as unknown as Record<string, unknown>;
    expect(findings(offerView, offer, 'o')).toEqual([]);
    expect(findings(offerView, { ...offer, wait_reason: 'x' }, 'o')).toEqual(['o.wait_reason: not in the contract']);
    const { live: _live, ...noLive } = offer;
    expect(findings(offerView, noLive, 'o')).toEqual(['o.live: is missing']);
    expect(findings(offerView, { ...offer, capacity_xmr: 5 }, 'o')).toEqual(['o.capacity_xmr: expected a string, got 5']);
    expect(findings(offerView, { ...offer, capacity_limit: 'caps' }, 'o')).toEqual(['o.capacity_limit: "caps" is not one of "inventory", "max_swap", "max_open", "config"']);
    expect(findings(offerView, { ...offer, terms: { ...(offer.terms as object), approval_mode: 'manual' } }, 'o')).toEqual(['o.terms.approval_mode: "manual" is not one of "auto", "window", "advance"']);
    expect(findings(offerView, { ...offer, price_wait: { code: 'window', source: 's', message: 'm' } }, 'o')[0]).toContain('o.price_wait.code: "window" is not one of "averaging_window"');
    expect(findings(priceWait, { code: 'stale', source: 's', message: 'm', tried: [{ source: 's', code: 'stale' }] }, 'w')).toEqual(['w.tried[0].message: is missing']);
    const status = (await client.call('status')) as unknown as Record<string, unknown>;
    expect(findings(statusView, { ...status, mode: 'paper' }, 's')).toEqual(['s.mode: "paper" is not one of "dry_run", "live"']);
    expect(findings(statusView, { ...status, degraded: { state: true } }, 's')).toEqual(['s.degraded.reasons: is missing']);
    const swap = (await client.call('swap', { params: { ref: REF.done1 } })) as unknown as Record<string, unknown>;
    expect(findings(swapDetail, { ...swap, state: 'SETTLED' }, 'x')[0]).toContain('x.state: "SETTLED" is not one of "NONE"');
    expect(findings(swapDetail, { ...swap, parked: [{ for: 'owner', amount: '1', account: null, action: 'withdraw' }] }, 'x')[0]).toContain('x.parked[0].for: "owner" is not one of');
    expect(findings(swapSummary, swap, 'x').some((f) => f.endsWith('not in the contract'))).toBe(true);
  });
  it('the enumerations are the protocol’s own lists', () => {
    for (const m of MARKETS) expect(findings(offerView, { market: m }, 'o').some((f) => f.startsWith('o.market'))).toBe(false);
    expect(findings(offerView, { market: 'btc' }, 'o').some((f) => f.startsWith('o.market'))).toBe(true);
    for (const s of SWAP_STATE_NAMES) expect(findings(swapSummary, { state: s }, 'x').some((f) => f.startsWith('x.state'))).toBe(false);
    for (const c of COUNTER_NAMES) expect(findings(swapSummary, { outcome: c }, 'x').some((f) => f.startsWith('x.outcome'))).toBe(false);
    expect(findings(swapSummary, { outcome: 'won' }, 'x').some((f) => f.startsWith('x.outcome'))).toBe(true);
  });
});

describe('the offer codes are the daemon’s', () => {
  const engine = readFileSync(path.resolve(__dirname, '../../../packages/daemon/src/offers/engine.ts'), 'utf8');
  it('every disabled_code and every state of the console’s lists is in the daemon’s engine, and the other way round', () => {
    const codes = /export type OfferOffCode = ([^;]+);/.exec(engine)?.[1]?.match(/'([a-z_]+)'/g)?.map((x) => x.slice(1, -1));
    expect(codes).toEqual([...OFFER_OFF_CODES]);
    const states = /export function offerState\([^)]*\): ([^{]+)\{/.exec(engine)?.[1]?.match(/'([a-z_]+)'/g)?.map((x) => x.slice(1, -1));
    expect(states).toEqual([...OFFER_STATES]);
  });
  it('the mock maps a code to a state as the daemon does', () => {
    const body = engine.slice(engine.indexOf('export function offerState('));
    for (const code of OFFER_OFF_CODES) {
      // The daemon's switch: the first `return` after the case label of this code (or the default, `off`).
      const at = body.indexOf(`case '${code}':`);
      const want = at < 0 ? 'off' : /return '([a-z_]+)'/.exec(body.slice(at))?.[1];
      expect([code, offerState(code)]).toEqual([code, want]);
    }
    expect(offerState(null)).toBe('live');
  });
});

describe('the mock’s reasons are the daemon’s words', () => {
  const src = path.resolve(__dirname, '../../../packages/daemon/src');
  const read = (dir: string): string =>
    readdirSync(path.join(src, dir))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => readFileSync(path.join(src, dir, f), 'utf8'))
      .join('\n');
  const daemonSource = ['offers', 'config', 'pricing'].map(read).join('\n');
  it.each(Object.entries(DAEMON_TEXT))('%s: "%s" appears in the daemon’s offer, configuration or pricing source', (_name, words) => {
    expect(daemonSource).toContain(words);
  });
  it('and the mock uses no other reason for an offer it does not publish, except a cap’s', async () => {
    const fixed = [DAEMON_TEXT.switchedOff, DAEMON_TEXT.paused, DAEMON_TEXT.placeholderSources, `${DAEMON_TEXT.feeUnreadable}${DAEMON_TEXT.feeUnreadableEnd}`, DAEMON_TEXT.noBlobEndpoint, `${DAEMON_TEXT.capsUnreadable}${DAEMON_TEXT.capsUnreadableEnd}`];
    for (const world of Object.values(WORLDS)) {
      const daemon = new MockDaemon({ now: () => T0, ...world.options });
      await world.prepare?.(daemon);
      const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(daemon) });
      for (const o of (await client.call('offers')).offers) {
        if (o.disabled_reason === undefined || o.cap_reached) continue;
        expect(fixed.includes(o.disabled_reason as (typeof fixed)[number]) || o.disabled_reason.startsWith(DAEMON_TEXT.guardrail) || o.disabled_reason === `${DAEMON_TEXT.feeAbove}${o.fee_limit?.fee_bps} bps, this offer accepts up to ${o.fee_limit?.max_fee_bps} bps` || o.disabled_reason === `${DAEMON_TEXT.noReference}: ${o.price_wait?.source}: ${o.price_wait?.message}`).toBe(true);
      }
    }
  });
});

describe('rebalancing: the additions, the probe and the redemptions are the daemon’s (A35 to A37)', () => {
  const src = readFileSync(path.resolve(__dirname, '../../../packages/daemon/src/rebalance/index.ts'), 'utf8');
  const keysOf = (iface: string): string[] => [...(new RegExp(`export interface ${iface} \\{([\\s\\S]*?)\\n\\}`).exec(src)?.[1] ?? '').matchAll(/^\s{2}([a-z_]+)\??:/gm)].map((m) => m[1] as string);
  const shapeKeys = (schema: { check: (v: unknown, p: string, out: string[]) => void }): string[] => findings(schema as never, {}, 'x').map((f) => f.slice(2, f.indexOf(':')));

  it('the probe report and the redemption have the daemon’s fields, states and refusal codes', () => {
    expect(shapeKeys(bridgeProbe)).toEqual(keysOf('BridgeProbeView'));
    // `outcome` is added by the three routes, not part of the stored view.
    expect(shapeKeys(redeemView)).toEqual(keysOf('RedeemView'));
    const states = /state: ('awaiting_approval'[^;]+);/.exec(src)?.[1]?.match(/'([a-z_]+)'/g)?.map((x) => x.slice(1, -1));
    expect(states).toEqual([...REDEEM_STATES]);
    const codes = /readonly code: ([^,]+),/.exec(src)?.[1]?.match(/'([a-z_]+)'/g)?.map((x) => x.slice(1, -1));
    expect(codes).toEqual([...REBALANCE_REFUSALS]);
    for (const k of ['limits', 'priority', 'allowlist', 'bridge_probe', 'redeems']) expect(src).toContain(`${k}:`);
    for (const k of shapeKeys(rebalanceAdditions).filter((x) => x.startsWith('limits.') === false)) expect(['limits', 'priority', 'allowlist', 'bridge_probe', 'redeems']).toContain(k);
    const limits = /limits: \{([^}]+)\}/.exec(src)?.[1]?.match(/([a-z_]+):/g)?.map((x) => x.slice(0, -1));
    expect(limits).toEqual(['max_cost_pct', 'max_per_tx_usd', 'max_per_day_usd', 'test_transfer_usd', 'max_wxmr_held', 'redeem_immediately', 'require_heartbeat']);
  });

  it('every answer of the mock conforms, before and after a probe, a failed probe and a redemption', async () => {
    const daemon = new MockDaemon({ now: () => T0, toml: '[daemon]\nmode = "live"\n', empty: true });
    daemon.wxmrHeld = '3000000000000';
    const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(daemon) });
    const additions = async (): Promise<string[]> => {
      const r = (await client.call('rebalance')) as unknown as Record<string, unknown>;
      return findings(rebalanceAdditions, Object.fromEntries(['limits', 'priority', 'allowlist', 'bridge_probe', 'redeems'].map((k) => [k, r[k]])), 'rebalance');
    };
    expect(await additions()).toEqual([]);
    expect(findings(bridgeProbe, await client.probeBridge(), 'probe')).toEqual([]);
    const proposed = await client.redeemHeld('1000000000000');
    expect(findings(redeemView, proposed, 'redeem')).toEqual([]);
    expect(findings(redeemView, await client.approveRedeem(proposed.id), 'approved')).toEqual([]);
    expect(findings(redeemView, await client.cancelRedeem((await client.redeemHeld()).id), 'cancelled')).toEqual([]);
    daemon.bridgeProbe = { checks: [{ id: 'fee', status: 'fail', expected: '50 bps', found: '9 bps' }] };
    expect(findings(bridgeProbe, await client.probeBridge(), 'failed probe')).toEqual([]);
    expect(await additions()).toEqual([]);
    // The frozen part of the response carries nothing else: every other key is the protocol's.
    const r = (await client.call('rebalance')) as unknown as Record<string, unknown>;
    expect(Object.keys(r).sort()).toEqual(['allowlist', 'bridge_probe', 'in_transit_usd', 'levels', 'limits', 'max_in_transit_usd', 'mode', 'priority', 'redeems', 'refills', 'venues']);
  });
});
