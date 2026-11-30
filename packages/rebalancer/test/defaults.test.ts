/**
 * The default configuration (owner decision, 2026-11-30): the wXMR bridge is the default venue.
 * A settings file with no `[rebalance.venues.*]` table gets the bridge and nothing else, every
 * refill waits for approval, every limit has a value, and nothing can be paid out until the
 * daemon supplies the maker's own addresses.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AllowlistError, type ExecContext, JupiterClient, REBALANCE_DEFAULTS, Rebalancer, type RefillRequest, type RefillStatus, VENUE_IDS, type VenueAdapter, type VenueQuote,
  WxmrBridgeAdapter, createAdapters, parseRebalanceSettings, parseRebalanceToml,
} from '../src/index.js';
import { FakeChain, FakeJupiter } from './bridge-helpers.js';
import { ALLOW, FixtureHttp, SOL_ADDR, XMR_ADDR, fakeCtx, prices } from './helpers.js';

const NOW = 1_800_000_000;
const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const req = (usd: number): RefillRequest => ({ from: 'usdc_sol', to: 'xmr', amountIn: usdc(usd), rate: 'float', payoutAddress: XMR_ADDR, refundAddress: SOL_ADDR });

describe('default settings', () => {
  const cases: [string, () => ReturnType<typeof parseRebalanceSettings>][] = [
    ['no [rebalance] table at all', () => parseRebalanceSettings(undefined)],
    ['an empty [rebalance] table', () => parseRebalanceToml('[rebalance]\n')],
    ['a file about something else', () => parseRebalanceToml('[pricing]\nrefresh_seconds = 15\n')],
    ['[rebalance] with levels but no venue tables', () => parseRebalanceToml('[rebalance.levels.xmr]\nlow = 10\ntarget = 20\n')],
  ];
  for (const [name, parse] of cases) {
    it(`${name}: the bridge is enabled and is the only venue and the only routing entry`, () => {
      const { settings: s } = parse();
      expect(VENUE_IDS.filter((id) => s.venues[id].enabled)).toEqual(['wxmr_bridge']);
      expect(s.routing.priority).toEqual(['wxmr_bridge']);
      for (const id of ['exchange', 'changenow', 'stealthex', 'houdiniswap', 'fixedfloat'] as const) expect(s.venues[id].enabled).toBe(false);
    });
  }

  it('every limit that protects funds has a value', () => {
    const { settings: s, warnings } = parseRebalanceSettings(undefined);
    expect(s.mode).toBe('approve');
    expect(s.max_cost_pct).toBe(1.5);
    expect(s.max_in_transit_usd).toBe(2000);
    expect(s.test_transfer_usd).toBe(50);
    expect(s.routing).toEqual({ choose: 'priority', priority: ['wxmr_bridge'], max_per_tx_usd: 1000, max_per_day_usd: 10_000, cooldown_minutes: 30, venue_timeout_minutes: 120 });
    expect(s.venues.wxmr_bridge).toEqual({ enabled: true, max_piece_pct_of_pool: 2, max_wxmr_held: 5, redeem_immediately: true, require_heartbeat: true, stalled_redeem_minutes: 60 });
    expect(s.venues.wxmr_bridge.mode).toBeUndefined(); // inherits approve
    expect(s.allowlist).toEqual({ xmr: [], sol: [], eth: [] });
    expect(s.cross_chain.enabled).toBe(false);
    expect(warnings).toEqual([]);
    expect(REBALANCE_DEFAULTS).toMatchObject({ mode: 'approve', max_cost_pct: 1.5, max_in_transit_usd: 2000, test_transfer_usd: 50, max_per_tx_usd: 1000, max_per_day_usd: 10_000, max_wxmr_held: 5, redeem_immediately: true, require_heartbeat: true });
  });

  it('auto is opt-in and is called out', () => {
    expect(parseRebalanceSettings({ mode: 'auto' }).warnings).toEqual(['mode "auto" is on: refills move funds without the maker approving each one']);
    expect(parseRebalanceSettings({ venues: { wxmr_bridge: { enabled: true, mode: 'auto' } } }).warnings).toContain('mode "auto" is on: refills move funds without the maker approving each one');
  });

  it('a routing priority the maker wrote is kept even with no venue tables', () => {
    const { settings } = parseRebalanceSettings({ routing: { priority: ['changenow', 'wxmr_bridge'], max_per_tx_usd: 250 } });
    expect(settings.routing.priority).toEqual(['changenow', 'wxmr_bridge']);
    expect(settings.routing.max_per_tx_usd).toBe(250);
    expect(settings.venues.wxmr_bridge.enabled).toBe(true);
    expect(settings.venues.changenow.enabled).toBe(false);
  });
});

describe('a file that sets venues is read exactly as written', () => {
  it('an explicit enabled = false turns the bridge off, and nothing else comes on', () => {
    const { settings: s } = parseRebalanceToml('[rebalance.venues.wxmr_bridge]\nenabled = false\n');
    expect(VENUE_IDS.filter((id) => s.venues[id].enabled)).toEqual([]);
  });

  it('a file that enables another venue and does not list the bridge does not get the bridge, and says so', () => {
    const { settings: s, warnings } = parseRebalanceToml('[rebalance.venues.changenow]\nenabled = true\napi_key_env = "CN"\n');
    expect(VENUE_IDS.filter((id) => s.venues[id].enabled)).toEqual(['changenow']);
    expect(warnings).toContain('rebalance.venues has no wxmr_bridge table: the default venue is not listed and stays off');
    expect(s.routing.priority).toEqual([...VENUE_IDS]);
  });

  it('a bridge table without `enabled` stays off, with a warning', () => {
    const { settings: s, warnings } = parseRebalanceToml('[rebalance.venues.wxmr_bridge]\nmax_cost_pct = 0.8\n');
    expect(s.venues.wxmr_bridge.enabled).toBe(false);
    expect(warnings).toContain('rebalance.venues.wxmr_bridge has settings but no `enabled`; it stays off');
  });

  it("DESIGN's example still parses unchanged and means what it says: its own caps, not the defaults", () => {
    const design = readFileSync(fileURLToPath(new URL('../../../docs/DESIGN.md', import.meta.url)), 'utf8');
    const block = [...design.matchAll(/```toml\n([\s\S]*?)```/g)].map((m) => m[1]!).find((b) => b.includes('[rebalance]'))!;
    const { settings: s, warnings } = parseRebalanceToml(block);
    expect(s.mode).toBe('approve');
    expect([s.max_cost_pct, s.max_in_transit_usd, s.test_transfer_usd]).toEqual([1.5, 50_000, 50]);
    expect([s.routing.choose, s.routing.max_per_tx_usd, s.routing.max_per_day_usd]).toEqual(['best_quote', 20_000, 150_000]);
    expect(s.routing.priority).toEqual(['wxmr_bridge', 'exchange', 'changenow', 'fixedfloat', 'stealthex', 'houdiniswap']);
    expect(s.venues.wxmr_bridge).toEqual({ enabled: true, max_cost_pct: 1.0, max_piece_pct_of_pool: 2.0, max_wxmr_held: 5, redeem_immediately: true, require_heartbeat: true, reserve_proof_check_above_xmr: 50, stalled_redeem_minutes: 60 });
    // As written: the bridge, ChangeNOW and FixedFloat on; the placeholder exchange and the two unconfirmed services off.
    expect(VENUE_IDS.filter((id) => s.venues[id].enabled)).toEqual(['wxmr_bridge', 'changenow', 'fixedfloat']);
    expect(warnings.some((w) => w.includes('default venue'))).toBe(false);
  });
});

/** A stand-in for the bridge adapter that prices at 0.6% and records what it is asked to do. */
class Bridge implements VenueAdapter {
  readonly id = 'wxmr_bridge' as const;
  quotes: RefillRequest[] = [];
  executed: VenueQuote[] = [];
  statuses = new Map<string, RefillStatus>();
  async health() { return { ok: true }; }
  async limits() { return { min: usdc(42), max: null }; }
  async quote(r: RefillRequest): Promise<VenueQuote> {
    this.quotes.push(r);
    const amountOut = BigInt(Math.floor((Number(r.amountIn!) / 1e6) * 0.994 / 400 * 1e12));
    return { venue: this.id, request: r, amountIn: r.amountIn!, amountOut, feesUsd: 0, costPct: 0.6, expiresAt: NOW + 1e7, raw: {} };
  }
  async execute(q: VenueQuote, ctx: ExecContext) {
    await ctx.sendSol({ kind: 'transfer', asset: 'usdc_sol', to: 'pool', amount: q.amountIn });
    this.executed.push(q);
    const handle = `wxmr_bridge:${this.executed.length}`;
    this.statuses.set(handle, { state: 'processing', txids: [] });
    return { handle };
  }
  async status(h: string) { return this.statuses.get(h)!; }
}

