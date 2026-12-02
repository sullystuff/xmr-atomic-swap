/**
 * Three owner decisions: no protocol fee during the beta (Amendment 2: the fee is read from the
 * chain, bounded per offer and pinned per swap), the wXMR bridge as the default refill venue,
 * and the public site's name.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MAX_FEE_BPS, feeOfClaim } from '@xmrswap/protocol';
import type { SwapDetail } from '@xmrswap/protocol/daemon-api';
import { DaemonClient } from '../src/api/client.js';
import type { OfferViewX } from '../src/api/extensions.js';
import { wxmrOnlyPlan } from '../src/lib/config/preset.js';
import { diffConfig, getPath, parseToml } from '../src/lib/config/toml.js';
import { AUTO_MODE_WARNING, validateConfig } from '../src/lib/config/validate.js';
import { bpsPct, feeOfAmount, makerNet, offerFee } from '../src/lib/fee.js';
import { BRIDGE_NO_ENABLED, BRIDGE_NOT_LISTED, REBALANCE_DEFAULTS, effectiveRebalance } from '../src/lib/rebalance.js';
import { MOCK_TOKEN, MockDaemon } from '../src/mock/daemon.js';
import { ADDR, DEFAULT_TOML, REF, frozenSwap } from '../src/mock/fixtures.js';
import { mockFetch } from '../src/mock/transport.js';
import { T0, mount, text } from './harness.js';

const rowOf = (table: HTMLElement, head: string): HTMLElement => within(table).getAllByRole('row').find((r) => text(r).startsWith(head)) as HTMLElement;
const offersTable = async (): Promise<HTMLElement> => screen.findByRole('table', { name: 'Offers' });
const sellUsdcSol = async (client: DaemonClient): Promise<OfferViewX> => (await client.call('offers')).offers.find((o) => o.market === 'usdc_sol' && o.direction === 'sell_xmr') as OfferViewX;
const LIMITED = DEFAULT_TOML.replace('[markets.usdc_sol.sell_xmr]\n', '[markets.usdc_sol.sell_xmr]\nmax_fee_bps = 1\n');

describe('A. the protocol fee is read from the chain', () => {
  it('is none on a fresh deployment, with the ceiling, on the Dashboard and the Offers page', async () => {
    const m = mount('');
    const words = `Protocol fee: none during the beta (the project owner can set up to ${bpsPct(MAX_FEE_BPS)}).`;
    await waitFor(() => expect(text(screen.getByTestId('protocol-fee'))).toBe(words));
    expect((await m.client.call('status')).fees).toEqual([
      { chain: 'solana', fee_bps: 0, max_fee_bps: MAX_FEE_BPS, accepted_max_fee_bps: 0, seen_changed_at: null, previous_fee_bps: null },
      { chain: 'ethereum', fee_bps: 0, max_fee_bps: MAX_FEE_BPS, accepted_max_fee_bps: 0, seen_changed_at: null, previous_fee_bps: null },
    ]);
    window.location.hash = '#/offers';
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    const table = await offersTable();
    expect(text(screen.getByTestId('protocol-fee'))).toBe(words);
    // At no fee nothing on an offer implies a charge.
    expect(within(table).queryAllByTestId('offer-net')).toEqual([]);
    expect(text(table)).not.toMatch(/protocol fee and keep|pays the/);
    expect(text(within(rowOf(table, 'USDC-SOLSell XMR')).getByTestId('fee-limit'))).toBe('protocol fee: follows the current fee');
    // The taker states its own limit on a buy-XMR offer: no limit of the maker's is shown there.
    expect(within(rowOf(table, 'USDC-SOLBuy XMR')).queryByTestId('fee-limit')).toBeNull();
  });

  it('says who pays in each direction once the admin sets one, and what the maker keeps', async () => {
    const m = mount('#/offers', { prepare: (d) => d.setProtocolFee('solana', 3) });
    const table = await offersTable();
    const note = screen.getByTestId('protocol-fee');
    const lines = within(note).getAllByRole('listitem').map(text);
    expect(lines[0]).toContain('Protocol fee on Solana: 0.03% (the project owner can set up to 0.05%).');
    expect(lines[1]).toBe('Protocol fee on Ethereum: none during the beta (the project owner can set up to 0.05%).');
    expect(text(note)).toContain('When a taker buys XMR from you, you pay it: it comes off the amount you receive. When a taker sells XMR to you, the taker pays it out of what it receives. A swap keeps the fee it opened with.');
    // The daemon prices the fee in: the taker pays more, and the maker still nets its deviation over the reference.
    const o = await sellUsdcSol(m.client);
    expect(o).toMatchObject({ fee_bps: 3, max_fee_bps: 3, max_fee_setting: 'current', fee_limit: null, state: 'live' });
    const plain = 418_535_250n; // 412.35 × 1.015, in USDC base units, as published at no fee
    expect(BigInt(o.price_tiers[0]?.price ?? 0)).toBe((plain * 10_000n + 9_996n) / 9_997n);
    expect(makerNet(o, 3)?.overReferencePct).toBeCloseTo(1.5, 3);
    expect(text(within(rowOf(table, 'USDC-SOLSell XMR')).getByTestId('offer-net'))).toBe('the published price includes the 0.03% protocol fee you pay: you keep 418.5352 USDC, +1.50% over the reference, which is your deviation');
    expect(text(within(rowOf(table, 'USDC-SOLBuy XMR')).getByTestId('offer-net'))).toBe('the taker pays the 0.03% protocol fee out of what it receives');
    // Ethereum has no fee: nothing is said on its offers.
    expect(within(rowOf(table, 'USDC-ETHSell XMR')).queryByTestId('offer-net')).toBeNull();
    // The daemon saw the change, and says from what.
    expect(lines[0]).toContain('The daemon saw the fee change from none at 2026-11-18');
    expect(lines[0]).toContain('(its own observation, not a time read from the chain)');
    act(() => m.daemon.setProtocolFee('solana', 5));
    await waitFor(() => expect(text(within(screen.getByTestId('protocol-fee')).getAllByRole('listitem')[0] as HTMLElement)).toContain('Protocol fee on Solana: 0.05% (the project owner can set up to 0.05%). The daemon saw the fee change from 0.03% at '));
    expect(() => m.daemon.setProtocolFee('solana', 6)).toThrow('FeeTooHigh');
  });

  it('shows an offer whose limit is below the fee distinctly, with both numbers, and accepts the new fee on request', async () => {
    const m = mount('#/offers', { toml: LIMITED, prepare: (d) => d.setProtocolFee('solana', 3) });
    const table = await offersTable();
    const row = (): HTMLElement => rowOf(table, 'USDC-SOLSell XMR');
    await waitFor(() => expect(within(row()).getByTestId('offer-state').getAttribute('data-state')).toBe('fee_above_limit'));
    const o = await sellUsdcSol(m.client);
    expect(o).toMatchObject({ enabled: false, live: false, state: 'fee_above_limit', disabled_code: 'fee_above_limit', fee_bps: 3, max_fee_bps: 1, max_fee_setting: 1, fee_limit: { fee_bps: 3, max_fee_bps: 1 }, disabled_reason: 'fee above your limit: the protocol fee is now 3 bps, this offer accepts up to 1 bps' });
    expect(text(within(row()).getByTestId('offer-state'))).toBe('Fee above your limit');
    const box = within(row()).getByTestId('fee-above-limit');
    expect(text(box)).toContain('The protocol fee on Solana is now 0.03%; this offer accepts at most 0.01%. The daemon has withdrawn it: takers’ locks against it are refused until you accept the new fee, and it returns by itself if the fee drops back to your limit. Your limit is never raised for you.');
    expect(text(within(row()).getByTestId('offer-state'))).toBe('Fee above your limit');
    expect(text(box)).toContain('Or leave it: the offer takes no new swaps while the fee stays above your limit.');
    expect(text(within(row()).getByTestId('fee-limit'))).toBe('protocol fee: accepts up to 0.01%');
    // An offer that follows the fee is not touched, and neither is a buy-XMR offer (its taker pays).
    expect(text(within(rowOf(table, 'SOLSell XMR')).getByTestId('offer-state'))).toBe('Live');
    expect(text(within(rowOf(table, 'USDC-SOLBuy XMR')).getByTestId('offer-state'))).toBe('Live');
    expect((await m.client.call('status')).fees[0]).toMatchObject({ fee_bps: 3, accepted_max_fee_bps: 3 });

    await m.user.click(within(box).getByRole('button', { name: 'Accept 0.03%' }));
    expect(text(within(row()).getByRole('alertdialog'))).toContain('Raise this offer’s limit to 0.03% (markets.usdc_sol.sell_xmr.max_fee_bps = 3).');
    await m.user.click(within(within(row()).getByRole('alertdialog')).getByRole('button', { name: 'Accept 0.03%' }));
    await waitFor(() => expect(text(within(row()).getByTestId('offer-state'))).toBe('Live'));
    expect(text(within(row()).getByTestId('fee-accept-outcome'))).toBe('Saved: USDC-SOL now accepts a protocol fee up to 0.03%.');
    expect(getPath(parseToml((await m.client.call('configGet')).toml), 'markets.usdc_sol.sell_xmr.max_fee_bps')).toBe(3);
    expect(within(row()).queryByTestId('fee-above-limit')).toBeNull();
    // It stays the maker's limit: the next rise stops the offer again.
    act(() => m.daemon.setProtocolFee('solana', 4));
    await waitFor(() => expect(text(within(row()).getByTestId('offer-state'))).toBe('Fee above your limit'));
    expect(text(within(row()).getByTestId('fee-above-limit'))).toContain('is now 0.04%; this offer accepts at most 0.03%');
  });

  it('says so when the fee cannot be read, and publishes nothing there', async () => {
    mount('#/offers', { prepare: (d) => d.setProtocolFee('ethereum', null) });
    const table = await offersTable();
    const row = rowOf(table, 'USDC-ETHSell XMR');
    expect(text(within(row).getByTestId('offer-state'))).toBe('Not published: fee unreadable');
    expect(text(row)).toContain('the protocol fee could not be read: nothing is published until it can');
    expect(text(within(screen.getByTestId('protocol-fee')).getAllByRole('listitem')[1] as HTMLElement)).toBe('Protocol fee on Ethereum: Not readable the fee in force could not be read from the chain (the read failed: account not found); nothing is published there until it can (the project owner can set up to 0.05%).');
    expect(text(within(rowOf(table, 'USDC-SOLSell XMR')).getByTestId('offer-state'))).toBe('Live');
  });

  it('reads an offer’s limit from the frozen status fields alone when the daemon sends nothing per offer', () => {
    const base = { market: 'usdc_sol', direction: 'sell_xmr', terms: { enabled: true }, price_tiers: [{ above_xmr: '0', price: '418660000' }], reference_price: '412350000' } as unknown as OfferViewX;
    const fees = [{ chain: 'solana' as const, fee_bps: 3, max_fee_bps: 5, accepted_max_fee_bps: 1 }];
    expect(offerFee(base, fees)).toEqual({ makerPays: true, feeBps: 3, ceilingBps: 5, limitBps: 1, above: true });
    expect(offerFee(base, [{ ...fees[0]!, accepted_max_fee_bps: 3 }]).above).toBe(false);
    expect(offerFee({ ...base, direction: 'buy_xmr' }, fees)).toMatchObject({ makerPays: false, limitBps: undefined, above: false });
    expect(offerFee(base, undefined)).toEqual({ makerPays: true, feeBps: null, ceilingBps: null, limitBps: undefined, above: false });
    // The protocol's own rounding, and exactly nothing at no fee.
    expect([feeOfAmount('1000000', 5), feeOfAmount('19999', 5), feeOfAmount('1000000', 0)]).toEqual([500n, 9n, 0n]);
    expect(makerNet(base, 0)?.net).toBe(418_660_000n);
  });

  it('has the limit as an offer setting: follow the current fee by default, or 0 to the ceiling', async () => {
    const m = mount('#/config', { prepare: (d) => d.setProtocolFee('solana', 2) });
    const markets = await screen.findByRole('region', { name: 'Markets and offers' });
    await m.user.click(within(rowOf(within(markets).getByRole('table'), 'USDC-SOL')).getAllByRole('button', { name: /Edit/ })[0] as HTMLElement);
    const editor = await screen.findByRole('region', { name: /USDC-SOL.*settings/ });
    const input = within(editor).getByLabelText('Highest protocol fee accepted') as HTMLInputElement;
    expect(input.placeholder).toBe('default follow the current fee');
    const field = input.closest('.field') as HTMLElement;
    expect(text(field)).toContain('if the protocol raises its fee above it, takers’ locks against this offer are refused until you accept the new fee. A limit you set is never raised for you.');
    expect(text(within(field).getByTestId('fee-limit-note'))).toBe('follows the fee in force (0.02% right now); the project owner can set up to 0.05%');
    await m.user.type(input, '1');
    expect(text(within(field).getByTestId('fee-limit-note'))).toBe('limit 0.01%; the fee in force is 0.02%, above it: locks against this offer are refused');
    await waitFor(() => expect(text(field)).toContain('Warning: usdc_sol sell_xmr: the protocol fee in force is 0.02%, above this limit of 0.01%: takers’ locks against this offer are refused until the limit is raised or removed.'));
    await m.user.clear(input);
    await m.user.type(input, '6');
    await waitFor(() => expect(text(field)).toContain('Error: '));
    expect(text(field)).toContain('Error: Highest protocol fee accepted must be at most 5.');
    expect(text(within(field).getByTestId('fee-limit-note'))).toBe('not a limit the protocol allows: 0 to 5 basis points, or empty to follow the fee in force');
  });

  it('accepts "current" and a whole number up to the ceiling in the file, and nothing else', () => {
    const errors = (line: string): string[] => validateConfig(parseToml(`[markets.sol.sell_xmr]\nenabled = true\n${line}\n`), { blobEndpoint: true, solUsd: 100 }).errors.filter((e) => e.path.endsWith('max_fee_bps')).map((e) => e.path);
    expect(errors('max_fee_bps = "current"')).toEqual([]);
    expect(errors('max_fee_bps = 0')).toEqual([]);
    expect(errors(`max_fee_bps = ${MAX_FEE_BPS}`)).toEqual([]);
    expect(errors(`max_fee_bps = ${MAX_FEE_BPS + 1}`)).toEqual(['markets.sol.sell_xmr.max_fee_bps']);
    expect(errors('max_fee_bps = 1.5')).toEqual(['markets.sol.sell_xmr.max_fee_bps']);
    expect(errors('max_fee_bps = "always"')).toEqual(['markets.sol.sell_xmr.max_fee_bps']);
  });

  it('shows each swap’s own pinned fee and computes from it, whatever the fee is now', async () => {
    // Opened at 4 bps; the chain charges nothing now.
    const pinned: SwapDetail = { ...frozenSwap(T0), ref: `${REF.done1.slice(0, -4)}pinA`, fee_bps: 4 };
    const m = mount(`#/swaps/${pinned.ref}`, { prepare: (d) => d.putSwap(pinned) });
    const fee = feeOfClaim(BigInt(pinned.amount), 4);
    const usdc = (v: bigint): string => `${(Number(v) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} USDC`;
    await waitFor(() => expect(text(screen.getByTestId('swap-fee'))).toBe(`0.04%, fixed when the swap opened: ${usdc(fee)}. You pay it: a claim brings you ${usdc(BigInt(pinned.amount) - fee)}.`));
    expect(await m.client.call('swap', { params: { ref: pinned.ref } })).toMatchObject({ fee_bps: 4, fee: { payer: 'maker', amount: fee.toString(), claim_pays: (BigInt(pinned.amount) - fee).toString() } });
    expect((await m.client.call('status')).fees.map((f) => f.fee_bps)).toEqual([0, 0]);
  });

  it('shows no charge on a swap that opened with no fee, even after the admin sets one', async () => {
    const m = mount(`#/swaps/${REF.done1}`, { prepare: (d) => d.setProtocolFee('solana', 5) });
    await waitFor(() => expect(text(screen.getByTestId('swap-fee'))).toBe('None: this swap opened with no protocol fee.'));
    expect(await m.client.call('swap', { params: { ref: REF.done1 } })).toMatchObject({ fee_bps: 0, fee: { payer: 'maker', amount: '0' } });
  });

  it('a taker-paid swap says the taker pays, deposit included', async () => {
    const d = new MockDaemon({ now: () => T0 });
    const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(d) });
    const b: SwapDetail = { ...frozenSwap(T0), ref: `${REF.done1.slice(0, -4)}pinB`, direction: 'B', fee_bps: 5 };
    d.putSwap(b);
    const fee = feeOfClaim(BigInt(b.amount), 5);
    expect((await client.call('swap', { params: { ref: b.ref } })).fee).toEqual({ payer: 'taker', amount: fee.toString(), claim_pays: (BigInt(b.amount) - fee + BigInt(b.deposit)).toString() });
  });

  it('carries no fee figure of its own anywhere in the source', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const f of readdirSync(dir)) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|html)$/.test(f)) files.push(p);
      }
    };
    walk(path.resolve(__dirname, '../src'));
    const hits = files.flatMap((f) => (/0\.05\s?%|\b5 bps\b|\b0\.0005\b|five basis points/i.test(readFileSync(f, 'utf8')) ? [path.basename(f)] : []));
    expect(hits).toEqual([]);
  });
});

describe('B. the wXMR bridge is the default refill venue', () => {
  const settings = (): string[] => within(screen.getByRole('table', { name: 'Rebalancing settings in effect' })).getAllByRole('row').slice(1).map(text);

  it('uses the rebalancer’s own defaults and warnings', () => {
    const src = readFileSync(path.resolve(__dirname, '../../../packages/rebalancer/src/settings.ts'), 'utf8');
    const block = /export const REBALANCE_DEFAULTS = \{([\s\S]*?)\} as const;/.exec(src)?.[1] ?? '';
    const theirs = Object.fromEntries([...block.matchAll(/^\s*([a-z_]+):\s*([^,\n]+),/gm)].map((m) => [m[1], JSON.parse((m[2] as string).replace(/_/g, '').replace(/'/g, '"'))]));
    expect(theirs).toEqual({ ...REBALANCE_DEFAULTS });
    for (const words of [BRIDGE_NOT_LISTED, BRIDGE_NO_ENABLED, AUTO_MODE_WARNING]) expect(src).toContain(words);
  });

  it('reads a file with no venue table as the bridge alone, and one with venues exactly as written', () => {
    const none = effectiveRebalance(parseToml('[daemon]\nmode = "live"\n'));
    expect(none).toMatchObject({ noVenueTables: true, bridgeNotListed: false, bridgeOn: true, enabled: ['wxmr_bridge'], mode: 'approve' });
    expect(none.settings.map((s) => [s.key, s.value, s.fromDefault])).toEqual([
      ['rebalance.venues', ['wxmr_bridge'], true],
      ['rebalance.routing.priority', ['wxmr_bridge'], true],
      ['rebalance.mode', 'approve', true],
      ['rebalance.max_cost_pct', 1.5, true],
      ['rebalance.routing.max_per_tx_usd', 1_000, true],
      ['rebalance.routing.max_per_day_usd', 10_000, true],
      ['rebalance.max_in_transit_usd', 2_000, true],
      ['rebalance.test_transfer_usd', 50, true],
      ['rebalance.venues.wxmr_bridge.max_wxmr_held', 5, true],
      ['rebalance.venues.wxmr_bridge.redeem_immediately', true, true],
      ['rebalance.venues.wxmr_bridge.require_heartbeat', true, true],
    ]);
    const other = effectiveRebalance(parseToml('[rebalance]\nmode = "auto"\nmax_cost_pct = 3\n[rebalance.venues.changenow]\nenabled = true\n'));
    expect(other).toMatchObject({ noVenueTables: false, bridgeNotListed: true, bridgeOn: false, enabled: ['changenow'], mode: 'auto' });
    expect(other.settings.find((s) => s.key === 'rebalance.max_cost_pct')).toMatchObject({ value: 3, fromDefault: false });
    expect(other.settings.some((s) => s.key.startsWith('rebalance.venues.wxmr_bridge'))).toBe(false);
    expect(effectiveRebalance(parseToml('[rebalance.venues.wxmr_bridge]\nmax_wxmr_held = 2\n'))).toMatchObject({ bridgeNoEnabled: true, bridgeOn: false });
  });

  it('shows the defaults in effect, not "none", when the file has no rebalancing settings', async () => {
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "live"\n', empty: true });
    await screen.findByTestId('in-transit');
    expect(settings()).toEqual([
      'Venues switched onrebalance.venueswXMR bridgeDefault',
      'Order in which venues are triedrebalance.routing.prioritywXMR bridgeDefault',
      'Moderebalance.modeApprove each refillDefault',
      'Largest total cost of a refillrebalance.max_cost_pct1.5%Default',
      'Largest single refillrebalance.routing.max_per_tx_usd1,000 USDDefault',
      'Most in 24 hoursrebalance.routing.max_per_day_usd10,000 USDDefault',
      'Most with third parties at oncerebalance.max_in_transit_usd2,000 USDDefault',
      'First transfer to a new venue or addressrebalance.test_transfer_usd50 USDDefault',
      'Most wXMR held at oncerebalance.venues.wxmr_bridge.max_wxmr_held5 wXMRDefault',
      'Redeem each piece as soon as it is boughtrebalance.venues.wxmr_bridge.redeem_immediatelyyesDefault',
      'No refill while the bridge’s heartbeat is stalerebalance.venues.wxmr_bridge.require_heartbeatyesDefault',
    ]);
    expect(text(screen.getByRole('region', { name: 'Settings in effect' }))).toContain('Your file lists no venue, so the default applies: the wXMR bridge alone.');
    // "Approve" is explained, as the default it is.
    expect(text(screen.getByTestId('mode-explained'))).toBe('each refill waits for you here: it is proposed, and moves only when you approve it (the default); venues may override it');
    expect(text(screen.getByTestId('in-transit').closest('.stat'))).toContain('of a $2,000 cap');
    expect(text(rowOf(screen.getByRole('table', { name: 'Venues' }), 'wXMR bridge'))).toBe('wXMR bridgeEnabledApprove each refillHealthy');
    expect(text(screen.getByRole('region', { name: 'Venues' }))).toContain('Your file lists no venue, so the default applies: the wXMR bridge alone.');
    expect(await m.client.call('rebalance')).toMatchObject({ mode: 'approve', max_in_transit_usd: 2_000, priority: ['wxmr_bridge'], bridge_probe: null, redeems: [], limits: { max_cost_pct: 1.5, max_per_tx_usd: 1_000, max_per_day_usd: 10_000, test_transfer_usd: 50, max_wxmr_held: 5, redeem_immediately: true, require_heartbeat: true } });
    expect(text(screen.getByText('No refills are waiting').closest('.empty') ?? document.body)).toContain('waits for you: nothing is sent until you approve it');
  });

  it('marks what the file names and what it leaves to the default', async () => {
    mount('#/rebalancing');
    await screen.findByTestId('in-transit');
    const rows = settings();
    expect(rows).toContain('Largest single refillrebalance.routing.max_per_tx_usd20,000 USDYour file');
    expect(rows).toContain('Most with third parties at oncerebalance.max_in_transit_usd50,000 USDYour file');
    expect(rows[0]).toBe('Venues switched onrebalance.venueswXMR bridge, then Exchange, then ChangeNOW, then FixedFloatYour file');
  });

  it('makes the approval queue prominent', async () => {
    const m = mount('#/rebalancing');
    const queue = await screen.findByTestId('approval-queue');
    expect(text(queue)).toBe('One refill is waiting for your approval. Nothing moves until you approve it below. Declining leaves your balances as they are.');
    expect(within(queue).getByRole('alert')).toBeTruthy();
    // It comes before everything else on the page.
    const main = screen.getByRole('main');
    expect(main.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_CONTAINED_BY).toBeTruthy();
    expect(queue.compareDocumentPosition(screen.getByTestId('in-transit')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const waiting = screen.getByRole('table', { name: 'Refills awaiting approval' });
    await m.user.click(within(waiting).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(screen.queryByTestId('approval-queue')).toBeNull());
  });

  it('warns that a file which lists venues but not the bridge does not get it', async () => {
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "live"\n[rebalance.venues.changenow]\nenabled = true\napi_key_env = "K"\n', empty: true });
    expect(text(await screen.findByTestId('bridge-not-listed'))).toBe(`${BRIDGE_NOT_LISTED}. A file with any venue table is read exactly as written, so the default venue is not added for you. To use the bridge, switch it on under Configuration, Rebalancing.`);
    expect(text(rowOf(screen.getByRole('table', { name: 'Venues' }), 'wXMR bridge'))).toBe('wXMR bridgeOffn/an/a');
    expect(screen.queryByRole('region', { name: 'wXMR bridge' })).toBeNull();
    // The bridge is not a venue here, so the daemon will not probe it.
    const refused = await m.client.probeBridge().then(
      () => null,
      (e: unknown) => e as { status: number; code: string },
    );
    expect([refused?.status, refused?.code]).toEqual([409, 'venue_unavailable']);
  });

  it('warns that nothing can be paid out while the allow-list is empty', async () => {
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "live"\n', empty: true, prepare: (d) => (d.noOwnAddresses = true) });
    const warn = await screen.findByTestId('allowlist-empty');
    expect(text(warn.closest('[role="alert"]'))).toBe('The address allow-list is empty: nothing can be paid out. A refill pays out only to an address on the allow-list, and the daemon has none of your own to supply. Every refill is refused until you list your XMR, SOL and ETH addresses under Configuration, Rebalancing.');
    expect(within(warn).getByRole('link').getAttribute('href')).toBe('#/config/rebalance');
    expect(text(screen.getByTestId('allowlist-effective'))).toBe('XMRNone: nothing can be paid outSOLNone: nothing can be paid outETHNone: nothing can be paid out');
    expect((await m.client.call('rebalance')).allowlist).toEqual({ xmr: [], sol: [], eth: [] });
  });

  it('does not warn when the daemon supplies the maker’s own addresses, and names the kinds that are missing', async () => {
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "live"\n', empty: true });
    await screen.findByTestId('in-transit');
    expect(screen.queryByTestId('allowlist-empty')).toBeNull();
    expect((await m.client.call('rebalance')).allowlist).toEqual({ xmr: [ADDR.inventory], sol: [ADDR.solOperator, ADDR.solPayout], eth: [ADDR.ethOperator, ADDR.ethPayout] });
    act(() => {
      m.daemon.noOwnAddresses = true;
      m.daemon.parkPayout(REF.done1, 'x');
    });
    await m.client.call('configImport', { body: { toml: '[daemon]\nmode = "live"\n[rebalance.allowlist]\nxmr = ["4MyOwnAddress"]\n' } });
    window.location.hash = '#/status';
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    window.location.hash = '#/rebalancing';
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    const warn = await screen.findByTestId('allowlist-empty');
    expect(text(warn)).toBe('Nothing can be paid out in SOL or ETH until you list an address of your own under Configuration, Rebalancing.');
  });

  it('checks the bridge on request: every line with what was expected and what was found, and what it cannot tell', async () => {
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "dry_run"\n', empty: true });
    const card = await screen.findByRole('region', { name: 'wXMR bridge' });
    // Said plainly, before any check.
    expect(text(within(card).getByTestId('bridge-never-run'))).toContain('No refill has ever been run against the live bridge from this software.');
    expect(text(card)).toContain('Read-only: it reads the bridge’s accounts on Solana and compares them with what this software expects. No transaction is built and nothing is signed. The daemon runs the same check by itself before the first refill or redemption through the bridge, and again whenever the bridge’s heartbeat check fails.');
    expect(text(within(card).getByTestId('probe-none'))).toBe('The bridge has not been checked yet.');
    await m.user.click(within(card).getByRole('button', { name: 'Check the bridge' }));
    const result = await within(card).findByTestId('probe-result');
    expect(result.getAttribute('data-ok')).toBe('true');
    expect(text(result)).toContain('No check failed, but some differ from what was expected: read them.');
    expect(text(result)).toContain('it does not prove that a redemption will be paid.');
    const rows = within(within(result).getByRole('table', { name: 'Bridge checks' })).getAllByRole('row').slice(1);
    expect(rows.map((r) => [r.getAttribute('data-status'), text(r)])).toEqual([
      ['ok', 'idlAs expectedthe vendored IDL is for the bridge programthe vendored IDL is for the bridge program'],
      ['ok', 'programAs expectedowned by the upgradeable BPF loaderowned by BPFLoaderUpgradeab1e11111111111111111111111'],
      ['warn', `upgrade_authorityDiffersshown to the maker before first use${ADDR.upgradeAuthoritySol} can replace the program's code at any time`],
      ['ok', 'feeAs expected50 bps50 bps'],
      ['info', 'fee_overrideTo readnothing to comparenone for this wallet: the config fee applies'],
      ['ok', 'heartbeatAs expectedyounger than 600 s41 s old'],
    ]);
    expect(within(result).getAllByRole('listitem').map(text)).toEqual(['whether a redemption is paid: only a real, small refill shows that']);
    // The daemon keeps the report: it is the page's on the next load, with no click.
    expect((await m.client.call('rebalance')).bridge_probe).toMatchObject({ ok: true, checked_at: T0, wallet: ADDR.solOperator, failed: [] });
    // The bridge's accounts cannot be read: said as such, with the daemon's reason; the last report stays, dated.
    act(() => {
      m.daemon.bridgeProbe = 'the Solana endpoint does not answer';
    });
    await m.user.click(within(card).getByRole('button', { name: 'Check the bridge' }));
    expect(text(await within(card).findByTestId('probe-error'))).toBe('The bridge could not be checked. the Solana endpoint does not answer');
    expect(text(within(card).getByTestId('probe-result'))).toContain('Checked 2026-11-18');
  });

  it('shows a failed check first, with expected against found, and that the bridge is blocked until it passes', async () => {
    const FAIL = { checks: [{ id: 'idl', status: 'ok' as const, expected: 'x', found: 'x' }, { id: 'config_mint', status: 'fail' as const, expected: 'the wXMR mint', found: 'another mint' }] };
    // One bridge refill waits for approval in the mock's own file.
    const m = mount('#/rebalancing', { prepare: (d) => (d.bridgeProbe = FAIL) });
    const waiting = await screen.findByRole('table', { name: 'Refills awaiting approval' });
    const row = within(waiting).getAllByRole('row')[1] as HTMLElement;
    expect(text(row)).toContain('wXMR bridge');
    await m.user.click(within(row).getByRole('button', { name: 'Approve refill' }));
    await m.user.click(within(within(row).getByRole('alertdialog')).getByRole('button', { name: 'Approve refill' }));
    // The daemon probed by itself, refused with the code, and left its report: nothing was sent.
    const card = screen.getByRole('region', { name: 'wXMR bridge' });
    await waitFor(() => expect(within(card).getByTestId('probe-result').getAttribute('data-ok')).toBe('false'));
    expect(text(within(card).getByTestId('probe-result'))).toContain('The bridge check failed: refills and redemptions through the bridge are blocked until it passes.');
    const rows = within(within(card).getByRole('table', { name: 'Bridge checks' })).getAllByRole('row').slice(1);
    expect(rows.map((r) => [r.getAttribute('data-status'), text(r)])).toEqual([
      ['fail', 'config_mintFailedthe wXMR mintanother mint'],
      ['ok', 'idlAs expectedxx'],
    ]);
    expect(screen.getAllByRole('status').map(text).join(' ')).toContain('The bridge check failed, so nothing is sent through the bridge. bridge probe failed: config_mint: expected the wXMR mint, found another mint');
    const refused = await m.client.call('rebalanceApprove', { params: { id: (await m.client.call('rebalance')).refills.find((x) => x.state === 'awaiting_approval')?.id ?? '' } }).then(
      () => null,
      (e: unknown) => e as { status: number; code: string },
    );
    expect([refused?.status, refused?.code]).toEqual([409, 'probe_failed']);
    expect((await m.client.call('rebalance')).bridge_probe).toMatchObject({ ok: false, failed: ['config_mint'] });
    expect((await m.client.call('status')).alerts[0]).toMatchObject({ level: 'critical', kind: 'bridge_probe_failed' });
    // The bridge is put right: the next check passes and the refill goes through.
    act(() => {
      m.daemon.bridgeProbe = null;
    });
    await m.user.click(within(card).getByRole('button', { name: 'Check the bridge' }));
    await waitFor(() => expect(within(card).getByTestId('probe-result').getAttribute('data-ok')).toBe('true'));
  });

  it('proposes redeeming wXMR the wallet is left holding, and sends it only when approved', async () => {
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "live"\n', empty: true, prepare: (d) => (d.wxmrHeld = '2000000000000') });
    const card = await screen.findByRole('region', { name: 'wXMR bridge' });
    expect(text(card)).toContain('Redeeming it is a proposal like a refill: under the same caps and allow-list, and in approve mode nothing is sent until you approve it.');
    expect(within(card).queryByRole('table', { name: 'Redemptions of held wXMR' })).toBeNull();
    await m.user.click(within(card).getByRole('button', { name: 'Redeem held wXMR' }));
    await m.user.click(within(within(card).getByRole('alertdialog')).getByRole('button', { name: 'Redeem held wXMR' }));
    expect(text(await within(card).findByTestId('redeem-result'))).toBe('Proposed, not sent. Redeeming 2 wXMR waits for your approval below. Nothing is sent until you approve it.');
    // It joins the approval queue at the top of the page.
    await waitFor(() => expect(text(screen.getByTestId('approval-queue'))).toContain('One redemption of held wXMR is waiting for your approval.'));
    const table = await within(card).findByRole('table', { name: 'Redemptions of held wXMR' });
    const row = (): HTMLElement => within(table).getAllByRole('row')[1] as HTMLElement;
    expect(row().getAttribute('data-state')).toBe('awaiting_approval');
    expect(text(row())).toContain('2about $825');
    expect(text(row())).toContain('Waiting for your approval');
    const proposed = (await m.client.call('rebalance')).redeems?.[0];
    expect(proposed).toMatchObject({ venue: 'wxmr_bridge', state: 'awaiting_approval', wxmr: '2000000000000', requested_wxmr: '2000000000000', payout_address: ADDR.inventory, txids: [], finished_at: null, received: null });
    // It counts as in transit while it waits.
    expect((await m.client.call('rebalance')).in_transit_usd).toBeCloseTo(824.7, 1);

    await m.user.click(within(row()).getByRole('button', { name: 'Approve redemption' }));
    expect(text(within(row()).getByRole('alertdialog'))).toContain(`Send 2 wXMR to the bridge for redemption, paid out as XMR to ${ADDR.inventory}. The daemon checks the bridge first and sends nothing if a check fails.`);
    await m.user.click(within(within(row()).getByRole('alertdialog')).getByRole('button', { name: 'Approve redemption' }));
    await waitFor(() => expect(row().getAttribute('data-state')).toBe('redeeming'));
    expect(text(within(card).getByTestId('redeem-result'))).toBe(`Sent to the bridge. 2 wXMR is with the bridge for redemption, paid out as XMR to ${ADDR.inventory}.`);
    expect(text(row())).toContain('With the bridge');
    expect(within(row()).queryByRole('button', { name: 'Approve redemption' })).toBeNull();
    // The daemon probed the bridge by itself before sending.
    expect(within(card).getByTestId('probe-result').getAttribute('data-ok')).toBe('true');
    // Nothing is held any more: asking again is answered in place.
    await m.user.click(within(card).getByRole('button', { name: 'Redeem held wXMR' }));
    await m.user.click(within(within(card).getByRole('alertdialog')).getByRole('button', { name: 'Redeem held wXMR' }));
    await waitFor(() => expect(text(within(card).getByTestId('redeem-result'))).toBe('No wXMR is held. The wallet holds no wXMR to redeem. the wallet holds no wXMR'));
  });

  it('declines a proposed redemption, cuts one to the per-refill cap, and says each refusal by its code', async () => {
    // 5 wXMR is about 2,062 USD: over the 1,000 USD per-refill default, so it is cut and says so.
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "live"\n', empty: true, prepare: (d) => (d.wxmrHeld = '5000000000000') });
    const card = await screen.findByRole('region', { name: 'wXMR bridge' });
    await m.user.click(within(card).getByRole('button', { name: 'Redeem held wXMR' }));
    await m.user.click(within(within(card).getByRole('alertdialog')).getByRole('button', { name: 'Redeem held wXMR' }));
    await waitFor(() => expect(text(within(card).getByTestId('redeem-result'))).toBe('Proposed, not sent. Redeeming 2.425124 wXMR waits for your approval below. Nothing is sent until you approve it. Your per-refill cap cut it from 5 wXMR; the rest is not sent later by itself.'));
    const table = await within(card).findByRole('table', { name: 'Redemptions of held wXMR' });
    await m.user.click(within(table).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect((within(table).getAllByRole('row')[1] as HTMLElement).getAttribute('data-state')).toBe('cancelled'));
    expect(text(within(card).getByTestId('redeem-result'))).toBe('Cancelled. The redemption of 2.425124 wXMR was not sent; the wXMR stays in the wallet.');
    const id = (await m.client.call('rebalance')).redeems?.[0]?.id ?? '';
    const code = async (p: Promise<unknown>): Promise<(number | string | undefined)[]> =>
      p.then(
        () => [],
        (e: unknown) => [(e as { status: number }).status, (e as { code: string }).code],
      );
    expect(await code(m.client.approveRedeem(id))).toEqual([409, 'not_awaiting_approval']);
    expect(await code(m.client.cancelRedeem('nope'))).toEqual([404, 'unknown_refill']);
    expect(await code(m.client.redeemHeld('9000000000000'))).toEqual([409, 'nothing_held']);
    expect(await code(m.client.redeemHeld('1.5'))).toEqual([400, 'bad_request']);
    // The outcome field of the three routes.
    const second = await m.client.redeemHeld('1000000000000');
    expect(second.outcome).toBe('pending');
    expect((await m.client.cancelRedeem(second.id)).outcome).toBe('cancelled');
  });

  it('refuses a redemption with the daemon’s codes: no address of the maker’s own, alert mode, a failed check, dry run', async () => {
    const code = async (d: MockDaemon): Promise<string> => {
      const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(d) });
      return client.redeemHeld().then(
        (v) => v.state,
        (e: unknown) => (e as { code: string }).code,
      );
    };
    const make = (toml: string, set: (d: MockDaemon) => void = () => undefined): MockDaemon => {
      const d = new MockDaemon({ now: () => T0, toml, empty: true });
      d.wxmrHeld = '1000000000000';
      set(d);
      return d;
    };
    expect(await code(make('[daemon]\nmode = "live"\n', (d) => (d.noOwnAddresses = true)))).toBe('no_own_address');
    expect(await code(make('[daemon]\nmode = "live"\n[rebalance]\nmode = "alert"\n'))).toBe('alert_mode');
    expect(await code(make('[daemon]\nmode = "live"\n[rebalance.venues.changenow]\nenabled = true\napi_key_env = "K"\n'))).toBe('venue_unavailable');
    expect(await code(make('[daemon]\nmode = "dry_run"\n'))).toBe('dry_run');
    expect(await code(make('[daemon]\nmode = "live"\n[rebalance]\nmode = "auto"\n'))).toBe('redeeming');
    expect(await code(make('[daemon]\nmode = "live"\n[rebalance]\nmode = "auto"\n', (d) => (d.bridgeProbe = { checks: [{ id: 'fee', status: 'fail', expected: '50 bps', found: '10000 bps' }] })))).toBe('probe_failed');
    expect(await code(make('[daemon]\nmode = "live"\n[rebalance]\nmax_in_transit_usd = 100\n'))).toBe('over_cap');
  });

  it('says a refused redemption in plain words on the page', async () => {
    const m = mount('#/rebalancing', { toml: '[daemon]\nmode = "dry_run"\n', empty: true, prepare: (d) => (d.wxmrHeld = '1000000000000') });
    const card = await screen.findByRole('region', { name: 'wXMR bridge' });
    await m.user.click(within(card).getByRole('button', { name: 'Redeem held wXMR' }));
    await m.user.click(within(within(card).getByRole('alertdialog')).getByRole('button', { name: 'Redeem held wXMR' }));
    expect(text(await within(card).findByTestId('redeem-result'))).toBe('Not redeemed. Dry run: nothing is sent. Dry run: the redemption was not proposed. Switch the daemon to live mode to send transactions.');
    expect((await m.client.call('rebalance')).redeems).toEqual([]);
  });

  it('the wXMR-only preset writes nothing about venues when the file lists none', () => {
    const READY_POOL = '[pricing.sources.wxmr_pool]\ntoken = "T"\npool = "P"\nbase_vault = "B"\nquote_vault = "Q"\n[liquidity]\noutput_ladder = [{ size_xmr = 5, count = 4 }]\n[markets.usdc_sol.sell_xmr]\nenabled = true\n';
    const cfg = parseToml(READY_POOL);
    const plan = wxmrOnlyPlan(cfg);
    expect(plan).toMatchObject({ venueDefault: true, priorityChanged: false, bridgeSwitchedOn: false, venuesSwitchedOff: [] });
    // Only the price source: the venue default already matches.
    expect(diffConfig(cfg, plan.next)).toEqual([{ path: 'markets.usdc_sol.sell_xmr.source', old: null, new: '"wxmr_pool"' }]);
    // A file that lists other venues is changed, and the diff says how.
    const listed = parseToml(`${READY_POOL}[rebalance.venues.changenow]\nenabled = true\napi_key_env = "K"\n`);
    const plan2 = wxmrOnlyPlan(listed);
    expect(plan2).toMatchObject({ venueDefault: false, priorityChanged: true, bridgeSwitchedOn: true, venuesSwitchedOff: ['changenow'] });
    expect(diffConfig(listed, plan2.next).filter((c) => c.path.startsWith('rebalance'))).toEqual([
      { path: 'rebalance.routing.priority', old: null, new: '["wxmr_bridge"]' },
      { path: 'rebalance.venues.changenow.enabled', old: 'true', new: 'false' },
      { path: 'rebalance.venues.wxmr_bridge.enabled', old: null, new: 'true' },
    ]);
  });
});

describe('C. the public site', () => {
  it('is named nowhere but as immortalswap.io: the console names no other site', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const f of readdirSync(dir)) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|html|css)$/.test(f)) files.push(p);
      }
    };
    walk(path.resolve(__dirname, '../src'));
    files.push(path.resolve(__dirname, '../index.html'));
    const hosts = new Set<string>();
    for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(/\b((?:[a-z0-9-]+\.)+(?:io|com|org|net|app|xyz|dev))\b/g)) hosts.add(m[1] as string);
    // Placeholders in examples and the SVG namespace; no site of the project's is named, so none can be wrong.
    const allowed = ['immortalswap.io', 'example.org', 'example.com', 'www.w3.org', 'w3.org'];
    // `net.net` is arithmetic in the source (`net.net`), not a host.
    expect([...hosts].filter((h) => !allowed.includes(h) && !/\.example\.(org|com)$/.test(h) && h !== 'net.net').sort()).toEqual([]);
  });
});

describe('the product is ImmortalSwap', () => {
  it('names itself in the header, the document title and on the connect screen', async () => {
    mount('');
    expect(text(await screen.findByRole('banner'))).toContain('ImmortalSwap maker console');
    const html = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
    expect(/<title>([^<]*)<\/title>/.exec(html)?.[1]).toBe('ImmortalSwap maker console');
    const app = readFileSync(path.resolve(__dirname, '../src/App.tsx'), 'utf8');
    expect(app.match(/ImmortalSwap maker console/g)).toHaveLength(2);
    // Exactly that spelling wherever the name appears, and the export is named after it.
    const all = ['../src/App.tsx', '../index.html', '../src/pages/config/ConfigPage.tsx'].map((f) => readFileSync(path.resolve(__dirname, f), 'utf8')).join('\n');
    expect(all.match(/immortal ?swap/gi)?.filter((x) => x !== 'ImmortalSwap' && x !== 'immortalswap')).toEqual([]);
    expect(all).toContain('a.download = `immortalswap-maker-config-${stamp}.toml`');
  });

  it('presents automatic refills as a choice, with what it means, and says who sets the fee and the caps', async () => {
    mount('#/rebalancing');
    expect(text(await screen.findByTestId('mode-choices'))).toBe('Three modes, set as mode under Configuration, Rebalancing: approve (the default) proposes each refill and waits for you here; automatic (mode = "auto") sends refills without asking, within your caps and the allow-list; alert only moves nothing.');
    window.location.hash = '#/offers';
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    await waitFor(() => expect(text(screen.getByTestId('protocol-fee'))).toBe('Protocol fee: none during the beta (the project owner can set up to 0.05%).'));
    expect(text(screen.getByRole('region', { name: 'Protocol fee' }))).toContain('Set on-chain by the project owner');
  });

  it('says automatic mode in force without discouraging it', async () => {
    mount('#/rebalancing', { toml: '[daemon]\nmode = "live"\n[rebalance]\nmode = "auto"\n', empty: true });
    expect(text(await screen.findByTestId('mode-explained'))).toBe('refills are sent without asking you, within the caps and the allow-list; venues may override it');
  });
});
