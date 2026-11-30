// The wXMR bridge as the default refill venue (owner decision, 2026-11-30): the package's defaults
// as the daemon runs them, the read-only probe, approval before anything moves, and redeeming wXMR
// the maker is left holding. Bridge accounts are the rebalancer package's own in-memory fixtures
// (hand-encoded; nothing is captured from chain): NO refill has ever run against the live bridge.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey, Transaction } from '@solana/web3.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { init } from '@xmrswap/core-wasm';
import { BPF_UPGRADEABLE_LOADER_ID, BRIDGE_PROGRAM_ID, type HttpClient, type HttpRequest, REBALANCE_DEFAULTS, type RpcAccount, TOKEN_PROGRAM_ID, WXMR_MINT, associatedTokenAddress, bridgePdas } from '@xmrswap/rebalancer';
import { ata, seedSigner } from '@xmrswap/sdk';
import { FakeChain, FakeJupiter, enc, reserveReport } from '../../rebalancer/test/bridge-helpers.js';
import { type ApiServer, startApi } from '../src/api/server.js';
import { loadConfig } from '../src/config/load.js';
import type { Daemon } from '../src/daemon.js';
import { BASE_TOML, type World, makeWorld } from './world.js';

beforeAll(async () => {
  await init();
});
const here = path.dirname(fileURLToPath(import.meta.url));
const changenow = JSON.parse(readFileSync(path.resolve(here, '../../rebalancer/test/fixtures/changenow.json'), 'utf8')) as Record<string, Record<string, unknown>>;
const DEPOSIT = seedSigner(new Uint8Array(32).fill(0x66)).publicKey;
const P = bridgePdas();
const XMR = 1_000_000_000_000n;
const open: { api?: ApiServer; d?: Daemon }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.api?.close();
    o.d?.store.close();
  }
});

