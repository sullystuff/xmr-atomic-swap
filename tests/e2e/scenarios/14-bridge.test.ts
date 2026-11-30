// The wXMR bridge as the default refill venue (packages/rebalancer 5505d63, packages/daemon
// 6041b52), as far as it can honestly be taken on this test chain.
//
// What is real here: the daemon (its own process, a configuration with NO venue table), its
// probe and rebalance routes, the console in Chromium, and the bridge's ACCOUNTS, written into
// svm-rpc at the bridge's own addresses in the layouts of its IDL. What does not exist here: the
// bridge PROGRAM (no instruction of it can execute), and Jupiter (the daemon's HTTPS requests go
// to a loopback proxy that refuses them and records the host asked for). Nothing below reports a
// swap or a redemption as done; COVERAGE.md says where each path stops.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, WXMR_MINT, associatedTokenAddress } from '@xmrswap/rebalancer';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { BRIDGE, type JupiterStandIn, type OutboundTrap, fromIdl, healthyBridge, heartbeat, mintAccount, place, startJupiterStandIn, startOutboundTrap, tokenAccount } from '../src/bridge.js';
import { type TakerTab, openTab } from '../src/ui.js';
import { XMR, stateRoot, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { consolePage, expectClean, scenario, track } from './helpers.js';

let w: World;
let trap: OutboundTrap;
let jupiter: JupiterStandIn;
let consoleTab: TakerTab;
const P = BRIDGE.pdas;
/** What the daemon and the console actually said, for whoever reads a run: printed, and kept in a file when E2E_NOTES names one. */
const note = (line: string): void => {
  console.log(line);
  if (process.env['E2E_NOTES']) appendFileSync(process.env['E2E_NOTES'], `${line}\n`);
};

interface ProbeView { ok: boolean; wallet: string; program: string; checks: { id: string; status: string; expected: string | null; found: string }[]; failed?: string[]; not_checked: string[] }
interface RebalanceView {
  mode: string;
  venues: { id: string; enabled: boolean; mode: string; healthy: boolean; reason: string | null }[];
  refills: { id: string; venue: string; from: string; to: string; state: string; detail?: string | null }[];
  levels: { asset: string; balance: string; low: string | null; target: string | null }[];
  max_in_transit_usd: number | null;
}
const probe = () => w.maker.api<ProbeView & { error?: string; code?: string }>('POST', '/api/rebalance/venues/wxmr_bridge/probe', {});
const view = () => w.maker.api<RebalanceView & Record<string, any>>('GET', '/api/rebalance');
const byId = (p: ProbeView) => Object.fromEntries(p.checks.map((c) => [c.id, c]));
const alerts = async (kind: RegExp) => (await w.maker.status()).alerts.filter((a) => kind.test(a.kind));
/** Any request to the daemon's API that it answers with an error status: the status and the body. */
async function refused(method: 'POST' | 'GET', route: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${w.maker.apiUrl}${route}`, { method, headers: { authorization: `Bearer ${w.maker.token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const operator = () => new PublicKey(w.maker.solOperator.publicKey);
const operatorWxmr = () => associatedTokenAddress(operator(), WXMR_MINT).toBase58();

beforeAll(async () => {
  trap = await startOutboundTrap();
  // Not reachable until a scenario opens the tunnel to it; the daemon is told to trust its test CA from the start.
  jupiter = await startJupiterStandIn(path.join(stateRoot, 'jupiter-stand-in'));
  w = await startWorld({
    ethereum: false,
    inventoryBlocks: 6,
    makers: [{
      // No [rebalance.venues] table at all: the package's defaults apply. Only the level the scenario needs is set
      // (an XMR low level far above what the wallet holds), and the daemon's HTTPS goes to the loopback trap.
      extraToml: '[rebalance.levels.xmr]\nlow = 100000\ntarget = 100001\n',
      extraEnv: { NODE_EXTRA_CA_CERTS: jupiter.caFile, NODE_OPTIONS: '--use-env-proxy', HTTPS_PROXY: trap.url, https_proxy: trap.url, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    }],
  });
  consoleTab = track(await openTab({ solKey: w.sol.stranger }), true);
});
afterAll(async () => {
  await consoleTab?.close().catch(() => undefined);
  await w?.stop();
  await trap?.close();
  await jupiter?.close();
  await stopShared();
});

describe('a daemon with no venue table: the wXMR bridge is the refill venue, in approve mode', () => {
  it('the daemon reports the bridge as its only venue with the package\'s conservative defaults and the maker\'s own addresses as the allow-list; the console says the same', scenario(() => w, async () => {
    const v = await view();
    note(`[bridge] rebalance view: ${JSON.stringify({ mode: v.mode, venues: v.venues, max_in_transit_usd: v.max_in_transit_usd, routing: v['routing'], levels: v.levels.filter((l) => l.asset === 'xmr') })}`);
    expect(v.venues.filter((x) => x.enabled).map((x) => x.id)).toEqual(['wxmr_bridge']);
    expect(v.venues.find((x) => x.id === 'wxmr_bridge')).toMatchObject({ enabled: true, mode: 'approve' });
    expect(v.mode).toBe('approve');
    expect(v.max_in_transit_usd).toBe(2000);
    const cp = await consolePage(consoleTab, w.maker, 'rebalancing');
    await cp.getByText('Your file lists no venue, so the default applies: the wXMR bridge alone. That is a complete setup: every refill goes through the bridge, and waits when the bridge is offline or too costly.').first().waitFor({ timeout: 30_000 });
    const page = await cp.locator('main').innerText();
    expect(page).toMatch(/The wXMR bridge is the default venue, and by default each refill waits for your approval here\./);
    expect(page).toMatch(/Approve each refill\s+each refill waits for you here: it is proposed, and moves only when you approve it \(the default\)/);
    expect(page).toMatch(/of a \$2,000 cap/);
    expect(page).toMatch(/Largest single refill\s+rebalance\.routing\.max_per_tx_usd\s+1,000 USD\s+Default/);
    expect(page).toMatch(/No refill has ever been run against the live bridge from this software\./);
    expectClean(w);
  }));
});

describe('the read-only probe, against the chain', () => {
  it('on a chain with no bridge at all the probe fails naming what is missing, and a refill through the bridge is refused with probe_failed before anything is asked of any venue', scenario(() => w, async () => {
    const p = await probe();
    expect(p.ok).toBe(false);
    expect(p.program).toBe(BRIDGE.program);
    expect(p.wallet).toBe(w.maker.solOperator.publicKey);
    expect(byId(p)['program']).toMatchObject({ status: 'fail', found: 'no account at the program address (wrong network?)' });
    expect(byId(p)['config']).toMatchObject({ status: 'fail' });
    expect(byId(p)['mint']).toMatchObject({ status: 'fail' });
    const asked0 = trap.asked.length;
    const r = await refused('POST', '/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_out: (XMR / 2n).toString(), venue: 'wxmr_bridge' });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/probe_failed/);
    expect(JSON.stringify(r.body)).toMatch(/bridge probe failed: .*program/);
    expect(trap.asked.length).toBe(asked0);
    expect((await view()).refills).toEqual([]);
    expect((await alerts(/bridge_probe_failed/)).length).toBeGreaterThan(0);
    expectClean(w);
  }));

  it('with the bridge\'s accounts in place in the IDL\'s layouts every check passes or is a stated warning; it reads only (the operator\'s balance and transaction count do not move)', scenario(() => w, async () => {
    const now = Number(await w.sol.now());
    await place(w.sol, healthyBridge(now));
    const lamports0 = await w.sol.balance(w.maker.solOperator.publicKey);
    const p = await probe();
    note(`[bridge] probe, healthy:\n${p.checks.map((c) => `  ${c.status.padEnd(4)} ${c.id}: ${c.found}`).join('\n')}`);
    expect(p.ok).toBe(true);
    const c = byId(p);
    for (const id of ['idl', 'program', 'config', 'config_mint', 'config_authority', 'fee', 'mint_decimals', 'mint_authority', 'fee_treasury', 'minimums', 'heartbeat']) expect(c[id], id).toMatchObject({ status: 'ok' });
    expect(p.checks.filter((x) => x.status === 'fail')).toEqual([]);
    // The warnings are the ones a maker must read: who can still replace the program, and that this heartbeat names no reserve proof.
    expect(p.checks.filter((x) => x.status === 'warn').map((x) => x.id).sort()).toEqual(['reserve_pointer', 'upgrade_authority']);
    expect(c['wallet_wxmr']!.found).toMatch(/no wXMR token account yet/);
    expect(p.not_checked.join(' ')).toMatch(/no instruction was sent/);
    expect(await w.sol.balance(w.maker.solOperator.publicKey)).toBe(lamports0);
    // The console shows the probe to the maker.
    const cp = await consolePage(consoleTab, w.maker, 'rebalancing');
    await cp.getByRole('button', { name: 'Check the bridge' }).click();
    const result = cp.getByTestId('probe-result');
    await result.waitFor({ timeout: 30_000 });
    expect(await result.getAttribute('data-ok')).toBe('true');
    expect(await result.innerText()).toMatch(/No check failed, but some differ from what was expected: read them\./);
    expect(await result.innerText()).toMatch(/can replace the program's code at any time/);
    expectClean(w);
  }));

  const wrong: { what: string; check: string; says: RegExp; put: (now: number) => [string, ReturnType<typeof fromIdl> | null][] }[] = [
    { what: 'a config that names another mint', check: 'config_mint', says: /./, put: () => [[P.config().toBase58(), fromIdl('BridgeConfig', { authority: 'Ds4prSZNwyxTz4PZmHXoHDXFzLZ1c8MkfhUwGtqvAvpK', wxmr_mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', total_deposits: 1n, total_withdrawals: 1n, bump: 254, fee_bps: 10 })]] },
    { what: 'a wXMR mint with 9 decimals', check: 'mint_decimals', says: /^9$/, put: () => [[BRIDGE.mint, mintAccount({ authority: P.config(), supply: 1n, decimals: 9 })]] },
    { what: 'a fee treasury that the config does not own', check: 'fee_treasury', says: /owner /, put: () => [[P.feeTreasury().toBase58(), tokenAccount(WXMR_MINT, new PublicKey(w.sol.stranger.publicKey), 0n)]] },
    { what: 'no fee treasury account', check: 'fee_treasury', says: /no account: request_withdrawal would fail/, put: () => [[P.feeTreasury().toBase58(), null]] },
    { what: 'a heartbeat last updated an hour ago', check: 'heartbeat', says: /the bridge counts as offline/, put: (now) => heartbeat({ generation: 13n, updatedAt: now - 3600, observedAt: now - 3600, unlocked: 1n, balance: 1n }) },
    { what: 'a config account that is not the bridge\'s (another program owns it)', check: 'config', says: /./, put: () => [[P.config().toBase58(), { ...fromIdl('BridgeConfig', { authority: 'Ds4prSZNwyxTz4PZmHXoHDXFzLZ1c8MkfhUwGtqvAvpK', wxmr_mint: BRIDGE.mint, total_deposits: 1n, total_withdrawals: 1n, bump: 254, fee_bps: 10 }), owner: TOKEN_PROGRAM_ID.toBase58() }]] },
  ];
  it('against deliberately wrong bridges the probe fails on exactly the check that is wrong, and every refill and redemption through the bridge is refused (409 probe_failed) while it does; with the right accounts back it passes again', scenario(() => w, async () => {
    for (const x of wrong) {
      const now = Number(await w.sol.now());
      await place(w.sol, healthyBridge(now));
      await place(w.sol, x.put(now));
      const p = await probe();
      expect(p.ok, x.what).toBe(false);
      const failed = p.checks.filter((c) => c.status === 'fail');
      expect(failed.map((c) => c.id), x.what).toContain(x.check);
      expect(failed.find((c) => c.id === x.check)!.found, x.what).toMatch(x.says);
      const r = await refused('POST', '/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_out: (XMR / 2n).toString(), venue: 'wxmr_bridge' });
      expect(r.status, x.what).toBe(409);
      expect(JSON.stringify(r.body), x.what).toMatch(new RegExp(`probe_failed[\\s\\S]*${x.check}`));
    }
    await place(w.sol, healthyBridge(Number(await w.sol.now())));
    expect((await probe()).ok).toBe(true);
    expect((await view()).refills).toEqual([]);
    expectClean(w);
  }));
});

describe('refills and redemptions through the bridge, as far as this chain can take them', () => {
  it('XMR is below the maker\'s low level: the daemon raises the level alert and goes to the bridge for a refill; the bridge\'s DEX leg needs a quote from Jupiter, which is not reachable from here (the request is trapped on loopback); no proposal is made up, nothing is signed or sent, and the daemon says why', scenario(() => w, async () => {
    await place(w.sol, healthyBridge(Number(await w.sol.now())));
    const usdc0 = await w.sol.usdcBalance(w.maker.solOperator.publicKey);
    const level = (await view()).levels.find((l) => l.asset === 'xmr')!;
    expect(BigInt(level.balance) < BigInt(level.low!)).toBe(true);
    // The console says the level calls for a refill.
    const cp = await consolePage(consoleTab, w.maker, 'rebalancing');
    await cp.getByRole('row', { name: /XMR.*Below low: refill/ }).first().waitFor({ timeout: 30_000 });
    // The level trigger goes to the bridge (the probe passes now), and the bridge's first step is a quote from Jupiter.
    await waitFor('the daemon to ask Jupiter for a quote', () => trap.asked.includes('lite-api.jup.ag:443'), { timeoutMs: 240_000, intervalMs: 2000, context: async () => ({ asked: trap.asked, view: await view() }) });
    // Asked for by hand too, to have the daemon's own answer: no proposal, and why.
    const r = await refused('POST', '/api/rebalance/run', { from: 'usdc_sol', to: 'xmr', amount_out: (XMR / 2n).toString(), venue: 'wxmr_bridge' });
    note(`[bridge] a refill with Jupiter unreachable: ${r.status} ${JSON.stringify(r.body)}`);
    expect(r.body).toMatchObject({ state: 'cancelled', txids: [], amount_out: null });
    expect(r.body.detail).toMatch(/no venue can take this refill: wxmr_bridge: /);
    // The only host the daemon tried to reach was Jupiter's, and the request never left loopback.
    expect([...new Set(trap.asked)]).toEqual(['lite-api.jup.ag:443']);
    const v = await view();
    expect(v.refills.filter((x) => !['failed', 'cancelled'].includes(x.state))).toEqual([]);
    expect(await w.sol.usdcBalance(w.maker.solOperator.publicKey)).toBe(usdc0);
    await cp.reload();
    await cp.getByText('No refills are waiting').first().waitFor({ timeout: 30_000 });
    expectClean(w);
  }));

  it('with a quote to be had (a loopback stand-in for Jupiter that quotes and does nothing else) the level trigger raises a refill PROPOSAL through the bridge; it waits; nothing is sent before approval; the console shows it; approving it there makes the daemon ask for the swap transaction, which the stand-in cannot supply on a chain with no pool: the refill is recorded as failed with that reason and nothing was sent', scenario(() => w, async () => {
    await place(w.sol, healthyBridge(Number(await w.sol.now())));
    const usdc0 = await w.sol.usdcBalance(w.maker.solOperator.publicKey);
    trap.tunnels.set('lite-api.jup.ag:443', jupiter.port);
    type Refill = { id: string; venue: string; from: string; to: string; state: string; amount_in: string; amount_out: string | null; cost_pct: number | null; detail?: string | null };
    const refills = async (): Promise<Refill[]> => (await view()).refills as Refill[];
    const proposal = await waitFor('a refill proposal from the level trigger', async () => (await refills()).find((r) => r.state === 'awaiting_approval') ?? null, { timeoutMs: 300_000, intervalMs: 3000, context: async () => ({ refills: await refills(), venues: (await view()).venues.filter((x) => x.enabled), jupiter: jupiter.requests.slice(-4) }) });
    note(`[bridge] the proposal: ${JSON.stringify(proposal)}; Jupiter was asked ${jupiter.requests.length} time(s), e.g. ${jupiter.requests[0]}`);
    expect(proposal).toMatchObject({ venue: 'wxmr_bridge', to: 'xmr', state: 'awaiting_approval' });
    // Paid from the operator's USDC on Solana. The first transfer to a venue is the package's 50 USD test transfer: about 50.2 USDC for a third of an XMR
    // at the stand-in's price, a cost of about 1% against the reference, all from the stand-in's quotes.
    expect(proposal.from).toBe('usdc_sol');
    expect(jupiter.requests.every((r) => r.startsWith('GET /swap/v1/quote?'))).toBe(true);
    expect(BigInt(proposal.amount_in) > 50_000_000n && BigInt(proposal.amount_in) < 51_000_000n).toBe(true);
    expect(BigInt(proposal.amount_out!) > (3n * XMR) / 10n && BigInt(proposal.amount_out!) < (4n * XMR) / 10n).toBe(true);
    expect(proposal.cost_pct! > 0.5 && proposal.cost_pct! < 1.5).toBe(true);
    // It waits: nothing was signed or sent, however long it sits.
    await new Promise((r) => setTimeout(r, 8000));
    expect((await refills()).find((r) => r.id === proposal.id)!.state).toBe('awaiting_approval');
    expect(await w.sol.usdcBalance(w.maker.solOperator.publicKey)).toBe(usdc0);
    expect(await w.sol.transport.getAccount(operatorWxmr())).toBeNull();
    expect(jupiter.requests.some((r) => r.startsWith('POST'))).toBe(false);
    // The maker approves it in the console.
    const cp = await consolePage(consoleTab, w.maker, 'rebalancing');
    await cp.getByText('One refill is waiting for your approval.').first().waitFor({ timeout: 30_000 });
    const table = cp.getByRole('table', { name: 'Refills awaiting approval' });
    note(`[bridge] console, the proposal:\n${await table.innerText()}`);
    await table.getByRole('button', { name: 'Approve refill' }).first().click();
    const sure = cp.getByRole('alertdialog').getByRole('button', { name: /Approve/ });
    if (await sure.count()) await sure.click();
    const after = await waitFor('the outcome of the approved refill', async () => {
      const r = (await refills()).find((x) => x.id === proposal.id);
      return r && r.state !== 'awaiting_approval' ? r : null;
    }, { timeoutMs: 120_000, intervalMs: 2000, context: refills });
    note(`[bridge] the approved refill: ${JSON.stringify(after)}; Jupiter: ${JSON.stringify(jupiter.requests.filter((r) => r.startsWith('POST')))}`);
    // Only now did the daemon go for the swap transaction; there is none to be had here, so nothing could be sent, and it says so.
    expect(jupiter.requests.filter((r) => r.startsWith('POST'))).toEqual(expect.arrayContaining(['POST /swap/v1/swap']));
    expect(after.state).toBe('failed');
    expect(after.detail ?? '').toMatch(/POST https:\/\/lite-api\.jup\.ag\/swap\/v1\/swap -> 503/);
    expect((after as { txids?: string[] }).txids ?? []).toEqual([]);
    expect(await w.sol.usdcBalance(w.maker.solOperator.publicKey)).toBe(usdc0);
    expect(await w.sol.transport.getAccount(operatorWxmr())).toBeNull();
    // Back to a chain from which Jupiter cannot be reached, for what follows.
    trap.tunnels.clear();
    expectClean(w);
  }));

  it('wXMR left in the wallet: asking to redeem it makes a proposal and sends nothing; cancelling one sends nothing; approving one in the console makes the daemon build, sign and submit the bridge\'s request_withdrawal, which this chain cannot execute (there is no bridge program on it): the redemption is recorded as failed with that reason, and the wXMR is still in the wallet', scenario(() => w, async () => {
    await place(w.sol, healthyBridge(Number(await w.sol.now())));
    // Nothing held: nothing to redeem.
    const none = await refused('POST', '/api/rebalance/redeem-held', {});
    expect(none.status).toBe(409);
    expect(JSON.stringify(none.body)).toMatch(/nothing_held/);
    // Two wXMR in the operator's own token account (as a swap leg that was never redeemed would leave them).
    await place(w.sol, [[operatorWxmr(), tokenAccount(WXMR_MINT, operator(), 2n * XMR)]]);
    const held = byId(await probe())['wallet_wxmr']!;
    expect(held.found).toMatch(/^2 wXMR held/);
    const first = await w.maker.api<{ id: string; state: string; wxmr: string; payout_address: string; outcome: string }>('POST', '/api/rebalance/redeem-held', {});
    expect(first).toMatchObject({ state: 'awaiting_approval', outcome: 'pending', wxmr: (2n * XMR).toString(), payout_address: w.maker.xmrAddress });
    // A proposal only: no request to the bridge exists for this wallet (it would be an account of the bridge), and the wXMR has not moved.
    await new Promise((r) => setTimeout(r, 5000));
    expect(await w.sol.transport.getAccount(P.withdrawalState(operator()).toBase58())).toBeNull();
    expect(byId(await probe())['wallet_wxmr']!.found).toMatch(/^2 wXMR held/);
    const cancelled = await w.maker.api<{ state: string; outcome: string }>('POST', `/api/rebalance/redeem-held/${first.id}/cancel`, {});
    expect(cancelled).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    expect(byId(await probe())['wallet_wxmr']!.found).toMatch(/^2 wXMR held/);

    // A second proposal, approved by the maker in the console.
    const second = await w.maker.api<{ id: string; state: string }>('POST', '/api/rebalance/redeem-held', {});
    expect(second.state).toBe('awaiting_approval');
    const cp = await consolePage(consoleTab, w.maker, 'rebalancing');
    await cp.getByText('One redemption of held wXMR is waiting for your approval.').first().waitFor({ timeout: 30_000 });
    const table = cp.getByRole('table', { name: 'Redemptions of held wXMR' });
    note(`[bridge] console, redemptions:\n${await table.innerText()}`);
    await table.getByRole('button', { name: 'Approve redemption' }).first().click();
    const sure = cp.getByRole('alertdialog').getByRole('button', { name: /Approve/ });
    if (await sure.count()) await sure.click();
    const after = await waitFor('the outcome of the approved redemption', async () => {
      const v = await view();
      const r = (v['redeems'] as { id: string; state: string; detail?: string }[] | undefined)?.find((x) => x.id === second.id);
      return r && r.state !== 'awaiting_approval' ? r : null;
    }, { timeoutMs: 120_000, intervalMs: 2000, context: view });
    note(`[bridge] the approved redemption: ${JSON.stringify(after)}`);
    // The request was built and submitted; the chain has no bridge program to run it, and the daemon says so. It is not "redeeming", and never "done".
    expect(after.state).toBe('failed');
    // (The daemon's own words: the request it submitted never confirmed. Nothing it names as a transaction exists on the chain.)
    expect(after.detail ?? '').toMatch(/request_withdrawal for nonce \d+ is unconfirmed/);
    expect((after as { txids?: string[] }).txids ?? []).toEqual([]);
    expect(await w.sol.transport.getAccount(P.withdrawalState(operator()).toBase58())).toBeNull();
    expect(byId(await probe())['wallet_wxmr']!.found).toMatch(/^2 wXMR held/);
    expect(trap.asked.filter((h) => h !== 'lite-api.jup.ag:443')).toEqual([]);
    expectClean(w);
  }));
});
