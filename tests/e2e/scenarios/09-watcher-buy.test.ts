// Amendment 1, the keyless freeze (SPEC 11.6; scenarios Z-1, Z-2, Z-4) in the buy direction,
// with the REAL watcher service (packages/watcher) running as its own process: its own keystore,
// its own database, its own two Monero endpoints. The taker is the built web UI in Chromium and
// reaches the watcher the way the self-hosting bundle arranges it (the UI server forwards
// `/watch/`). The honest maker is the real daemon; the maker that posts a false notice is the
// SDK-driven one of `04-faults-taker`, here with an offer that allows a 24-hour pause.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COUNTER, DEPOSIT_STATE, type Market } from '@xmrswap/protocol';
import { type SolanaSigner, type SwapView, WatcherClient, hex, noticeKey, seedSigner, tFf, watchDeployment } from '@xmrswap/sdk';
import type { PrivateKeyAccount } from 'viem/accounts';
import { ethAccount } from '../src/chains.js';
import type { Page } from 'playwright-core';
import { isMined } from '../src/monero.js';
import { RogueMaker } from '../src/rogue.js';
import { SdkTaker } from '../src/taker.js';
import { type TakerTab, openTab, text } from '../src/ui.js';
import { SOL, XMR, fill, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { advanceTo, balances, connect, consolePage, counterDelta, counters, deadlines, expectClean, openOffer, pageNote, readSwap, registerRecoverySecrets, resumeFromFile, scenario, swapState, track, uiLockBuy, untilPhase, untilState } from './helpers.js';

let w: World;
let rogue: RogueMaker;
let consoleTab: TakerTab;
const ROGUE_PRICE = (140n * SOL) / 100n;
const DAY = 86_400n;

beforeAll(async () => {
  w = await startWorld({
    watcher: true,
    inventoryBlocks: 24,
    // The honest maker allows a 24-hour pause when it sells XMR for SOL and for ETH; its USDC offer allows none.
    makers: [{ markets: { sol: { sell_xmr: { freeze_window_hours: 24 }, buy_xmr: {} }, usdc_sol: { sell_xmr: {}, buy_xmr: {} }, eth: { sell_xmr: { freeze_window_hours: 24 }, buy_xmr: {} }, usdc_eth: { sell_xmr: {}, buy_xmr: {} } } }],
  });
  rogue = new RogueMaker(w, 1, w.takerWallet);
  await rogue.publish(ROGUE_PRICE, { wZ: Number(DAY) });
  consoleTab = track(await openTab({ solKey: w.sol.stranger }), true);
});
afterAll(async () => {
  await consoleTab?.close().catch(() => undefined);
  await w?.stop();
  await stopShared();
});
beforeEach(async () => {
  if (!w.watcher!.proc) await w.watcher!.start();
  w.watcherNodeB!.mode = 'honest';
  w.uiNodeB.mode = 'honest';
  await rogue.refresh(ROGUE_PRICE);
});

// Every scenario has a taker wallet of its own. The page counts a swap as safe to leave only when no other swap of the
// same wallet needs this browser; a wallet shared across scenarios would carry the earlier scenarios' unfinished business.
let who: SolanaSigner;
let ethWho: PrivateKeyAccount;
let wallets = 0;
beforeEach(async () => {
  wallets++;
  who = seedSigner(fill(150 + wallets));
  await w.sol.fund(who.publicKey, 100n * SOL);
  if (w.eth) {
    ethWho = ethAccount(170 + wallets);
    await w.eth.fund(ethWho.address);
  }
});

const watcher = () => w.watcher!;
/** What the service says about a swap (it files swaps under the hex of their reference). */
const watchOf = (s: SwapView) => watcher().watch(hex(s.swapRef));
const rogueCounters = async () => {
  const c = (await w.sol.client.getMaker(rogue.pda))!.counters;
  return Object.fromEntries(Object.entries(COUNTER).map(([k, i]) => [k, c[i as number] ?? 0])) as Record<string, number>;
};
/** On the review page: name the user's own watcher (this world's real service) and wait until the page shows the key it will name. */
const pickWatcher = (key: string) => async (page: Page) => {
  const option = page.getByTestId('watcher-option');
  await option.getByText('My own watcher').click();
  await page.getByText('The watcher sees which swap you are in, its amount, its timing and the Monero transaction that pays you. It cannot move funds. It can fail.').waitFor();
  await option.getByTitle(key).waitFor({ timeout: 30_000 });
};
/** The page after the lock: acknowledged by the service, and only then the qualified safe-to-close state in place of the red banner. */
async function expectWatched(page: Page, s: SwapView): Promise<void> {
  await text(page, 'Watcher acknowledged').waitFor({ timeout: 60_000 });
  const banner = page.getByTestId('watched-banner');
  await banner.waitFor();
  expect(await banner.innerText()).toMatch(/Safe to close, with a watcher/);
  expect(await page.getByTestId('watched-text').innerText()).toMatch(/A watcher will pause this swap if the lock does not check out\. If it does, come back before .+ to refund; coming back late, or a watcher that fails, can still cost you your payment\. A refund after a pause can cost the deposit of /);
  expect(await page.getByTestId('risk-banner').count()).toBe(0);
  expect(await page.getByTestId('safe-banner').count()).toBe(0);
  const watch = (await watchOf(s))!;
  expect(watch).toMatchObject({ status: 'watching', freeze_transactions: [] });
}
/** A watched SOL purchase from the dishonest maker, opened in the browser, with the tab then closed for good. */
async function watchedLockThenClose(xmr: string): Promise<{ ref: string; recoveryFile: string; view: SwapView; prompts: number }> {
  const tab = track(await openTab({ solKey: who }));
  const { ref, recoveryFile } = await uiLockBuy(tab, w, { market: 'sol', xmr, makerPda: rogue.pda, beforeLock: pickWatcher(watcher().solana) });
  registerRecoverySecrets(w, recoveryFile, 'watcher');
  const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
  expect(view.watcherAddress).toBe(watcher().solana);
  await expectWatched(tab.page, view);
  expect(tab.errors).toEqual([]);
  const prompts = tab.sol.signed;
  await tab.close();
  return { ref, recoveryFile, view, prompts };
}
/** The false notice, then the chain's clock to the cutoff: nothing one second before it, the service's freeze at it. */
async function falseNoticeFrozen(ref: string, view: SwapView): Promise<SwapView> {
  const fee0 = await watcher().solBalance();
  const announced = await rogue.announce((await readSwap(w, ref))!, 'wrong-amount');
  expect(announced.relayed).toBe(true);
  await w.mine(3);
  const noticed = (await readSwap(w, ref))!;
  const d = deadlines(noticed);
  await w.sol.warpTo(d.tCut! - 1n);
  await new Promise((r) => setTimeout(r, 4000));
  expect(await swapState(w, ref)).toBe('NOTICED');
  expect((await watchOf(view))!.status).toBe('watching');
  await w.sol.warpTo(d.tCut!);
  await untilState(w, ref, 'FROZEN', 60_000);
  const frozen = (await readSwap(w, ref))!;
  // In time: before T_co − M (M = 300 s on Solana), and by the watcher key (the tab is closed, nobody else could).
  expect(frozen.tFreeze! <= d.tCo! - 300n).toBe(true);
  const watch = await waitFor('the service to record its freeze', async () => {
    const x = await watchOf(view);
    return x?.status === 'frozen' ? x : null;
  }, { timeoutMs: 30_000, context: () => watchOf(view) });
  expect(watch.freeze_transactions).toHaveLength(1);
  // It cost the service one transaction fee and nothing else; it received nothing.
  const spent = fee0 - (await watcher().solBalance());
  expect(spent > 0n && spent <= 10_000n).toBe(true);
  return frozen;
}

describe('Z-1 on Solana: a false notice while the tab is closed', () => {
  it('(a) the taker names the real watcher service in the page and sees it acknowledged; the tab is closed; the maker posts a false notice; the service pauses the swap at the cutoff; the maker cannot claim at its claim delay; the taker returns inside the pause and the new tab refunds; the deposit is held', scenario(() => w, async () => {
    const c0 = await rogueCounters();
    const taker0 = await w.sol.balance(who.publicKey);
    const { ref, recoveryFile, view, prompts } = await watchedLockThenClose('0.4');
    expect(prompts).toBe(1);
    const frozen = await falseNoticeFrozen(ref, view);
    const d = deadlines(frozen);
    const ff = tFf(frozen)!;
    expect(ff).toBe(frozen.tFreeze! + DAY);

    // The moment the maker could otherwise have taken the payment: its claim is refused.
    await w.sol.warpTo(d.tCo!);
    await expect(rogue.claim(frozen)).rejects.toThrow();
    expect(await swapState(w, ref)).toBe('FROZEN');
    // Hours later the taker is back, in a new browser profile with the recovery file only.
    await w.sol.warpTo(d.tCo! + 4n * 3600n);
    const second = track(await openTab({ solKey: who }));
    await resumeFromFile(second, w, recoveryFile);
    await untilState(w, ref, 'HOLD');
    await second.page.locator(`a[href="#/swap/${ref}"]`).first().click();
    await text(second.page, 'This tab refunded by itself').waitFor({ timeout: 60_000 });
    expect(await second.page.getByTestId('swap-page').innerText()).toMatch(/The swap was paused, and when this tab checked the lock itself it did not check out, so the tab refunded inside the pause/);
    expect(second.sol.signed).toBe(0);
    // Funds: the payment is back less the deposit, which is held (the maker may withhold it; it can never receive it).
    const held = (await readSwap(w, ref))!;
    expect(held.depositState).toBe(DEPOSIT_STATE.HELD);
    const taker1 = await w.sol.balance(who.publicKey);
    expect(taker0 - taker1 >= view.deposit).toBe(true);
    // (Beyond the deposit: network fees and what the two session keys spent, a few thousandths of a SOL.)
    console.log(`[watcher] (a) taker is down ${taker0 - taker1} lamports; deposit ${view.deposit}`);
    expect(taker0 - taker1 <= view.deposit + 20_000_000n).toBe(true);
    expect(counterDelta(c0, await rogueCounters())).toEqual({ locks: 1, notices: 1, freezes: 1, refunds_after_freeze: 1 });
    // The maker's claim stays impossible.
    await expect(rogue.claim(held)).rejects.toThrow();
    // The service is done with the swap and holds nothing of it any more.
    expect((await watchOf(view))!.status).toBe('frozen');
    expectClean(w, [second]);
  }));

  it('(b) the same false notice and pause, but the taker never returns: the maker\'s claim is refused one second before T_ff and goes through at T_ff', scenario(() => w, async () => {
    const c0 = await rogueCounters();
    const payout0 = await w.sol.balance(rogue.payout.publicKey);
    const { ref, view } = await watchedLockThenClose('0.3');
    const frozen = await falseNoticeFrozen(ref, view);
    const ff = tFf(frozen)!;
    await w.sol.warpTo(ff - 1n);
    await expect(rogue.claim(frozen)).rejects.toThrow();
    await w.sol.warpTo(ff);
    await rogue.claim(frozen);
    await waitFor('the swap settled', async () => ['DONE', 'closed'].includes(await swapState(w, ref)));
    // What a pause is: time, not a guarantee. The absent taker's payment went to the maker (less the protocol fee).
    const paid = (await w.sol.balance(rogue.payout.publicKey)) - payout0;
    expect(paid).toBe(view.amount - (view.amount * 5n) / 10_000n);
    expect(counterDelta(c0, await rogueCounters())).toEqual({ locks: 1, notices: 1, freezes: 1, claims_after_freeze: 1 });
    expectClean(w);
  }));
});

describe('Z-2: the service pauses a lock that is good (its own Monero node hides the transaction)', () => {
  it('the taker returns: the new tab checks the lock itself, sets ready, which lifts the pause; the daemon claims; the XMR is swept. The console shows the paused swap with its countdown meanwhile', scenario(() => w, async () => {
    const c0 = await counters(w.maker, 'solana');
    const tab = track(await openTab({ solKey: who }));
    const { ref, recoveryFile } = await uiLockBuy(tab, w, { market: 'sol', xmr: '0.4', makerPda: w.maker.makerPda, beforeLock: pickWatcher(watcher().solana) });
    registerRecoverySecrets(w, recoveryFile, 'watcher');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    await expectWatched(tab.page, view);
    await tab.close();
    // The daemon's lock is honest and reaches its depth; only the watcher's second node does not show it.
    w.watcherNodeB!.mode = 'hide-tx';
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(3);
    const noticed = (await readSwap(w, ref))!;
    const d = deadlines(noticed);
    await w.sol.warpTo(d.tCut!);
    await untilState(w, ref, 'FROZEN', 60_000);
    const frozen = (await readSwap(w, ref))!;
    const ff = tFf(frozen)!;
    // The daemon knows: phase, deadline, alert, and who paused.
    const detail = await waitFor('the daemon to see the pause', async () => {
      const x = await w.maker.swapDetail(ref);
      return x.state === 'FROZEN' ? x : null;
    }, { timeoutMs: 60_000 });
    expect(detail.phase).toBe('frozen');
    expect(detail.frozen).toMatchObject({ t_ff: Number(ff), frozen_by: 'taker_side' });
    expect(detail.next_deadline.at).toBe(Number(ff));
    // The console: the paused swap, who paused it and until when.
    const cp = await consolePage(consoleTab, w.maker, `swaps/${ref}`);
    const card = cp.locator('section').filter({ has: cp.getByRole('heading', { name: 'Frozen', exact: true }) }).first();
    await card.waitFor({ timeout: 30_000 });
    console.log(`[watcher] console frozen card:\n${await card.innerText()}`);
    expect(await card.innerText()).toMatch(/paused|frozen/i);

    // The daemon does not claim at its claim delay (it could not), nor before T_ff.
    await w.sol.warpTo(d.tCo! + 3600n);
    await new Promise((r) => setTimeout(r, 6000));
    expect(await swapState(w, ref)).toBe('FROZEN');
    // The taker returns.
    const second = track(await openTab({ solKey: who }));
    await resumeFromFile(second, w, recoveryFile);
    await untilState(w, ref, ['READY', 'DONE', 'closed']);
    await second.page.locator(`a[href="#/swap/${ref}"]`).first().click();
    await text(second.page, 'The pause was lifted: the lock is good').waitFor({ timeout: 60_000 });
    await untilState(w, ref, ['DONE', 'closed']);
    expect(second.sol.signed).toBe(0);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toEqual({ locks: 1, notices: 1, freezes: 1, readies: 1, completed: 1 });
    await w.mine(10);
    // A new profile does not know where the XMR should go: the page asks, then sweeps.
    await second.page.getByLabel('Your XMR address').fill(w.takerXmr);
    await second.page.getByRole('button', { name: 'Sweep to this address' }).click();
    await text(second.page, /Sweep sent, waiting for a block/).waitFor({ timeout: 180_000 });
    const sweep = (await pageNote(second.page, ref)).sweepTxid!;
    await w.mine(1);
    await waitFor('the sweep mined', () => isMined(sweep));
    expect(await w.takerWallet.received(sweep)).not.toBeNull();
    expectClean(w, [second]);
  }));

  it('the taker does not return: the daemon claims at T_ff, not before, and nothing is lost (the XMR stays collectable with the recovery file)', scenario(() => w, async () => {
    const c0 = await counters(w.maker, 'solana');
    const payout0 = (await balances(w, 'sol')).makerPayout;
    const tab = track(await openTab({ solKey: who }));
    const { ref, recoveryFile } = await uiLockBuy(tab, w, { market: 'sol', xmr: '0.3', makerPda: w.maker.makerPda, beforeLock: pickWatcher(watcher().solana) });
    registerRecoverySecrets(w, recoveryFile, 'watcher');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    await expectWatched(tab.page, view);
    await tab.close();
    w.watcherNodeB!.mode = 'hide-tx';
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(3);
    const noticed = (await readSwap(w, ref))!;
    await w.sol.warpTo(deadlines(noticed).tCut!);
    await untilState(w, ref, 'FROZEN', 60_000);
    const frozen = (await readSwap(w, ref))!;
    const ff = tFf(frozen)!;
    await w.sol.warpTo(ff - 1n);
    await new Promise((r) => setTimeout(r, 6000));
    expect(await swapState(w, ref)).toBe('FROZEN');
    await w.sol.warpTo(ff);
    await untilState(w, ref, ['DONE', 'closed']);
    expect((await balances(w, 'sol')).makerPayout - payout0).toBe(view.amount - (view.amount * 5n) / 10_000n);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toEqual({ locks: 1, notices: 1, freezes: 1, claims_after_freeze: 1 });
    // The taker, whenever it comes back: the XMR is there to take with the key the claim revealed.
    await w.mine(10);
    const second = track(await openTab({ solKey: who }));
    await resumeFromFile(second, w, recoveryFile);
    await second.page.locator(`a[href="#/swap/${ref}"]`).first().click();
    // A new profile does not know where the XMR should go: the page asks, then sweeps.
    await second.page.getByLabel('Your XMR address').fill(w.takerXmr);
    await second.page.getByRole('button', { name: 'Sweep to this address' }).click();
    await text(second.page, /Sweep sent, waiting for a block/).waitFor({ timeout: 180_000 });
    const sweep = (await pageNote(second.page, ref)).sweepTxid!;
    await w.mine(1);
    await waitFor('the sweep mined', () => isMined(sweep));
    expect(await w.takerWallet.received(sweep)).not.toBeNull();
    expectClean(w, [second]);
  }));
});

describe('the watcher when nothing is wrong, when it is down, and when it is asked by the wrong party', () => {
  it('(c) an honest lock with the tab open: no pause; the swap completes untouched; the service sent nothing, spent nothing, and ends the watch as not needed. (f) meanwhile a stranger\'s watch request for that swap is refused and costs the service nothing', scenario(() => w, async () => {
    const c0 = await counters(w.maker, 'solana');
    const fee0 = await watcher().solBalance();
    const tab = track(await openTab({ solKey: who }));
    const { ref, recoveryFile } = await uiLockBuy(tab, w, { market: 'sol', xmr: '0.25', makerPda: w.maker.makerPda, beforeLock: pickWatcher(watcher().solana) });
    registerRecoverySecrets(w, recoveryFile, 'watcher');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    await expectWatched(tab.page, view);
    const before = (await watchOf(view))!;

    // (f) Someone who is not the locker (it knows the swap, even the right notice key would not help it) asks the service to watch.
    const client = new WatcherClient(watcher().url);
    const strangerSecret = fill(77);
    const request = { chain: 'solana' as const, swapRef: view.swapRef, noticeKey: noticeKey(view, strangerSecret), watcherSolanaKey: watcher().solana, lockerEncSecret: strangerSecret, deployment: watchDeployment({ programId: w.sol.client.programId }), issuedAt: await w.sol.now() };
    await expect(client.register(request)).rejects.toMatchObject({ status: 403 });
    const raw = await fetch(`${watcher().url}/watch/v1/swaps`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ v: 2, chain: 'solana', swap_ref: hex(view.swapRef), deployment: request.deployment, issued_at: Number(request.issuedAt), notice_key: Buffer.from(fill(9)).toString('base64') }) });
    expect(raw.status).toBeGreaterThanOrEqual(400);
    // A swap that does not name this watcher at all: nothing to watch.
    const sdk = new SdkTaker(w);
    const other = await sdk.open('usdc_sol', 0, XMR / 4n);
    const otherView = (await readSwap(w, other.ref))!;
    await expect(client.register({ ...request, swapRef: otherView.swapRef, noticeKey: noticeKey(otherView, other.keys.encSecret), lockerEncSecret: other.keys.encSecret })).rejects.toMatchObject({ status: 404 });
    expect(await watcher().watch(hex(otherView.swapRef))).toBeNull();
    // The watch on file is the locker's, unchanged; the fee balance is untouched.
    expect(await watchOf(view)).toMatchObject({ status: 'watching', watching_until: before.watching_until });
    expect(await watcher().solBalance()).toBe(fee0);

    // (c) The swap runs its ordinary course.
    await untilState(w, ref, 'NOTICED');
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(2);
    const noticed = (await readSwap(w, ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
    await untilState(w, ref, ['DONE', 'closed']);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toMatchObject({ completed: 1 });
    expect(counterDelta(c0, await counters(w.maker, 'solana'))['freezes']).toBeUndefined();
    const ended = await waitFor('the service to end the watch', async () => {
      const x = await watchOf(view);
      return x && x.status !== 'watching' ? x : null;
    }, { timeoutMs: 60_000, context: () => watchOf(view) });
    expect(ended).toMatchObject({ status: 'not_needed', freeze_transactions: [] });
    expect(await watcher().solBalance()).toBe(fee0);
    // The service's own status command agrees and reports itself healthy.
    const status = await waitFor('the service\'s status command to report it healthy', async () => {
      const x = await watcher().cliStatus();
      return x.code === 0 ? x : null;
    }, { timeoutMs: 60_000, intervalMs: 2000, context: () => watcher().cliStatus() });
    expect(status.out.running).toBe(true);
    expect(status.out.health.ok).toBe(true);
    // The other swap is wound up.
    await untilPhase(w, other.ref, 'xmr_relayed');
    await sdk.refund(other);
    await w.mine(12);
    await tab.page.goto(w.ui.url);
    expectClean(w, [tab]);
  }));

  it('(d) the service is down: chosen at review, the page says the watcher cannot be reached; after a lock that names it the page never shows the watched safe-to-close state, the red banner stays, and the swap completes with the tab as its own watcher', scenario(() => w, async () => {
    const tab = track(await openTab({ solKey: who }));
    const { page } = tab;
    // Down before the review page asks it for its key.
    await watcher().kill();
    await openOffer(tab, w, 'sol', 'buy', w.maker.makerPda);
    await page.getByLabel('XMR to buy').fill('0.25');
    await page.getByLabel('Your XMR address').fill(w.takerXmr);
    const option = page.getByTestId('watcher-option');
    await option.getByText('My own watcher').click();
    await waitFor('the page to say the watcher did not answer', async () => /unreachable|did not answer|cannot be reached|not reachable|502|failed/i.test(await option.innerText()), { timeoutMs: 60_000, context: () => option.innerText() });
    console.log(`[watcher] option with the service down:\n${await option.innerText()}`);
    expect(await option.getByTitle(watcher().solana).count()).toBe(0);

    // Up for the review, down again the moment the lock is confirmed: the swap names it, and it never acknowledges.
    await watcher().start();
    const { ref, recoveryFile } = await uiLockBuy(tab, w, { market: 'sol', xmr: '0.25', makerPda: w.maker.makerPda, beforeLock: pickWatcher(watcher().solana), beforeConfirm: () => watcher().kill() });
    registerRecoverySecrets(w, recoveryFile, 'watcher');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    expect(view.watcherAddress).toBe(watcher().solana);
    await text(page, 'The watcher did not acknowledge this swap').waitFor({ timeout: 90_000 });
    expect(await page.getByTestId('watched-banner').count()).toBe(0);
    await page.getByTestId('risk-banner').waitFor();
    await untilState(w, ref, 'NOTICED');
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(2);
    // Still not watched, still at risk, until the tab itself has set ready.
    expect(await page.getByTestId('watched-banner').count()).toBe(0);
    expect(await text(page, 'Watcher acknowledged').count()).toBe(0);
    const noticed = (await readSwap(w, ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
    await untilState(w, ref, ['READY', 'DONE', 'closed']);
    await page.getByTestId('safe-banner').waitFor({ timeout: 60_000 });
    expect(await page.getByTestId('watched-banner').count()).toBe(0);
    await untilState(w, ref, ['DONE', 'closed']);
    await watcher().start();
    expect(await watcher().watch(hex(view.swapRef))).toBeNull();
    await w.mine(12);
    await page.goto(w.ui.url);
    expect(tab.errors.filter((e) => !/watch|502/i.test(e))).toEqual([]);
    expect(w.leakedSecrets()).toEqual([]);
  }));

  it('(e) Z-4: an offer with no freeze window offers no watcher in the page, and a lock that names one is refused as WatcherNotAllowed before anything is sent; nothing opens', scenario(() => w, async () => {
    const tab = track(await openTab({ solKey: who }));
    await openOffer(tab, w, 'usdc_sol', 'buy', w.maker.makerPda);
    await tab.page.getByLabel('XMR to buy').fill('0.25');
    expect(await tab.page.getByTestId('watcher-option').count()).toBe(0);
    const taker = new SdkTaker(w);
    const open0 = (await w.sol.client.getCaps(1)).openValue;
    await expect(taker.open('usdc_sol', 0, XMR / 4n, { watcher: watcher().solana })).rejects.toThrow(/WatcherNotAllowed/);
    expect((await w.sol.client.getCaps(1)).openValue).toBe(open0);
    expectClean(w, [tab]);
  }));
});

describe('on Ethereum, with the real daemon as the maker', () => {
  const lockWatched = async (xmr: string): Promise<{ tab: TakerTab; ref: string; recoveryFile: string; view: SwapView }> => {
    const tab = track(await openTab({ solKey: who, ethKey: ethWho, eth: w.eth }));
    const { ref, recoveryFile } = await uiLockBuy(tab, w, { market: 'eth' as Market, xmr, beforeLock: pickWatcher(watcher().ethereum) });
    registerRecoverySecrets(w, recoveryFile, 'watcher');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    expect(view.watcherAddress?.toLowerCase()).toBe(watcher().ethereum.toLowerCase());
    await untilState(w, ref, ['ACTIVE', 'NOTICED']);
    await expectWatched(tab.page, view);
    return { tab, ref, recoveryFile, view };
  };

  it('(c) a watched ETH purchase with an honest lock completes untouched; the service ends the watch as not needed and spent no ETH', scenario(() => w, async () => {
    const eth = w.eth!;
    const c0 = await counters(w.maker, 'ethereum');
    const fee0 = await eth.balance(watcher().ethereum);
    const { tab, ref, view } = await lockWatched('0.25');
    await untilState(w, ref, 'NOTICED');
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(2);
    const noticed = (await readSwap(w, ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
    await untilState(w, ref, 'DONE');
    expect(counterDelta(c0, await counters(w.maker, 'ethereum'))).toEqual({ locks: 1, approvals: 1, notices: 1, readies: 1, completed: 1 });
    const ended = await waitFor('the service to end the watch', async () => {
      const x = await watchOf(view);
      return x && x.status !== 'watching' ? x : null;
    }, { timeoutMs: 90_000, context: () => watchOf(view) });
    expect(ended).toMatchObject({ status: 'not_needed', freeze_transactions: [] });
    expect(await eth.balance(watcher().ethereum)).toBe(fee0);
    await w.mine(12);
    await tab.page.goto(w.ui.url);
    expectClean(w, [tab]);
  }));

  it('(a) the lock cannot be confirmed by the watcher or, later, by the taker\'s page (their second Monero node hides it); the tab is closed; the service pauses the swap at the cutoff with its Ethereum key; the daemon cannot claim at its claim delay; the taker returns inside the pause and the new tab refunds; the daemon takes its XMR back; the deposit is held and then dealt with by the offer\'s policy', scenario(() => w, async () => {
    const eth = w.eth!;
    const c0 = await counters(w.maker, 'ethereum');
    const fee0 = await eth.balance(watcher().ethereum);
    const inventory0 = await w.maker.wallet.balance().catch(() => null);
    const { tab, ref, recoveryFile, view } = await lockWatched('0.4');
    await tab.close();
    w.watcherNodeB!.mode = 'hide-tx';
    w.uiNodeB.mode = 'hide-tx';
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(3);
    const noticed = (await readSwap(w, ref))!;
    const d = deadlines(noticed);
    await eth.advanceTo(d.tCut! - 30n);
    await new Promise((r) => setTimeout(r, 5000));
    expect(await swapState(w, ref)).toBe('NOTICED');
    await eth.advanceTo(d.tCut! + 5n);
    await untilState(w, ref, 'FROZEN', 90_000);
    const frozen = (await readSwap(w, ref))!;
    // In time (M = 1,800 s on Ethereum), for the price of one transaction's gas.
    expect(frozen.tFreeze! <= d.tCo! - 1800n).toBe(true);
    const spent = fee0 - (await eth.balance(watcher().ethereum));
    expect(spent > 0n && spent < 10n ** 16n).toBe(true);
    const watch = await waitFor('the service to record its freeze', async () => {
      const x = await watchOf(view);
      return x?.status === 'frozen' ? x : null;
    }, { timeoutMs: 60_000, context: () => watchOf(view) });
    expect(watch.freeze_transactions).toHaveLength(1);
    const ff = tFf(frozen)!;
    expect(ff).toBe(frozen.tFreeze! + DAY);

    // Past the daemon's claim delay: it does not (and could not) claim.
    await eth.advanceTo(d.tCo! + 3600n);
    await new Promise((r) => setTimeout(r, 6000));
    expect(await swapState(w, ref)).toBe('FROZEN');
    // The taker returns with the recovery file. Its nodes do not confirm the lock either, so the tab refunds inside the pause.
    const taker0 = await eth.balance(ethWho.address);
    const second = track(await openTab({ solKey: who, ethKey: ethWho, eth }));
    await resumeFromFile(second, w, recoveryFile);
    await untilState(w, ref, 'HOLD', 180_000, async () => {
      // The page refunds at the latest safe moment of the pause when it cannot see the lock at all; walk the clock there.
      const now = await eth.now();
      if (now < ff - 1900n) await eth.advanceTo(now + 3600n > ff - 1900n ? ff - 1900n : now + 3600n);
    });
    await connect(second.page, 'ethereum');
    await second.page.locator(`a[href="#/swap/${ref}"]`).first().click();
    await text(second.page, 'This tab refunded by itself').waitFor({ timeout: 60_000 });
    expect(await second.page.getByTestId('swap-page').innerText()).toMatch(/The swap was paused, and when this tab checked the lock itself it did not check out, so the tab refunded inside the pause/);
    expect(second.eth!.signed).toBe(0);
    // The payment came back less the deposit (the refund is the session key's transaction).
    expect((await eth.balance(ethWho.address)) - taker0).toBe(view.amount - view.deposit);
    const held = (await readSwap(w, ref))!;
    expect(held.depositState).toBe(DEPOSIT_STATE.HELD);
    // The daemon takes its XMR back with the share the refund revealed.
    w.watcherNodeB!.mode = 'honest';
    w.uiNodeB.mode = 'honest';
    await w.mine(10);
    await waitFor('the daemon to recover its XMR', async () => (await w.maker.swapDetail(ref)).sweep_txid, { timeoutMs: 180_000, context: () => w.maker.swapDetail(ref) });
    await w.mine(1);
    const delta = counterDelta(c0, await counters(w.maker, 'ethereum'));
    expect(delta).toMatchObject({ locks: 1, approvals: 1, notices: 1, freezes: 1, refunds_after_freeze: 1 });
    expect(delta['completed']).toBeUndefined();
    void inventory0;
    expectClean(w, [second]);
  }));
});

describe('the console against the live daemon: the freeze window is an offer setting', () => {
  it('the maker sets a freeze window on its USDC offer in the console and saves; the published offer carries the window without a restart and the cost of a window is explained; the freezes route lists the pauses of this file', scenario(() => w, async () => {
    expect((await new SdkTaker(w).offer(w.maker, 'usdc_sol', 0)).wZ).toBe(0);
    const cp = await consolePage(consoleTab, w.maker, 'config');
    await cp.getByRole('button', { name: /^Edit USDC.*sell/i }).first().click();
    const field = cp.getByLabel(/^Freeze window/).first();
    await field.fill('48');
    await field.blur();
    // What a window costs the maker, in this offer's own figures, before saving: a claim delay of 1.5 h becomes 49.5 h.
    const worst = await cp.getByTestId('freeze-worst').first().innerText();
    expect(worst).toMatch(/Worst case with this offer’s deadlines: your XMR stays locked for .+ after your lock notice before you may claim/);
    expect(worst).toMatch(/33 times longer/);
    await cp.getByRole('button', { name: 'Validate and save' }).click();
    await waitFor('the window on the published offer', async () => (await w.sol.client.getOffer(w.maker.makerPda, 1, 0))?.wZ === 48 * 3600, { timeoutMs: 90_000, context: async () => ({ wZ: (await w.sol.client.getOffer(w.maker.makerPda, 1, 0))?.wZ, page: await cp.locator('main').innerText() }) });
    expect(w.maker.starts).toBe(1);
    // What the daemon recorded of the pauses above.
    const f = await w.maker.api<{ freezes: { ref: string; chain: string; frozen_by: string }[]; counters: { chain: string; freezes: number; refunds_after_freeze: number; claims_after_freeze: number }[] }>('GET', '/api/freezes');
    expect(f.freezes.length).toBeGreaterThanOrEqual(3);
    expect(f.freezes.every((x) => x.frozen_by === 'taker_side')).toBe(true);
    expect(f.counters.find((c) => c.chain === 'solana')).toMatchObject({ freezes: 2, claims_after_freeze: 1 });
    expect(f.counters.find((c) => c.chain === 'ethereum')).toMatchObject({ freezes: 1, refunds_after_freeze: 1 });
    expectClean(w);
  }));
});