describe('the default configuration in use', () => {
  const build = (allowlist = ALLOW) => {
    const { settings } = parseRebalanceSettings(undefined);
    const bridge = new Bridge();
    const ctx = fakeCtx(NOW);
    const rb = new Rebalancer({ settings, adapters: { wxmr_bridge: bridge }, prices: prices(), allowlist, now: () => ctx.clock.t });
    return { rb, bridge, ctx, settings };
  };

  it('pays out nowhere until the daemon supplies the maker\'s own addresses', async () => {
    const { settings } = parseRebalanceSettings(undefined);
    const bridge = new Bridge();
    const ctx = fakeCtx(NOW);
    const rb = new Rebalancer({ settings, adapters: { wxmr_bridge: bridge }, prices: prices(), now: () => NOW }); // the settings' own, empty, allow-list
    await expect(rb.run(req(500), ctx)).rejects.toThrow(AllowlistError);
    expect(bridge.quotes).toEqual([]);
    expect(ctx.sol).toEqual([]);
  });

  it('routes a refill to the bridge, waits for approval, and starts with a 50 USD test transfer', async () => {
    const { rb, bridge, ctx } = build();
    const res = await rb.run(req(800), ctx);
    expect(res.outcome).toBe('awaiting_approval');
    expect(res.refill).toMatchObject({ venue: 'wxmr_bridge', test: true, valueUsd: 50 });
    expect(res.plan.candidates.map((c) => c.venue)).toEqual(['wxmr_bridge']);
    expect(ctx.sol).toEqual([]); // nothing moves without the maker
    expect(rb.inTransitUsd()).toBe(0);

    const r = await rb.approve(res.refill!.id, ctx);
    expect(ctx.sol.map((s) => (s as { amount: bigint }).amount)).toEqual([usdc(50)]);
    bridge.statuses.set(r.handle!, { state: 'done', received: r.quote.amountOut, txids: [] });
    await rb.tick(ctx);
    // The rest of the approved refill follows the test transfer.
    expect(ctx.sol.map((s) => (s as { amount: bigint }).amount)).toEqual([usdc(50), usdc(750)]);
  });

  it('cuts a refill to 1,000 USD, keeps at most 2,000 USD in transit and 10,000 USD a day, and refuses a cost above 1.5%', async () => {
    const { rb, bridge, ctx, settings } = build();
    settings.test_transfer_usd = 0; // look at the caps on their own
    const approveNext = async (usd: number) => {
      const res = await rb.run(req(usd), ctx);
      return res.refill ? rb.approve(res.refill.id, ctx) : res;
    };
    const first = await approveNext(5000);
    expect(first).toMatchObject({ valueUsd: 1000 });
    await approveNext(5000);
    expect(rb.inTransitUsd()).toBe(2000);
    const third = await rb.run(req(5000), ctx);
    expect(third).toMatchObject({ outcome: 'skipped', plan: { reason: 'max_in_transit_usd is used up' } });

    // Finish refills as they go: the daily cap stops the eleventh thousand.
    for (const h of [...bridge.statuses.keys()]) bridge.statuses.set(h, { state: 'done', received: 1n, txids: [] });
    await rb.tick(ctx);
    for (let i = 0; i < 8; i++) {
      const r = await approveNext(1000);
      bridge.statuses.set((r as { handle: string }).handle, { state: 'done', received: 1n, txids: [] });
      await rb.tick(ctx);
    }
    expect(rb.daySpentUsd()).toBe(10_000);
    expect(await rb.run(req(1000), ctx)).toMatchObject({ outcome: 'skipped', plan: { reason: 'max_per_day_usd is used up' } });

    ctx.clock.t += 86_401;
    bridge.quote = async (r) => ({ venue: 'wxmr_bridge', request: r, amountIn: r.amountIn!, amountOut: 1n, feesUsd: 0, costPct: 1.51, expiresAt: NOW + 1e9, raw: {} });
    expect((await rb.run(req(1000), ctx)).plan.reason).toMatch(/total cost 1.51% is above the 1.5% limit/);
  });

  it('createAdapters builds the bridge alone, hands it the 1.5% limit and the 5 wXMR cap, and needs the RPC and wallet from the daemon', () => {
    const { settings } = parseRebalanceSettings(undefined);
    const none = createAdapters({ settings, http: new FixtureHttp([]), prices: prices(), allowlist: ALLOW });
    expect(none.adapters).toEqual({});
    expect(none.warnings).toEqual(['the wXMR bridge is enabled but no Solana RPC or wallet was supplied; the bridge venue is off']);
    const built = createAdapters({ settings, http: new FixtureHttp([]), prices: prices(), allowlist: ALLOW, solanaRpc: new FakeChain(), solanaWallet: SOL_ADDR });
    expect(Object.keys(built.adapters)).toEqual(['wxmr_bridge']);
    expect(built.warnings).toEqual([]);
  });

  it('the real bridge adapter under default settings: a later piece above 1.5% is not bought, and no more than 5 wXMR is held', async () => {
    const { settings } = parseRebalanceSettings(undefined);
    const chain = new FakeChain();
    const jup = new FakeJupiter();
    const ctx = fakeCtx(NOW, chain.onSol);
    chain.clock = ctx.clock;
    chain.setHeartbeat({ updatedAt: NOW - 30 });
    chain.swapDelivers = () => 1_240_000_000_000n;
    const { adapters } = createAdapters({ settings, http: jup, prices: prices(), allowlist: ALLOW, solanaRpc: chain, solanaWallet: SOL_ADDR, now: () => ctx.clock.t, poolDepth: async () => ({ usd: 25_000 }) });
    const bridge = adapters.wxmr_bridge! as WxmrBridgeAdapter;
    // 2% of a 25,000 USD pool = 500 USD a piece.
    const q = await bridge.quote(req(1000));
    expect(q.pieces).toBe(2);
    const { handle } = await bridge.execute(q, ctx);
    expect(ctx.sol.length).toBe(2); // swap + immediate redemption (redeem_immediately)
    jup.poolPrice = 408; // 2% above the reference: over the global 1.5% the bridge inherits
    await bridge.advance(handle, ctx);
    expect(ctx.sol.length).toBe(2);
    expect(ctx.journalled.at(-1)).toMatchObject({ step: 'wxmr_bridge.stopped' });

    // The 5 wXMR default cap: with 4.5 wXMR already in the wallet a further ~1.24 is not bought.
    jup.poolPrice = 401.6;
    chain.setWxmr(4_500_000_000_000n);
    await expect(bridge.execute(await bridge.quote(req(500)), ctx)).rejects.toThrow(/more than 5 wXMR in the wallet/);
    expect(new JupiterClient({ http: jup })).toBeDefined();
  });
});
