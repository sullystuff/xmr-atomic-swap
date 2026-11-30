// Amendment 2: the protocol fee is the admin's setting, read from the chain, zero on a fresh
// deployment, at most 5 bps, and pinned into each swap when it opens. This file starts on the
// default deployment (no fee) with the real daemon, web UI and console, and has the admin change
// the fee while swaps are open, while a taker is reviewing, and above a maker's own limit.
// (The fee path at 5 bps on all four markets in both directions is `01-happy`.)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ETH_NATIVE, type Market } from '@xmrswap/protocol';
import { ethAccount } from '../src/chains.js';
import { type Opened, SdkTaker } from '../src/taker.js';
import { type TakerTab, openTab, refInUrl, text } from '../src/ui.js';
import { XMR, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { advanceTo, chainOf, consolePage, counterDelta, counters, deadlines, ensureBackup, expectClean, openOffer, payAddressOnPage, readSwap, registerRecoverySecrets, scenario, swapState, track, untilPhase, untilState } from './helpers.js';

let w: World;
let taker: SdkTaker;
let consoleTab: TakerTab;
const QUARTER = XMR / 4n;
const feeAt = (amount: bigint, bps: number): bigint => (amount * BigInt(bps)) / 10_000n;

/** Everything the protocol's treasury holds or is owed, on both chains. */
const treasuries = async () => ({ ...(await w.sol.treasury()), ...Object.fromEntries(Object.entries(await w.eth!.treasuryAccrued()).map(([k, v]) => [`eth_${k}`, v])) }) as { sol: bigint; usdc: bigint; eth_eth: bigint; eth_usdc: bigint };
async function setFee(bps: number): Promise<void> {
  await w.sol.setFee(bps);
  await w.eth!.setFee(bps);
}
type DaemonOffer = { market: string; direction: string; enabled: boolean; state?: string; max_fee_bps?: number | null; max_fee_setting?: string | number; fee_bps?: number | null; fee_limit?: { fee_bps: number; max_fee_bps: number } | null; disabled_code?: string };
const daemonOffer = async (market: string, direction: string) => (await w.maker.api<{ offers: DaemonOffer[] }>('GET', '/api/offers')).offers.find((o) => o.market === market && o.direction === direction)!;
/** The daemon's sell-XMR offer (Solana) or signed quote (Ethereum) on a market accepts the fee now in force: a purchase can open. */
async function buyable(market: Market): Promise<void> {
  const chain = chainOf(market);
  await waitFor(`${market} on offer at the fee in force`, async () => {
    if (chain === 'solana') return (await taker.offer(w.maker, market, 0)).maxFeeBps >= (await w.sol.feeBps());
    return (await taker.boardQuote(w.maker, market, 0)).quote.maxFeeBps >= (await w.eth!.feeBps());
  }, { timeoutMs: 120_000, intervalMs: 1000, context: () => daemonOffer(market, 'sell_xmr') });
}
const settled = (ref: string) => waitFor('the swap settled', async () => ['DONE', 'closed'].includes(await swapState(w, ref)), { timeoutMs: 90_000, context: () => swapState(w, ref) });
/** A purchase through the SDK to its end: the daemon locks, the taker confirms at depth, the daemon claims. */
async function completeBuy(o: Opened): Promise<void> {
  await untilPhase(w, o.ref, 'xmr_relayed');
  await w.mine(2);
  const s = await taker.must(o);
  await advanceTo(w, s, deadlines(s).tReadyMin!);
  await waitFor('the lock at depth', async () => (await taker.verify(o)).ok, { timeoutMs: 60_000 });
  await taker.call(o, { name: 'set_ready' });
  await untilState(w, o.ref, 'DONE');
}
/** A sale through the SDK to its end: the daemon funds, the taker pays XMR and announces, the daemon confirms, the taker claims. */
async function completeSell(o: Opened): Promise<void> {
  await untilState(w, o.ref, 'ACTIVE');
  const paid = await w.takerWallet.pay(await taker.payAddress(o), QUARTER);
  await taker.postNotice(o, paid);
  await w.mine(2);
  const s = await taker.must(o);
  await advanceTo(w, s, deadlines(s).tReadyMin!);
  await untilState(w, o.ref, 'READY');
  await taker.claim(o);
  await settled(o.ref);
}
const makerPayout = (market: Market): Promise<bigint> =>
  market === 'sol' ? w.sol.balance(w.maker.solPayout.publicKey) : market === 'usdc_sol' ? w.sol.usdcBalance(w.maker.solPayout.publicKey) : market === 'eth' ? w.eth!.balance(w.maker.ethPayout.address) : w.eth!.usdcBalance(w.maker.ethPayout.address);
const held = (market: Market, who: string): Promise<bigint> =>
  market === 'sol' ? w.sol.balance(who) : market === 'usdc_sol' ? w.sol.usdcBalance(who) : market === 'eth' ? w.eth!.balance(who) : w.eth!.usdcBalance(who);
let fresh = 200;
/** An address that holds nothing, for a sale's proceeds: what it ends with is exactly what the claim paid. */
const freshPayout = (): string => ethAccount(++fresh).address.toLowerCase();

beforeAll(async () => {
  w = await startWorld({
    inventoryBlocks: 24,
    // The maker's USDC offer on Solana states a limit of its own: it sells XMR only while the protocol takes no fee. Every other offer accepts the fee in force ("current", the default).
    makers: [{ markets: { sol: { sell_xmr: {}, buy_xmr: {} }, usdc_sol: { sell_xmr: { max_fee_bps: 0 }, buy_xmr: {} }, eth: { sell_xmr: {}, buy_xmr: {} }, usdc_eth: { sell_xmr: {}, buy_xmr: {} } } }],
  });
  taker = new SdkTaker(w);
  consoleTab = track(await openTab({ solKey: w.sol.stranger }), true);
});
afterAll(async () => {
  await consoleTab?.close().catch(() => undefined);
  await w?.stop();
  await stopShared();
});

describe('the default deployment: no protocol fee', () => {
  it('(a) the fee in force is 0 on both chains (ceiling 5 bps) and the daemon, the page and the console say so; a purchase and a sale on each chain settle with exact balances and the treasury does not change by one unit on either chain', scenario(() => w, async () => {
    expect(await w.sol.client.getFee()).toEqual({ feeBps: 0, maxFeeBps: 5 });
    expect(await w.eth!.client.getFee('latest')).toEqual({ feeBps: 0, maxFeeBps: 5 });
    const status = await w.maker.status() as unknown as { fees: { chain: string; fee_bps: number; max_fee_bps: number }[] };
    expect(status.fees.map((f) => [f.chain, f.fee_bps, f.max_fee_bps]).sort()).toEqual([['ethereum', 0, 5], ['solana', 0, 5]]);
    const t0 = await treasuries();
    const c0 = { solana: await counters(w.maker, 'solana'), ethereum: await counters(w.maker, 'ethereum') };

    // Purchases: the maker's payout address receives exactly the amount.
    for (const market of ['sol', 'usdc_eth'] as Market[]) {
      await buyable(market);
      const p0 = await makerPayout(market);
      const o = await taker.open(market, 0, QUARTER);
      expect((await taker.must(o)).feeBps).toBe(0);
      await completeBuy(o);
      expect((await makerPayout(market)) - p0, market).toBe(o.amount);
    }
    // Sales, paid to an address that held nothing: it receives exactly the amount and the deposit.
    for (const market of ['usdc_sol', 'eth'] as Market[]) {
      // (On Solana a wallet that already has a USDC account; on Ethereum an address that holds nothing.)
      const payout = chainOf(market) === 'solana' ? w.sol.taker2.publicKey : freshPayout();
      const before = await held(market, payout);
      const o = await taker.open(market, 1, QUARTER, { payout });
      expect((await taker.must(o)).feeBps).toBe(0);
      await completeSell(o);
      expect((await held(market, payout)) - before, market).toBe(o.amount + o.deposit);
    }
    // Not one lamport, token unit or wei reached the treasury.
    expect(await treasuries()).toEqual(t0);
    expect(counterDelta(c0.solana, await counters(w.maker, 'solana'))).toMatchObject({ locks: 1, takes: 1, completed: 2 });
    expect(counterDelta(c0.ethereum, await counters(w.maker, 'ethereum'))).toMatchObject({ locks: 1, takes: 1, completed: 2 });

    // The taker's page says there is none, on the review screen and on Status.
    const tab = track(await openTab({ solKey: w.sol.taker }));
    await openOffer(tab, w, 'sol', 'sell');
    await tab.page.getByLabel('XMR to sell').fill('0.25');
    await expect.poll(() => tab.page.getByTestId('protocol-fee').innerText(), { timeout: 30_000 }).toBe("None during the beta. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
    await tab.page.goto(`${w.ui.url}/#/status`);
    await expect.poll(() => tab.page.getByTestId('fee-status').innerText(), { timeout: 30_000 }).toMatch(/None in force \(none during the beta\)\. Ceiling: 0\.05%, the most the protocol's admin can set\./);
    await w.mine(11);
    expectClean(w, [tab]);
  }));
});

describe('the admin changes the fee while swaps are open: each swap settles at the fee it opened with', () => {
  it('(b) raised from 0 to 5 bps mid-swap: a purchase on Solana and a sale on Ethereum opened before the change pay no fee; (f) a fee above the ceiling, and a change by anyone but the admin, are refused', scenario(() => w, async () => {
    const t0 = await treasuries();
    await buyable('sol');
    const p0 = await makerPayout('sol');
    const buy = await taker.open('sol', 0, QUARTER);
    const payout = freshPayout();
    const sell = await taker.open('eth', 1, QUARTER, { payout });
    await untilPhase(w, buy.ref, 'xmr_relayed');
    await untilState(w, sell.ref, 'ACTIVE');

    // (f) What the admin cannot do, and what nobody else can.
    await expect(w.sol.setFee(6)).rejects.toThrow(/FeeTooHigh/);
    // (On Ethereum the owner's transaction is mined and reverted; the contract's own error name is checked in its package.)
    await expect(w.eth!.setFee(6)).rejects.toThrow(/TransactionReverted|FeeTooHigh/);
    await expect(w.sol.send([w.sol.client.program.setFee(w.sol.stranger.publicKey, 1)], [w.sol.stranger])).rejects.toThrow(/Unauthorized/);
    await expect(w.eth!.send(w.eth!.client.contract.setFeeBps(1), w.eth!.stranger)).rejects.toThrow();
    expect(await w.sol.feeBps()).toBe(0);
    expect(await w.eth!.feeBps()).toBe(0);

    await setFee(5);
    expect(await w.sol.feeBps()).toBe(5);
    expect(await w.eth!.feeBps()).toBe(5);
    await completeBuy(buy);
    await completeSell(sell);
    expect((await taker.view(sell))?.feeBps ?? 0).toBe(0);
    expect((await makerPayout('sol')) - p0).toBe(buy.amount);
    expect(await w.eth!.balance(payout)).toBe(sell.amount + sell.deposit);
    expect(await treasuries()).toEqual(t0);
    await w.mine(11);
    expectClean(w);
  }));

  it('(b) lowered from 5 bps to 0 mid-swap: a purchase on Ethereum and a sale on Solana opened at 5 bps pay exactly 5 bps to the treasury, and a swap opened after the cut pays none', scenario(() => w, async () => {
    expect(await w.sol.feeBps()).toBe(5);
    const t0 = await treasuries();
    await buyable('usdc_eth');
    const p0 = await makerPayout('usdc_eth');
    const buy = await taker.open('usdc_eth', 0, QUARTER);
    const solPayout = w.sol.taker2.publicKey;
    const s0 = await w.sol.balance(solPayout);
    const sell = await taker.open('sol', 1, QUARTER, { payout: solPayout });
    expect((await taker.must(buy)).feeBps).toBe(5);
    expect((await taker.must(sell)).feeBps).toBe(5);
    await untilPhase(w, buy.ref, 'xmr_relayed');
    await untilState(w, sell.ref, 'ACTIVE');
    await setFee(0);
    await completeBuy(buy);
    await completeSell(sell);
    const [fBuy, fSell] = [feeAt(buy.amount, 5), feeAt(sell.amount, 5)];
    expect(fBuy > 0n && fSell > 0n).toBe(true);
    expect((await makerPayout('usdc_eth')) - p0).toBe(buy.amount - fBuy);
    expect((await w.sol.balance(solPayout)) - s0).toBe(sell.amount - fSell + sell.deposit);
    const t1 = await treasuries();
    expect({ sol: t1.sol - t0.sol, usdc: t1.usdc - t0.usdc, eth_eth: t1.eth_eth - t0.eth_eth, eth_usdc: t1.eth_usdc - t0.eth_usdc }).toEqual({ sol: fSell, usdc: 0n, eth_eth: 0n, eth_usdc: fBuy });
    // Opened after the cut: no fee again.
    await buyable('usdc_eth');
    const after = await taker.open('usdc_eth', 0, QUARTER);
    expect((await taker.must(after)).feeBps).toBe(0);
    await completeBuy(after);
    expect(await treasuries()).toEqual(t1);
    await w.mine(11);
    expectClean(w);
  }));
});

describe('the payer is never charged more than it agreed to', () => {
  it('(c) selling in the browser: the fee is raised between the review screen and the signature; nothing is sent; the dialog shows the new fee and what the taker would receive and asks again; confirming completes at the new fee', scenario(() => w, async () => {
    expect(await w.sol.feeBps()).toBe(0);
    const tab = track(await openTab({ solKey: w.sol.taker }));
    const { page } = tab;
    const t0 = await treasuries();
    const u0 = await w.sol.usdcBalance(w.sol.taker.publicKey);
    await openOffer(tab, w, 'usdc_sol', 'sell');
    await page.getByLabel('XMR to sell').fill('0.25');
    await page.getByLabel('Your XMR refund address').fill(w.takerXmr);
    await expect.poll(() => page.getByTestId('protocol-fee').innerText(), { timeout: 30_000 }).toBe("None during the beta. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
    registerRecoverySecrets(w, await ensureBackup(page), 'fee');
    await expect.poll(() => page.getByTestId('lock-button').isDisabled(), { timeout: 30_000 }).toBe(false);
    await page.getByTestId('lock-button').click();
    const confirm = page.getByTestId('confirm-lock');
    await confirm.getByRole('checkbox').check();
    // The admin raises the fee while the taker is looking at the confirmation.
    await w.sol.setFee(5);
    await confirm.getByRole('button', { name: /^Post deposit/ }).click({ timeout: 5000 }).catch(() => undefined);
    await confirm.getByText('The protocol fee was raised while you were reviewing. Nothing was sent').waitFor({ timeout: 60_000 });
    const said = await confirm.innerText();
    console.log(`[fee] the re-confirmation dialog:\n${said}`);
    expect(said).toMatch(/You agreed to no protocol fee; the fee in force is now 0\.05%\. With it you would receive 36\.731625 USDC \(0\.018375 USDC of fee\)/);
    // Nothing went to the wallet, nothing opened, and the box has to be ticked again.
    expect(tab.sol.signed).toBe(0);
    expect(await w.sol.usdcBalance(w.sol.taker.publicKey)).toBe(u0);
    expect(await confirm.getByRole('checkbox').isChecked()).toBe(false);
    expect(await confirm.getByRole('button', { name: /^Post deposit/ }).isDisabled()).toBe(true);
    await confirm.getByRole('checkbox').check();
    await confirm.getByRole('button', { name: /^Post deposit/ }).click();
    await page.getByTestId('swap-page').waitFor({ timeout: 60_000 });
    const ref = refInUrl(page);
    expect(tab.sol.signed).toBe(1);
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    expect(view.feeBps).toBe(5);
    const address = await payAddressOnPage(page, 'fee raised');
    await w.takerWallet.pay(address, view.xmr);
    await untilState(w, ref, 'NOTICED');
    await w.mine(2);
    const noticed = (await readSwap(w, ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
    await settled(ref);
    const fee = feeAt(view.amount, 5);
    expect(fee).toBe(18_375n);
    expect((await w.sol.usdcBalance(w.sol.taker.publicKey)) - u0).toBe(view.amount - fee);
    const t1 = await treasuries();
    expect({ ...t1, usdc: t1.usdc - t0.usdc }).toEqual({ ...t0, usdc: fee });
    await text(page, 'Complete').waitFor({ timeout: 90_000 });
    expect(await page.locator('#sold-outcome').innerText()).toMatch(/36\.75 USDC, less the 0\.05% protocol fee this swap opened with \(0\.018375 USDC\), and your deposit are in your wallet\./);
    await w.mine(11);
    expectClean(w, [tab]);
  }));

  it('(d) buying: the fee in force (5 bps) is above the limit of the maker\'s USDC offer (0): the daemon has withdrawn it as fee_above_limit, the console shows both numbers, the page shows the offer as unavailable with the reason, a lock is refused; an offer set to "current" republished with the new limit by itself; the maker accepts the new fee in the console and the offer comes back', scenario(() => w, async () => {
    expect(await w.sol.feeBps()).toBe(5);
    // With the fee back at 0 the offer (limit 0) is on-chain again. The daemon is then stopped for a moment, so that what
    // refuses a purchase is the protocol and the maker's published limit alone (a running daemon withdraws the offer within seconds, below).
    await w.sol.setFee(0);
    await waitFor('the USDC offer back at fee 0', async () => (await w.sol.client.getOffer(w.maker.makerPda, 1, 0))?.enabled === 1, { timeoutMs: 90_000, context: () => daemonOffer('usdc_sol', 'sell_xmr') });
    await w.maker.stop();
    // The chain's own refusal: a taker builds its lock against the offer, and the admin raises the fee before the lock is sent.
    const open00 = (await w.sol.client.getCaps(1)).openValue;
    await expect(taker.open('usdc_sol', 0, QUARTER, { beforeSend: () => w.sol.setFee(5) })).rejects.toThrow(/FeeAboveMax/);
    expect((await w.sol.client.getCaps(1)).openValue).toBe(open00);
    // The taker's page: the offer is listed, cannot be taken, and says that the fee is why.
    const tab = track(await openTab({ solKey: w.sol.taker }));
    await tab.page.goto(w.ui.url);
    await tab.page.getByRole('heading', { name: 'Buy XMR directly from makers' }).waitFor();
    await tab.page.getByRole('button', { name: 'USDC · Solana', exact: true }).click();
    const listed = await waitFor('the page to show the offer as unavailable because of the fee', async () => {
      await tab.page.getByRole('button', { name: /Refresh/ }).click().catch(() => undefined);
      const t = await tab.page.getByTestId('offer').first().innerText().catch(() => '');
      return /protocol fee/i.test(t) && (await tab.page.getByTestId('offer').getByRole('link', { name: 'Buy XMR' }).count()) === 0 ? t : null;
    }, { timeoutMs: 60_000, intervalMs: 1500, context: () => tab.page.locator('main').innerText() });
    console.log(`[fee] the offer on the page, blocked by the fee:\n${listed}`);
    expect(listed).toMatch(/Unavailable/);
    expect(listed).toMatch(/0\.05%/);

    // The daemon, back up: "current" follows the fee by itself, a numeric limit withdraws the offer.
    await w.maker.start();
    await waitFor('the SOL offer republished with a limit of 5 bps', async () => (await w.sol.client.getOffer(w.maker.makerPda, 0, 0))?.maxFeeBps === 5, { timeoutMs: 120_000 });
    expect(await daemonOffer('sol', 'sell_xmr')).toMatchObject({ enabled: true, max_fee_setting: 'current', max_fee_bps: 5, fee_limit: null });
    const stopped = await waitFor('the daemon to withdraw the USDC offer', async () => {
      const o = await daemonOffer('usdc_sol', 'sell_xmr');
      return o.state === 'fee_above_limit' ? o : null;
    }, { timeoutMs: 120_000, context: () => daemonOffer('usdc_sol', 'sell_xmr') });
    expect(stopped).toMatchObject({ enabled: false, disabled_code: 'fee_above_limit', max_fee_setting: 0, fee_limit: { fee_bps: 5, max_fee_bps: 0 } });
    await waitFor('the offer off the chain', async () => ((await w.sol.client.getOffer(w.maker.makerPda, 1, 0))?.enabled ?? 0) === 0, { timeoutMs: 60_000 });
    // The console: the state, both numbers, and one button.
    const cp = await consolePage(consoleTab, w.maker, 'offers');
    const note = cp.getByTestId('fee-above-limit').first();
    await note.waitFor({ timeout: 30_000 });
    expect(await note.innerText()).toMatch(/The protocol fee on Solana is now 0\.05%; this offer accepts at most 0\.00%\. The daemon has withdrawn it/);
    await note.getByRole('button', { name: 'Accept 0.05%' }).click();
    const sure = cp.getByRole('alertdialog').getByRole('button', { name: /Accept/ });
    if (await sure.count()) await sure.click();
    await cp.getByTestId('fee-accept-outcome').getByText(/now accepts a protocol fee up to 0\.05%/).waitFor({ timeout: 30_000 });
    const starts = w.maker.starts;
    // Back on offer, with the limit the maker accepted, without a restart; and a purchase completes at 5 bps.
    await waitFor('the USDC offer live again', async () => (await daemonOffer('usdc_sol', 'sell_xmr')).enabled && (await w.sol.client.getOffer(w.maker.makerPda, 1, 0))?.maxFeeBps === 5, { timeoutMs: 90_000, context: () => daemonOffer('usdc_sol', 'sell_xmr') });
    expect(await daemonOffer('usdc_sol', 'sell_xmr')).toMatchObject({ max_fee_setting: 5, fee_limit: null });
    expect(w.maker.starts).toBe(starts);
    const t0 = await treasuries();
    const p0 = await makerPayout('usdc_sol');
    const o = await taker.open('usdc_sol', 0, QUARTER);
    await completeBuy(o);
    const fee = feeAt(o.amount, 5);
    expect((await makerPayout('usdc_sol')) - p0).toBe(o.amount - fee);
    expect((await treasuries()).usdc - t0.usdc).toBe(fee);
    await w.mine(11);
    expectClean(w, [tab]);
  }));
});

// Last: it gives up the contract's ownership for good.
describe('(g) on Ethereum after renounceOwnership', () => {
  it('the fee stays what it was (the former owner\'s setFeeBps is refused) and swaps still open and complete at it', scenario(() => w, async () => {
    const eth = w.eth!;
    await eth.setFee(3);
    const t0 = await treasuries();
    const hash = await eth.rpc<`0x${string}`>('eth_sendTransaction', [{ from: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', to: eth.contract, data: '0x715018a6' }]);
    await eth.client.waitMined(hash, { intervalMs: 100 });
    // The former owner tries anyway: each transaction is mined and reverted, and nothing changed.
    const caps0 = await eth.client.capsOf(ETH_NATIVE, 'latest');
    for (const attempt of [() => eth.setFee(0), () => eth.setFee(5), () => eth.setCaps(ETH_NATIVE, 1n, 1n)]) await attempt().catch(() => undefined);
    await eth.finalize();
    expect(await eth.client.getFee('latest')).toEqual({ feeBps: 3, maxFeeBps: 5 });
    expect(await eth.client.capsOf(ETH_NATIVE, 'latest')).toEqual(caps0);
    await buyable('usdc_eth');
    const p0 = await makerPayout('usdc_eth');
    const buy = await taker.open('usdc_eth', 0, QUARTER);
    expect((await taker.must(buy)).feeBps).toBe(3);
    await completeBuy(buy);
    const payout = freshPayout();
    const sell = await taker.open('eth', 1, QUARTER, { payout });
    await completeSell(sell);
    const [fBuy, fSell] = [feeAt(buy.amount, 3), feeAt(sell.amount, 3)];
    expect((await makerPayout('usdc_eth')) - p0).toBe(buy.amount - fBuy);
    expect(await eth.balance(payout)).toBe(sell.amount - fSell + sell.deposit);
    const t1 = await treasuries();
    expect([t1.eth_usdc - t0.eth_usdc, t1.eth_eth - t0.eth_eth]).toEqual([fBuy, fSell]);
    await w.mine(11);
    expectClean(w);
  }));
});