/** A bridge in the state the adapter expects, for the operator's wallet (the layout of the package's own probe fixture). */
function bridgeChain(w: World, o: { wxmr?: bigint; healthy?: boolean } = {}): FakeChain {
  const chain = new FakeChain();
  const now = Number(w.sim.now);
  chain.clock.t = now;
  const set = (k: PublicKey, a: RpcAccount) => chain.accounts.set(k.toBase58(), a);
  const operator = new PublicKey(w.keystore.solana.publicKey);
  set(associatedTokenAddress(operator, WXMR_MINT), enc.token(WXMR_MINT, operator, o.wxmr ?? 0n));
  if (o.healthy === false) {
    // A program that is not the bridge the adapter was written for: no config account, no mint.
    chain.accounts.delete(P.config().toBase58());
    return chain;
  }
  set(BRIDGE_PROGRAM_ID, { owner: BPF_UPGRADEABLE_LOADER_ID.toBase58(), data: new Uint8Array(36), lamports: 1n });
  const mint = Buffer.alloc(82);
  mint.writeUInt32LE(1, 0);
  P.config().toBuffer().copy(mint, 4);
  mint.writeBigUInt64LE(800_000_000_000_000n, 36);
  mint[44] = 12;
  mint[45] = 1;
  set(WXMR_MINT, { owner: TOKEN_PROGRAM_ID.toBase58(), data: new Uint8Array(mint), lamports: 1n });
  set(P.feeTreasury(), enc.token(WXMR_MINT, P.config(), 3_000_000_000_000n));
  const reserveId = (now - 6 * 3600) * 1000;
  set(P.audit(BigInt(reserveId)), enc.audit(BigInt(reserveId), reserveReport(reserveId)));
  chain.setHeartbeat({ updatedAt: now - 80, observedAt: now - 95, latestReserve: { account: P.audit(BigInt(reserveId)).toBase58(), id: reserveId } });
  return chain;
}
async function boot(toml: string, o: { chain?: (w: World) => FakeChain; http?: HttpClient; env?: (n: string) => string | undefined } = {}): Promise<{ w: World; d: Daemon; chain: FakeChain | null; api: ApiServer; post: (p: string, body?: unknown) => Promise<{ status: number; body: any }>; get: (p: string) => Promise<any> }> {
  const w = await makeWorld(toml);
  w.prices.xmr = 400;
  w.prices.sol = 200;
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, 100_000_000_000n, true);
  w.sim.fake.setAccount(ata(w.keystore.solana.publicKey, w.sim.usdcMint).toBase58(), 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data);
  const chain = o.chain ? o.chain(w) : null;
  const d = await w.boot({ ...(chain ? { bridgeRpc: chain } : {}), venueHttp: o.http ?? new FakeJupiter(), ...(o.env ? { env: o.env } : {}) });
  await d.start();
  const api = await startApi(d, { bind: '127.0.0.1:0' });
  open.push({ api, d });
  const headers = { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' };
  const post = async (p: string, body: unknown = {}) => {
    const r = await fetch(`${api.url}${p}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const get = async (p: string) => (await fetch(`${api.url}${p}`, { headers })).json();
  return { w, d, chain, api, post, get };
}

describe('the package\'s defaults, as the daemon runs them', () => {
  it('no [rebalance] section: the bridge only, approve mode, the conservative limits, and an allow-list of the maker\'s own addresses and nothing else', async () => {
    const r = loadConfig(BASE_TOML.replaceAll('__OWNER__', seedSigner(new Uint8Array(32).fill(2)).publicKey));
    expect(r.validation.errors).toEqual([]);
    const s = r.config!.rebalance;
    expect(s.mode).toBe('approve');
    expect(s.routing.priority).toEqual(['wxmr_bridge']);
    expect(Object.entries(s.venues).filter(([, v]) => v.enabled).map(([id]) => id)).toEqual(['wxmr_bridge']);
    expect({ cost: s.max_cost_pct, transit: s.max_in_transit_usd, test: s.test_transfer_usd, tx: s.routing.max_per_tx_usd, day: s.routing.max_per_day_usd, held: s.venues.wxmr_bridge.max_wxmr_held, redeem: s.venues.wxmr_bridge.redeem_immediately, hb: s.venues.wxmr_bridge.require_heartbeat })
      .toEqual({ cost: 1.5, transit: 2_000, test: 50, tx: 1_000, day: 10_000, held: 5, redeem: true, hb: true });
    expect(s.max_in_transit_usd).toBe(REBALANCE_DEFAULTS.max_in_transit_usd);
    expect(s.allowlist).toEqual({ xmr: [], sol: [], eth: [] });

    const { w, get } = await boot(BASE_TOML, { chain: (w) => bridgeChain(w) });
    const view = await get('/api/rebalance');
    expect(view).toMatchObject({
      mode: 'approve', in_transit_usd: 0, max_in_transit_usd: 2_000, refills: [], redeems: [], priority: ['wxmr_bridge'],
      limits: { max_cost_pct: 1.5, max_per_tx_usd: 1_000, max_per_day_usd: 10_000, test_transfer_usd: 50, max_wxmr_held: 5, redeem_immediately: true, require_heartbeat: true },
      // The package's own list is empty and allows nothing: these are what the daemon supplies.
      allowlist: { xmr: [w.xmr.walletAddress], sol: [w.keystore.solana.publicKey, w.sim.maker().payout], eth: [] },
    });
    expect(view.venues.map((v: { id: string; enabled: boolean }) => [v.id, v.enabled])).toEqual([['wxmr_bridge', true], ['exchange', false], ['changenow', false], ['stealthex', false], ['houdiniswap', false], ['fixedfloat', false]]);
    expect(view.venues[0]).toMatchObject({ mode: 'approve', healthy: true });
  });

  it('a file with a venue table is read as written: omitting the bridge leaves it off, and the validation says so in the package\'s words', async () => {
    const toml = `${BASE_TOML}\n[rebalance.venues.changenow]\nenabled = true\napi_key_env = "CHANGENOW_KEY"\n`;
    const r = loadConfig(toml.replaceAll('__OWNER__', seedSigner(new Uint8Array(32).fill(2)).publicKey));
    expect(r.config!.rebalance.venues.wxmr_bridge.enabled).toBe(false);
    expect(r.config!.rebalance.venues.changenow.enabled).toBe(true);
    expect(r.validation.warnings.filter((x) => x.path === 'rebalance').map((x) => x.message).some((m) => /wxmr_bridge/.test(m))).toBe(true);
    // Enabled in the settings but with no Solana connection for it: off, and the status says why.
    const { get } = await boot(BASE_TOML);
    const venue = (await get('/api/rebalance')).venues[0];
    expect(venue).toEqual({ id: 'wxmr_bridge', enabled: false, mode: 'approve', healthy: false, reason: 'enabled, but the daemon has no Solana connection to read the bridge through', cooldown_until: null });
  });
});

describe('the read-only probe', () => {
  it('POST /api/rebalance/venues/wxmr_bridge/probe returns each check with expected and found; it sends and signs nothing', async () => {
    const { w, chain, post, get } = await boot(BASE_TOML, { chain: (w) => bridgeChain(w, { wxmr: 2n * XMR }) });
    const sent = w.sim.fake.sent.length;
    const r = await post('/api/rebalance/venues/wxmr_bridge/probe');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, failed: [], checked_at: Number(w.sim.now), wallet: w.keystore.solana.publicKey, program: BRIDGE_PROGRAM_ID.toBase58() });
    const byId = Object.fromEntries((r.body.checks as { id: string; status: string; expected: string | null; found: string }[]).map((c) => [c.id, c]));
    expect(byId['fee']).toEqual({ id: 'fee', status: 'ok', expected: '10 bps', found: '10 bps' });
    expect(byId['config_mint']).toMatchObject({ status: 'ok', found: WXMR_MINT.toBase58() });
    expect(byId['heartbeat']!.status).toBe('ok');
    expect(byId['wallet_wxmr']).toMatchObject({ status: 'info', found: expect.stringMatching(/2 XMR|2\.0|2 wXMR/) });
    expect((r.body.checks as { status: string }[]).every((c) => ['ok', 'info', 'warn'].includes(c.status))).toBe(true);
    expect(r.body.not_checked.length).toBeGreaterThan(0);
    expect(w.sim.fake.sent.length).toBe(sent);
    expect(chain!.txs.size).toBe(0);
    // The last report is in the rebalance view for the console.
    expect((await get('/api/rebalance')).bridge_probe).toMatchObject({ ok: true, checked_at: Number(w.sim.now) });
  });

  it('a bridge that does not look as expected: the probe names what failed, and a refill through it is refused with that reason before anything is asked of it', async () => {
    const jupiter = new FakeJupiter();
    const { w, d, post } = await boot(BASE_TOML, { chain: (w) => bridgeChain(w, { healthy: false }), http: jupiter });
    const r = await post('/api/rebalance/venues/wxmr_bridge/probe');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.failed).toEqual(expect.arrayContaining(['config']));
    const sent = w.sim.fake.sent.length;
    const run = await post('/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_in: '500000000' });
    expect(run.status).toBe(409);
    expect(run.body).toMatchObject({ error: 'probe_failed', detail: expect.stringMatching(/bridge probe failed: .*config: expected a BridgeConfig account at the "config" PDA, found no account/) });
    expect(w.sim.fake.sent.length).toBe(sent);
    expect(jupiter.swaps()).toBe(0);
    expect(d.alerts.list().find((a) => a.kind === 'bridge_probe_failed')).toMatchObject({ level: 'critical' });
    expect((await d.rebalance.view()).refills).toEqual([]);
  });

  it('is run by itself before the first refill through the bridge, and again when the heartbeat goes stale', async () => {
    const { w, d, chain, post } = await boot(BASE_TOML, { chain: (w) => bridgeChain(w) });
    expect((await d.rebalance.view() as unknown as { bridge_probe: unknown }).bridge_probe).toBeNull();
    const first = await post('/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_in: '500000000' });
    expect(first.status).toBe(200);
    const probed = (await d.rebalance.view() as unknown as { bridge_probe: { ok: boolean; checked_at: number } }).bridge_probe;
    expect(probed).toMatchObject({ ok: true, checked_at: Number(w.sim.now) });
    // The bridge's heartbeat goes stale: the next refill probes again, and the package refuses to route through a bridge that is offline.
    w.sim.warp(3 * 3_600);
    chain!.clock.t = Number(w.sim.now);
    const second = await post('/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_in: '500000000' });
    const again = (await d.rebalance.view() as unknown as { bridge_probe: { ok: boolean; checked_at: number; checks: { id: string; status: string }[] } }).bridge_probe;
    expect(again.checked_at).toBe(Number(w.sim.now));
    expect(again.checks.find((c) => c.id === 'heartbeat')!.status).not.toBe('ok');
    expect(second.status === 409 || second.body.state === 'cancelled').toBe(true);
    expect(w.sim.fake.sent.filter((wire) => Transaction.from(wire).instructions.some((ix) => ix.programId.equals(BRIDGE_PROGRAM_ID)))).toEqual([]);
  });
});

describe('approve mode: a proposal for the console, nothing sent until approved', () => {
  it('the default settings: a refill through the bridge appears as a proposal and no transaction leaves', async () => {
    const jupiter = new FakeJupiter();
    // The pool trades close to the reference: the 50 USD test piece costs under the 1.5% limit.
    jupiter.poolPrice = 400.2;
    const { w, d, post, get } = await boot(BASE_TOML, { chain: (w) => bridgeChain(w), http: jupiter });
    const sent = w.sim.fake.sent.length;
    const run = await post('/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_in: '3000000000' });
    expect(run.status).toBe(200);
    // 3,000 USDC asked: cut by the caps (the first transfer to a new venue is the 50 USD test), and waiting for the maker.
    expect(run.body).toMatchObject({ venue: 'wxmr_bridge', state: 'awaiting_approval', from: 'usdc_sol', to: 'xmr', txids: [] });
    expect(Number(run.body.amount_in)).toBeLessThanOrEqual(1_000_000_000);
    const view = await get('/api/rebalance');
    expect(view.refills).toHaveLength(1);
    expect(view.refills[0]).toMatchObject({ id: run.body.id, state: 'awaiting_approval' });
    await d.rebalance.tick();
    await d.rebalance.tick();
    expect(w.sim.fake.sent.length).toBe(sent);
    expect(jupiter.swaps()).toBe(0);
    // The maker says no: gone, and still nothing was sent.
    const cancel = await post(`/api/rebalance/cancel/${run.body.id}`);
    expect(cancel.body.state).toBe('cancelled');
    expect(w.sim.fake.sent.length).toBe(sent);
  });

  it('a refill cut by the per-refill cap: only the approved part is sent, and its remainder is never sent later on its own', async () => {
    const state = { status: changenow['status_waiting']! };
    const own = { xmr: '', sol: '' };
    const requests: HttpRequest[] = [];
    const http: HttpClient = {
      async request(req) {
        requests.push(req);
        const p = new URL(req.url).pathname;
        // The venue quotes whatever amount it is asked about, at the fixture's rate (the fixture itself is one quote, for 2,000 USDC).
        const asked = Number(new URL(req.url).searchParams.get('fromAmount') ?? 2000);
        const estimate = { ...changenow['estimate_standard']!, fromAmount: asked, toAmount: (4.9612 * asked) / 2000 };
        const body = p.endsWith('/exchange/estimated-amount') ? estimate : p.endsWith('/exchange/range') ? changenow['range'] : p.endsWith('/exchange/by-id') ? state.status : p.endsWith('/exchange') ? { ...changenow['create']!, fromAmount: Number((JSON.parse(req.body ?? '{}') as { fromAmount?: string }).fromAmount ?? 2000), payinAddress: DEPOSIT, payoutAddress: own.xmr, refundAddress: own.sol } : null;
        return body ? { status: 200, body: JSON.stringify(body) } : { status: 404, body: '{}' };
      },
    };
    // The package's default caps (1,000 USD per refill), one instant venue, no test transfer.
    const toml = `${BASE_TOML}\n[rebalance]\ntest_transfer_usd = 0\n\n[rebalance.venues.changenow]\nenabled = true\napi_key_env = "CHANGENOW_KEY"\n`;
    const { w, d, post } = await boot(toml, { http, env: (n) => (n === 'CHANGENOW_KEY' ? 'cn-secret' : undefined) });
    own.xmr = w.xmr.walletAddress;
    own.sol = w.keystore.solana.publicKey;
    const sent = w.sim.fake.sent.length;
    const run = await post('/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_in: '2500000000' });
    expect(run.body).toMatchObject({ venue: 'changenow', state: 'awaiting_approval', amount_in: '1000000000' });
    expect(w.sim.fake.sent.length).toBe(sent);
    const approved = await post(`/api/rebalance/approve/${run.body.id}`);
    expect(approved.status).toBe(200);
    expect(approved.body.state).not.toBe('failed');
    expect(w.sim.fake.sent.length).toBe(sent + 1);
    // The venue finishes; the daemon keeps ticking: no second refill appears and nothing more is sent.
    state.status = changenow['status_finished'] ?? { ...changenow['status_waiting']!, status: 'finished' };
    for (let i = 0; i < 4; i++) {
      w.sim.warp(60);
      await d.rebalance.tick();
    }
    const view = await d.rebalance.view();
    const venueRefills = view.refills.filter((r) => r.venue === 'changenow');
    expect(venueRefills).toHaveLength(1);
    expect(venueRefills[0]).toMatchObject({ id: run.body.id, amount_in: '1000000000' });
    expect(w.sim.fake.sent.length).toBe(sent + 1);
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });
});

describe('redeeming wXMR the maker is left holding', () => {
  it('an operator action under the same approval, caps and allow-list: a proposal first, the request to the bridge only after approval, journaled, outcome returned', async () => {
    const { w, d, post, get } = await boot(BASE_TOML, { chain: (w) => bridgeChain(w, { wxmr: 2n * XMR }) });
    const sent = w.sim.fake.sent.length;
    const asked = await post('/api/rebalance/redeem-held');
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ venue: 'wxmr_bridge', state: 'awaiting_approval', outcome: 'pending', wxmr: (2n * XMR).toString(), requested_wxmr: (2n * XMR).toString(), value_usd: 800, payout_address: w.xmr.walletAddress, txids: [] });
    expect(w.sim.fake.sent.length).toBe(sent);
    // It counts against the in-transit cap while it waits, and the console sees it.
    const view = await get('/api/rebalance');
    expect(view).toMatchObject({ in_transit_usd: 800, redeems: [{ id: asked.body.id, state: 'awaiting_approval' }] });
    // Approved: the probe runs first, then one transaction goes to the bridge program, signed by the operator.
    const approved = await post(`/api/rebalance/redeem-held/${asked.body.id}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ id: asked.body.id, state: 'redeeming', outcome: 'carried_out' });
    expect((await get('/api/rebalance')).bridge_probe.ok).toBe(true);
    expect(w.sim.fake.sent.length).toBe(sent + 1);
    const tx = Transaction.from(w.sim.fake.sent[sent]!);
    expect(tx.instructions.some((ix) => ix.programId.equals(BRIDGE_PROGRAM_ID))).toBe(true);
    expect(tx.feePayer!.toBase58()).toBe(w.keystore.solana.publicKey);
    // Journaled like every other transfer: the request, the adapter's own steps, the send as an intent with its transaction id.
    const steps = d.store.intents({ kind: 'venue_transfer' }).map((i) => String(i.payload['step'] ?? i.payload['label']));
    expect(steps[0]).toBe('wxmr_bridge.redeem_held.requested');
    expect(steps).toContain('wxmr_bridge.redeem_held.sent');
    expect(d.store.intents({ kind: 'venue_transfer' }).filter((i) => i.tx !== null).map((i) => i.status)).toEqual(['confirmed']);
    // Approving twice does nothing more.
    const twice = await post(`/api/rebalance/redeem-held/${asked.body.id}/approve`);
    expect([twice.status, twice.body.error]).toEqual([409, 'not_awaiting_approval']);
    expect(w.sim.fake.sent.length).toBe(sent + 1);
  });

  it('the caps cut and refuse it as they would a refill; a cancelled proposal sends nothing; refusals carry a code', async () => {
    // 4 wXMR at 400 USD is 1,600 USD: over the 1,000 USD per-refill cap.
    const { w, post } = await boot(BASE_TOML, { chain: (w) => bridgeChain(w, { wxmr: 4n * XMR }) });
    const sent = w.sim.fake.sent.length;
    const first = await post('/api/rebalance/redeem-held');
    expect(first.body).toMatchObject({ state: 'awaiting_approval', wxmr: (25n * XMR / 10n).toString(), requested_wxmr: (4n * XMR).toString(), value_usd: 1_000, detail: 'cut to the per-refill cap; the rest stays in the wallet until asked for' });
    // A second 1,000 USD proposal fits the 2,000 USD in-transit cap exactly; a third does not.
    const second = await post('/api/rebalance/redeem-held', { amount: (25n * XMR / 10n).toString() });
    expect(second.body).toMatchObject({ state: 'awaiting_approval', value_usd: 1_000 });
    const third = await post('/api/rebalance/redeem-held', { amount: XMR.toString() });
    expect([third.status, third.body.error]).toEqual([409, 'over_cap']);
    expect(third.body.detail).toMatch(/over the in-transit cap: 2000 USD is already with third parties or waiting, the cap is 2000 USD/);
    // Cancelled before approval: it stops counting, and nothing was ever sent.
    const cancelled = await post(`/api/rebalance/redeem-held/${second.body.id}/cancel`);
    expect(cancelled.body).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    expect((await post('/api/rebalance/redeem-held', { amount: XMR.toString() })).body).toMatchObject({ state: 'awaiting_approval', value_usd: 400 });
    expect(w.sim.fake.sent.length).toBe(sent);
    // More than is held; a malformed amount; an unknown id.
    expect((await post('/api/rebalance/redeem-held', { amount: (9n * XMR).toString() })).body).toMatchObject({ error: 'nothing_held' });
    expect((await post('/api/rebalance/redeem-held', { amount: '1.5' })).status).toBe(400);
    expect((await post('/api/rebalance/redeem-held/redeem-0-99/approve')).status).toBe(404);
  });

  it('refused where it cannot run: no wXMR, the bridge unavailable, alert mode, a failed probe, dry run', async () => {
    const empty = await boot(BASE_TOML, { chain: (w) => bridgeChain(w) });
    expect((await empty.post('/api/rebalance/redeem-held')).body).toMatchObject({ error: 'nothing_held' });
    const none = await boot(BASE_TOML);
    expect((await none.post('/api/rebalance/redeem-held')).body).toMatchObject({ error: 'venue_unavailable' });
    expect((await none.post('/api/rebalance/venues/wxmr_bridge/probe')).body).toMatchObject({ error: 'venue_unavailable' });
    const alert = await boot(`${BASE_TOML}\n[rebalance]\nmode = "alert"\n`, { chain: (w) => bridgeChain(w, { wxmr: XMR }) });
    expect((await alert.post('/api/rebalance/redeem-held')).body).toMatchObject({ error: 'alert_mode' });
    // A bridge that fails the probe: the proposal can be made, but approving it sends nothing and says why.
    const bad = await boot(BASE_TOML, { chain: (w) => bridgeChain(w, { wxmr: XMR, healthy: false }) });
    const sent = bad.w.sim.fake.sent.length;
    const asked = await bad.post('/api/rebalance/redeem-held');
    if (asked.status === 200) {
      const approved = await bad.post(`/api/rebalance/redeem-held/${asked.body.id}/approve`);
      expect(approved.body).toMatchObject({ state: 'failed', outcome: 'refused', detail: expect.stringMatching(/bridge probe failed/) });
    } else expect(asked.body.error).toMatch(/probe_failed|refill_refused/);
    expect(bad.w.sim.fake.sent.length).toBe(sent);
    const dry = await boot(BASE_TOML.replace('mode = "live"', 'mode = "dry_run"'), { chain: (w) => bridgeChain(w, { wxmr: XMR }) });
    const proposal = await dry.post('/api/rebalance/redeem-held');
    expect(proposal.body.state).toBe('awaiting_approval');
    expect((await dry.post(`/api/rebalance/redeem-held/${proposal.body.id}/approve`)).body).toMatchObject({ error: 'dry_run' });
  });
});
