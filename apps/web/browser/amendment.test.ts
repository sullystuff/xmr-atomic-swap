// Amendment 1 in the browser, against svm-rpc with the real program and real XMR on regtest:
// a sell paid to a fresh payout address; a buy with a watcher where the tab is closed, a false
// notice is paused and the reopened tab refunds inside the pause; a pause from the user's own tab
// that is lifted when the lock turns out good; a swap resumed in a fresh browser profile from the
// wallet-derived key alone; and a lock refused at the protocol's cap.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COUNTER, SWAP_STATE } from '@xmrswap/protocol';
import { ata, deadlinesOf, hex, readRecoveryFileWithPayouts, recoveryPayout, seedSigner } from '@xmrswap/sdk';
import type { Browser, Page } from 'playwright-core';
import { connectWallet, injectWallet, launch, saveRecoveryFile, shots, watchErrors } from './driver.js';
import { SOL, type Stack, XMR, startStack } from './stack.js';
import * as xmr from './xmr.js';

let w: Stack;
let browser: Browser;
const DAY = 86_400;

beforeAll(async () => {
  // One maker whose offers allow a 24-hour pause, selling XMR for SOL and buying it for USDC.
  w = await startStack([{ price: (150n * SOL) / 100n, buys: true, terms: { wZ: DAY } }]);
  await xmr.funded();
  browser = await launch();
});
afterAll(async () => {
  await browser?.close();
  await w?.stop();
});
beforeEach(async () => {
  for (const m of w.makers) {
    await m.refresh();
    await m.refresh(1, 1, 150_000_000n);
  }
});

const refOf = (page: Page) => decodeURIComponent(new URL(page.url()).hash.split('/').pop()!);
const confirmAndLock = async (page: Page, name: RegExp) => {
  await page.getByTestId('lock-button').click();
  const confirm = page.getByTestId('confirm-lock');
  await confirm.getByRole('checkbox').check();
  await confirm.getByRole('button', { name }).click();
};
const usdcOf = async (owner: string) => {
  const r = await w.svm.call<{ value: { amount: string } } | null>('getTokenAccountBalance', [ata(owner, w.usdc).toBase58()]).catch(() => null);
  return r ? BigInt(r.value.amount) : null;
};

describe('selling XMR to a fresh payout address (11.2)', () => {
  it('the USDC is paid to an address that held nothing, its token account created by the session key at the claim', async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, w.taker);
    const page = await context.newPage();
    const errors = watchErrors(page);
    const fresh = seedSigner(new Uint8Array(32).fill(123)).publicKey;
    expect(await w.balance(fresh)).toBe(0n);
    expect(await usdcOf(fresh)).toBeNull();
    const takerBefore = (await usdcOf(w.taker.publicKey))!;

    await page.goto(w.url);
    await connectWallet(page);
    await page.getByRole('group', { name: 'Direction' }).getByRole('button', { name: 'Sell XMR' }).click();
    await page.getByRole('button', { name: 'USDC · Solana' }).click();
    await page.getByTestId('offer').getByRole('link', { name: 'Sell XMR' }).click();
    await page.getByLabel('XMR to sell').fill('0.25');
    await page.getByLabel('Your XMR refund address').fill(await xmr.walletAddress());
    await page.getByLabel('Pay the USDC to another address (optional)').fill(fresh);
    // The address is read from the chain before the take: it has no USDC account, and the page says who pays for one.
    await page.getByText('This address has no USDC account yet').first().waitFor();
    expect(await page.getByTestId('payout').innerText()).toMatch(/whoever sends the claim pays for it: 0\.\d+ SOL of account rent/);
    expect(await page.getByTestId('paid-to').innerText()).toContain(fresh.slice(0, 8));
    // No protocol fee on a fresh deployment: what the page shows is the whole amount.
    expect(await page.getByTestId('you-receive').innerText()).toBe('37.50 USDC');
    expect(await page.getByTestId('protocol-fee').innerText()).toMatch(/^None during the beta\./);
    // The maker can pause this offer: said before the take.
    await page.getByText('This maker can pause the swap for up to 1 d').first().waitFor();
    // The payout is written into the recovery file before the take: this is the file the user saves.
    const recoveryFile = await saveRecoveryFile(page);
    await shots(page, 'payout-field');
    await confirmAndLock(page, /^Post deposit/);
    await page.getByTestId('swap-page').waitFor();
    const ref = refOf(page);
    expect((await w.client.getSwap(ref))!.payoutAddress).toBe(fresh);
    expect(await page.getByTestId('bound-payout').innerText()).toMatch(/USDC is paid to[\s\S]*this was fixed when the offer was taken and cannot change\./);
    // The file saved before the take records this swap's payout under the reference the swap then got on-chain.
    const view = (await w.client.getSwap(ref))!;
    expect(recoveryPayout(readRecoveryFileWithPayouts(recoveryFile), view.swapRef)).toBe(fresh);
    expect(readRecoveryFileWithPayouts(recoveryFile).payouts).toEqual({ [hex(view.swapRef)]: fresh });
    expect(await page.getByTestId('payout-in-file').innerText()).toMatch(/Your recovery file records the same address\./);
    // A fresh profile, resumed from that file: it shows where the proceeds go and that the file says the same.
    const context2 = await browser.newContext({ acceptDownloads: true });
    await injectWallet(context2, w.taker);
    const page2 = await context2.newPage();
    const errors2 = watchErrors(page2);
    await page2.goto(`${w.url}/#/activity`);
    await page2.getByRole('button', { name: 'I already have one' }).click();
    await page2.locator('input[type=file]').setInputFiles({ name: 'xmrswap-recovery.json', mimeType: 'application/json', buffer: Buffer.from(recoveryFile) });
    await page2.locator(`a[href="#/swap/${ref}"]`).first().click();
    expect(await page2.getByTestId('bound-payout').innerText()).toMatch(/USDC is paid to[\s\S]*Your recovery file records the same address\./);
    expect(await page2.getByTestId('bound-payout').locator('[title]').first().getAttribute('title')).toBe(fresh);
    await shots(page2, 'payout-resumed');
    expect(errors2).toEqual([]);
    await context2.close();

    expect(await w.stepMakers()).toEqual(['1: funded']);
    const pay = page.getByTestId('pay-xmr');
    await pay.waitFor({ timeout: 60_000 });
    await xmr.pay((await pay.locator('code').first().getAttribute('title'))!, XMR / 4n);
    await expect.poll(async () => (await w.client.getSwap(ref))!.state, { timeout: 60_000 }).toBe(SWAP_STATE.NOTICED);
    await xmr.settle(2);
    await w.warpTo(deadlinesOf('solana', (await w.client.getSwap(ref))!).tReadyMin!);
    expect(await w.stepMakers()).toEqual(['1: set_ready']);
    await expect.poll(async () => (await w.client.getSwap(ref))?.state ?? SWAP_STATE.DONE, { timeout: 60_000 }).toBe(SWAP_STATE.DONE);

    // Exactly what was shown (37.50 USDC, no fee), with the deposit, is in the fresh address's new account; the taking wallet only got its deposit debited.
    expect((await w.client.getSwap(ref))?.feeBps ?? 0).toBe(0);
    await expect.poll(() => usdcOf(fresh), { timeout: 30_000 }).toBe(37_500_000n + 375_000n);
    expect(await page.locator('#sold-outcome').innerText()).toMatch(/37\.50 USDC and your deposit were paid to the payout address/);
    expect(await page.locator('#sold-outcome').innerText()).not.toMatch(/fee/i);
    expect((await usdcOf(w.taker.publicKey))!).toBe(takerBefore - 375_000n);
    expect(await w.balance(fresh)).toBe(0n);
    // One wallet signature in all: the take. The claim and the account creation were the session key's.
    expect(wallet.signed).toBe(1);
    expect((await w.makers[0]!.record()).counters[COUNTER.completed]).toBeGreaterThanOrEqual(1);
    expect(errors).toEqual([]);
    await context.close();
  });

  it('BUG-5: proceeds parked for a payout address that could not receive are delivered from the page, to that address, with one wallet signature', async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, w.taker);
    const page = await context.newPage();
    const errors = watchErrors(page);
    // A payout address whose USDC account is frozen when the claim pays: the proceeds get parked for it.
    const payout = seedSigner(new Uint8Array(32).fill(124)).publicKey;
    const account = await w.svm.mintTo(w.usdc, payout, 1n);
    await w.svm.setTokenAccountFrozen(account, true);
    const takerBefore = (await usdcOf(w.taker.publicKey))!;

    await page.goto(w.url);
    await connectWallet(page);
    await page.getByRole('group', { name: 'Direction' }).getByRole('button', { name: 'Sell XMR' }).click();
    await page.getByRole('button', { name: 'USDC · Solana' }).click();
    await page.getByTestId('offer').getByRole('link', { name: 'Sell XMR' }).click();
    await page.getByLabel('XMR to sell').fill('0.25');
    await page.getByLabel('Your XMR refund address').fill(await xmr.walletAddress());
    await page.getByLabel('Pay the USDC to another address (optional)').fill(payout);
    await expect.poll(() => page.getByTestId('paid-to').innerText()).toContain(payout.slice(0, 8));
    await saveRecoveryFile(page);
    // The address may pass its on-chain check only after the file was saved: the payout is then written into the
    // file afterwards, and the page asks for the updated file before it enables the take.
    await expect.poll(async () => (await page.locator('#backup-stale').count()) > 0 || !(await page.getByTestId('lock-button').isDisabled()), { timeout: 30_000 }).toBe(true);
    if ((await page.locator('#backup-stale').count()) > 0) {
      expect(await page.getByTestId('lock-button').isDisabled()).toBe(true);
      await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download updated recovery file' }).click()]);
      await page.getByRole('checkbox', { name: /I saved the recovery file/ }).click();
      await page.locator('[data-testid="backup"][data-state="saved"]').waitFor();
    }
    await confirmAndLock(page, /^Post deposit/);
    await page.getByTestId('swap-page').waitFor();
    const ref = refOf(page);
    const view = (await w.client.getSwap(ref))!;
    // What the claim pays, from the fee this swap opened with (none here).
    const proceeds = view.amount - (view.amount * BigInt(view.feeBps)) / 10_000n + view.deposit;
    expect(view.feeBps).toBe(0);

    expect(await w.stepMakers()).toEqual(['1: funded']);
    const pay = page.getByTestId('pay-xmr');
    await pay.waitFor({ timeout: 60_000 });
    await xmr.pay((await pay.locator('code').first().getAttribute('title'))!, XMR / 4n);
    await expect.poll(async () => (await w.client.getSwap(ref))!.state, { timeout: 60_000 }).toBe(SWAP_STATE.NOTICED);
    await xmr.settle(2);
    await w.warpTo(deadlinesOf('solana', (await w.client.getSwap(ref))!).tReadyMin!);
    expect(await w.stepMakers()).toEqual(['1: set_ready']);
    // The claim goes through; the payout address cannot be paid, so the whole of it is parked.
    await expect.poll(async () => (await w.client.getSwap(ref))?.owedTaker ?? 0n, { timeout: 60_000 }).toBe(proceeds);
    await page.getByText('The proceeds are parked for the payout address').first().waitFor({ timeout: 60_000 });
    // The page says where the money is for this swap: parked, not delivered, and not in the wallet.
    const outcome = page.locator('#sold-outcome');
    expect(await outcome.innerText()).toMatch(/Sold, but the proceeds are not delivered yet[\s\S]*37\.8\d* USDC is parked for the payout address[\s\S]*It is not in that address yet, and it is not in your wallet\./);
    expect(await page.getByTestId('swap-page').innerText()).not.toMatch(/are in your wallet/);
    await shots(page, 'payout-parked');
    expect(await usdcOf(payout)).toBe(1n);

    // The account can receive again. One click, one wallet signature, and the money is in the payout address: not in the wallet that signed.
    await w.svm.setTokenAccountFrozen(account, false);
    const prompts = wallet.signed;
    await page.getByRole('button', { name: 'Deliver to the payout address' }).click();
    await expect.poll(() => usdcOf(payout), { timeout: 45_000 }).toBe(1n + proceeds);
    expect(wallet.signed).toBe(prompts + 1);
    expect((await usdcOf(w.taker.publicKey))!).toBe(takerBefore - view.deposit);
    await expect.poll(() => outcome.innerText(), { timeout: 30_000 }).toMatch(/Complete: paid to the payout address[\s\S]*were paid to the payout address[\s\S]*not to the wallet that took the offer/);
    expect(await page.locator('#step-failed').count()).toBe(0);
    expect(await page.getByTestId('swap-page').innerText()).not.toMatch(/Unauthorized|retries in a few seconds|are in your wallet/);
    expect(errors).toEqual([]);
    await context.close();
  });
});

describe('buying XMR with a watcher (11.6)', () => {
  it('the watcher acknowledges, the tab is closed, a false notice is paused, and the reopened tab refunds inside the pause', async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, w.taker);
    const page = await context.newPage();
    const errors = watchErrors(page);
    const maker = w.makers[0]!;

    await page.goto(w.url);
    await connectWallet(page);
    await page.getByTestId('offer').getByRole('link', { name: 'Buy XMR' }).click();
    await page.getByLabel('XMR to buy').fill('0.4');
    await page.getByLabel('Your XMR address').fill(await xmr.walletAddress());
    // The offer's pause window is shown before locking, with what a pause really adds on it.
    const option = page.getByTestId('watcher-option');
    expect(await option.innerText()).toMatch(/Without a watcher this tab must be back within 55 min of the maker's notice\. A pause adds between 23 h and 23 h 21 min/);
    await option.getByText("This site's watcher").click();
    await page.getByText('The watcher sees which swap you are in, its amount, its timing and the Monero transaction that pays you. It cannot move funds. It can fail.').waitFor();
    await option.getByTitle(w.watcher.key.publicKey).waitFor();
    const recoveryFile = await saveRecoveryFile(page);
    await shots(page, 'watcher-option');
    await confirmAndLock(page, /^Lock /);
    await page.getByTestId('swap-page').waitFor();
    const ref = refOf(page);
    expect((await w.client.getSwap(ref))!.watcherAddress).toBe(w.watcher.key.publicKey);

    // "Watcher acknowledged" appears only after the signed acknowledgement verified; then the red banner gives way to the qualified state.
    await page.getByText('Watcher acknowledged').first().waitFor({ timeout: 30_000 });
    expect([...w.watcher.watched.keys()]).toEqual([ref]);
    const watched = page.getByTestId('watched-banner');
    await watched.waitFor();
    expect(await watched.innerText()).toMatch(/Safe to close, with a watcher/);
    expect(await page.getByTestId('watched-text').innerText()).toMatch(/A watcher will pause this swap if the lock does not check out\. If it does, come back before .+ to refund; coming back late, or a watcher that fails, can still cost you your payment\. A refund after a pause can cost the deposit of 0\.006 SOL\./);
    expect(await page.getByTestId('risk-banner').count()).toBe(0);
    expect(await page.getByTestId('safe-banner').count()).toBe(0);
    await shots(page, 'watched-safe-to-close');
    expect(errors).toEqual([]);

    // ---- the tab is closed for good
    await context.close();

    // ---- the maker announces a lock that pays too little; at the cutoff the watcher pauses the swap
    maker.shortBy = XMR / 10n;
    await w.stepMakers();
    maker.shortBy = 0n;
    await xmr.settle(2);
    const noticed = (await w.client.getSwap(ref))!;
    const d = deadlinesOf('solana', noticed);
    await w.warpTo(d.tCut! - 1n);
    expect(await w.watcher.step()).toEqual([]);
    await w.warpTo(d.tCut!);
    expect(await w.watcher.step()).toEqual([`watcher: froze ${ref.slice(0, 6)} (lock-not-confirmed)`]);
    const frozen = (await w.client.getSwap(ref))!;
    expect(frozen.state).toBe(SWAP_STATE.FROZEN);
    expect((await maker.record()).counters[COUNTER.freezes]).toBeGreaterThanOrEqual(1);

    // ---- hours later, long past the moment the maker could otherwise have taken the payment
    await w.warpTo(d.tCo! + 4n * 3600n);
    expect((await w.client.getSwap(ref))!.state).toBe(SWAP_STATE.FROZEN);

    // ---- a new tab, from the recovery file: it checks the lock itself and refunds inside the pause
    const context2 = await browser.newContext({ acceptDownloads: true });
    const wallet2 = await injectWallet(context2, w.taker);
    const page2 = await context2.newPage();
    const errors2 = watchErrors(page2);
    await page2.goto(`${w.url}/#/activity`);
    await page2.getByRole('button', { name: 'I already have one' }).click();
    await page2.locator('input[type=file]').setInputFiles({ name: 'xmrswap-recovery.json', mimeType: 'application/json', buffer: Buffer.from(recoveryFile) });
    await expect.poll(async () => (await w.client.getSwap(ref))!.state, { timeout: 60_000 }).toBe(SWAP_STATE.HOLD);
    await page2.locator(`a[href="#/swap/${ref}"]`).first().click();
    await page2.getByText('This tab refunded by itself').first().waitFor();
    expect(await page2.getByTestId('swap-page').innerText()).toMatch(/The swap was paused, and when this tab checked the lock itself it did not check out, so the tab refunded inside the pause/);
    expect((await maker.record()).counters[COUNTER.refunds_after_freeze]).toBeGreaterThanOrEqual(1);
    expect(wallet.signed).toBe(1);
    expect(wallet2.signed).toBe(0);
    expect(errors2).toEqual([]);
    await context2.close();
  });

  it('the user pauses from their own tab; the paused state is shown; a lock that turns out good lifts the pause', async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, w.taker);
    const page = await context.newPage();
    const errors = watchErrors(page);
    await page.goto(w.url);
    await connectWallet(page);
    await page.getByTestId('offer').getByRole('link', { name: 'Buy XMR' }).click();
    await page.getByLabel('XMR to buy').fill('0.4');
    await page.getByLabel('Your XMR address').fill(await xmr.walletAddress());
    await page.getByTestId('watcher-option').getByText("This site's watcher").click();
    await page.getByTestId('watcher-option').getByTitle(w.watcher.key.publicKey).waitFor();
    await saveRecoveryFile(page);
    await confirmAndLock(page, /^Lock /);
    await page.getByTestId('swap-page').waitFor();
    const ref = refOf(page);

    // An honest lock, one block deep (the swap needs two): valid, but not confirmed yet.
    await w.stepMakers();
    await page.getByText(/of 2 confirmations on every node/).first().waitFor({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Pause this swap' }).click();
    await expect.poll(async () => (await w.client.getSwap(ref))!.state, { timeout: 60_000 }).toBe(SWAP_STATE.FROZEN);
    const panel = page.getByTestId('frozen');
    await panel.waitFor();
    expect(await panel.innerText()).toMatch(/This swap is paused/);
    expect(await panel.innerText()).toMatch(/Paused by this tab, at your request/);
    expect(await panel.innerText()).toMatch(/Two ways forward/);
    await panel.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 120));
    await shots(page, 'frozen');
    // Paused by the session key: the wallet was not asked.
    expect(wallet.signed).toBe(1);

    // The second block arrives: the tab checks the lock itself and sets ready, which lifts the pause.
    await xmr.settle(1);
    await w.warpTo(deadlinesOf('solana', (await w.client.getSwap(ref))!).tReadyMin!);
    await expect.poll(async () => (await w.client.getSwap(ref))!.state, { timeout: 60_000 }).toBe(SWAP_STATE.READY);
    await page.getByText('The pause was lifted: the lock is good').first().waitFor();
    await page.getByTestId('safe-banner').waitFor();
    expect(await w.stepMakers()).toEqual(['1: claimed']);
    expect(wallet.signed).toBe(1);
    expect(errors).toEqual([]);
    await context.close();
  });
});

describe('the wallet-derived key (11.3)', () => {
  it('a swap opened with the wallet key is resumed in a fresh browser profile from the wallet alone', async () => {
    // A wallet of its own: the key is proved against every swap a wallet has on-chain, and the shared
    // test wallet has swaps that were opened with recovery files (for which the mode is, rightly, refused).
    const alice = seedSigner(new Uint8Array(32).fill(99));
    await w.svm.airdrop(alice.publicKey, 10n * SOL);
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, alice);
    const page = await context.newPage();
    const errors = watchErrors(page);
    await page.goto(w.url);
    await connectWallet(page);
    await page.getByTestId('offer').getByRole('link', { name: 'Buy XMR' }).click();
    await page.getByLabel('XMR to buy').fill('0.3');
    await page.getByLabel('Your XMR address').fill(await xmr.walletAddress());
    expect(await page.getByTestId('lock-button').isDisabled()).toBe(true);

    // The separate, opt-in choice, with its three warnings and a box to tick before anything is signed.
    await page.getByText('Another way: use my wallet key (advanced, off by default)').click();
    const choice = page.getByTestId('wallet-key');
    const warnings = await choice.getByTestId('wallet-key-warnings').getByRole('listitem').allInnerTexts();
    expect(warnings).toEqual([
      'Anyone who obtains this signature, for example a phishing site that asks you to sign the same message, can take XMR you have not yet collected and act on your open swaps.',
      'If you lose this wallet you lose access to those swaps unless you also export a recovery file.',
      'Only sign this message on immortalswap.io.',
    ]);
    // A copy on this computer (127.0.0.1): available with no extra warning, and the fixed name is explained.
    expect(await page.locator('#wallet-key-site').count()).toBe(0);
    expect(await page.locator('#wallet-key-loopback').innerText()).toMatch(/This copy runs on your own computer\. The message your wallet shows still names immortalswap\.io/);
    await shots(page, 'wallet-key-choice');
    expect(wallet.messages).toBe(0);
    await choice.getByRole('checkbox').check();
    await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).click();
    await page.locator('[data-testid="backup"][data-state="saved"]').waitFor();
    // A wallet that is new here signs twice, and the two signatures must be identical.
    expect(wallet.messages).toBe(2);
    // The signed message names the project's site, whatever host served the page.
    for (const t of wallet.texts) expect(t.split('\n')[0]).toBe('Sign this only on immortalswap.io to unlock your XMR swap keys.');
    await expect.poll(() => page.getByTestId('lock-button').isDisabled()).toBe(false);
    await confirmAndLock(page, /^Lock /);
    await page.getByTestId('swap-page').waitFor();
    const ref = refOf(page);
    expect(errors).toEqual([]);
    await context.close();

    // The maker locks real XMR while no tab is open.
    await w.stepMakers();
    await xmr.settle(1);
    await w.warpTo(deadlinesOf('solana', (await w.client.getSwap(ref))!).tReadyMin! + 30n);
    expect((await w.client.getSwap(ref))!.state).toBe(SWAP_STATE.NOTICED);

    // The shared test wallet has swaps opened with recovery files: for it the mode is refused, in plain words.
    const context3 = await browser.newContext({ acceptDownloads: true });
    const wallet3 = await injectWallet(context3, w.taker);
    const page3 = await context3.newPage();
    await page3.goto(`${w.url}/#/activity`);
    await connectWallet(page3);
    await page3.getByText('Another way: use my wallet key (advanced, off by default)').click();
    await page3.getByTestId('wallet-key').getByRole('checkbox').check();
    await page3.getByTestId('wallet-key').getByRole('button', { name: 'Sign with my wallet to unlock' }).click();
    await page3.getByText('The wallet key was not set up').first().waitFor();
    expect(await page3.getByTestId('wallet-key').getByRole('alert').innerText()).toMatch(/does not produce the keys of the swaps this wallet already has on-chain[\s\S]*load the recovery file to resume them/);
    expect(wallet3.messages).toBe(1);
    await context3.close();

    // A fresh profile: no file, no storage. The wallet signs once and the key is proved against the swaps found on-chain.
    const context2 = await browser.newContext({ acceptDownloads: true });
    const wallet2 = await injectWallet(context2, alice);
    const page2 = await context2.newPage();
    const errors2 = watchErrors(page2);
    await page2.goto(`${w.url}/#/activity`);
    await connectWallet(page2);
    await page2.getByText('Another way: use my wallet key (advanced, off by default)').click();
    const choice2 = page2.getByTestId('wallet-key');
    await choice2.getByRole('checkbox').check();
    await choice2.getByRole('button', { name: 'Sign with my wallet to unlock' }).click();
    await expect.poll(async () => (await w.client.getSwap(ref))!.state, { timeout: 60_000 }).toBe(SWAP_STATE.READY);
    expect(wallet2.messages).toBe(1);
    expect(wallet2.signed).toBe(0);
    await page2.getByTestId('safe-banner').waitFor();
    expect(await w.stepMakers(ref)).toEqual(['1: claimed']);
    expect(errors2).toEqual([]);
    await context2.close();
  });
});

describe('the protocol cap (11.1) and the release record (11.5)', () => {
  it('shows the limits where the amount is chosen, and a lock refused at the cap says so and locks nothing', async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, w.taker);
    const page = await context.newPage();
    const errors = watchErrors(page);
    const open = (await w.client.getCaps(0)).openValue;
    await w.setCaps([SOL, 100_000_000_000n], [open + 2n * SOL, 10_000_000_000_000n]);
    try {
      await page.goto(w.url);
      await connectWallet(page);
      expect(await page.getByTestId('caps-line').innerText()).toMatch(/Beta limits: at most 1\.00 SOL per swap\..*leaving room for 2\.00 SOL\. These are limits of the protocol during its beta, not of any maker\./);
      await page.getByTestId('offer').getByRole('link', { name: 'Buy XMR' }).click();
      // Over the per-swap cap: refused at the field, with the largest size that fits.
      await page.getByLabel('XMR to buy').fill('2');
      await page.getByRole('alert').filter({ hasText: "above the protocol's beta limit of 1.00 SOL per swap" }).waitFor();
      expect(await page.getByRole('alert').filter({ hasText: 'beta limit' }).innerText()).toMatch(/The largest this offer can take under the limit right now is 0\.6666 XMR/);
      await page.getByLabel('XMR to buy').fill('0.5');
      await page.getByLabel('Your XMR address').fill(await xmr.walletAddress());
      await saveRecoveryFile(page);
      await expect.poll(() => page.getByTestId('lock-button').isDisabled()).toBe(false);
      await page.getByTestId('lock-button').click();
      const confirm = page.getByTestId('confirm-lock');
      await confirm.getByRole('checkbox').check();
      // Between the review and the lock the admin lowers the cap: the lock is refused, as the cap, before the wallet is asked.
      await w.setCaps([SOL / 2n, 100_000_000_000n], [open + 2n * SOL, 10_000_000_000_000n]);
      await confirm.getByRole('button', { name: /^Lock / }).click();
      const alert = confirm.getByRole('alert');
      await alert.waitFor();
      expect(await alert.innerText()).toMatch(/Nothing was locked/);
      expect(await alert.innerText()).toMatch(/above the protocol's beta limit of 0\.50 SOL per swap\. It is a limit of the protocol, not of this maker/);
      await shots(page, 'caps-reached');
      expect(wallet.signed).toBe(0);
      expect((await w.client.getCaps(0)).openValue).toBe(open);

      // Caps at zero: "not open yet", as information.
      await w.setCaps([0n, 0n], [0n, 0n]);
      await page.goto(`${w.url}/#/`);
      await page.reload();
      await page.getByText('The protocol is not open yet').first().waitFor();
      expect(await page.locator('#caps-closed').getAttribute('data-kind')).toBe('info');
    } finally {
      await w.setCaps([100n * SOL, 100_000_000_000n], [10_000n * SOL, 10_000_000_000_000n]);
    }

    // The Status page: which build the server says this is, stated as a development snapshot, next to what the page computed itself.
    await page.goto(`${w.url}/#/status`);
    const release = page.getByTestId('release');
    await release.getByText('Development snapshot').first().waitFor();
    const text = await release.innerText();
    expect(text).toMatch(/dev-snapshot/);
    expect(text).toMatch(/0123456789abcdef0123456789abcdef01234567/);
    expect(text).toMatch(/Its program hash comes from a local build/);
    await expect.poll(() => page.getByTestId('program-build').getAttribute('data-status'), { timeout: 30_000 }).toBe('unpublished');
    expect(await page.getByTestId('program-build').innerText()).toMatch(/^[0-9a-f]{64}\s+Computed by this page from the chain\. There is no published build to compare with/);
    await release.scrollIntoViewIfNeeded();
    await shots(page, 'release-panel');
    expect(errors).toEqual([]);
    await context.close();
  });
});

describe('the wallet-derived key on a host that is not immortalswap.io (11.3)', () => {
  it('is offered with a clear warning before any signature, and names the host the page is on', async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, seedSigner(new Uint8Array(32).fill(98)));
    // A made-up host name, answered from the local test server: nothing leaves this machine.
    await context.route('http://swap.example.test/**', async (route) => {
      const u = new URL(route.request().url());
      const r = await fetch(`${w.url}${u.pathname}${u.search}`);
      const type = r.headers.get('content-type');
      await route.fulfill({ status: r.status, ...(type ? { contentType: type } : {}), body: Buffer.from(await r.arrayBuffer()) });
    });
    const page = await context.newPage();
    await page.goto('http://swap.example.test/#/activity');
    await connectWallet(page);
    await page.getByText('Another way: use my wallet key (advanced, off by default)').click();
    const choice = page.getByTestId('wallet-key');
    const warning = page.locator('#wallet-key-site');
    await warning.waitFor();
    expect(await warning.innerText()).toMatch(/You are not on immortalswap\.io[\s\S]*This page is served from swap\.example\.test, not from immortalswap\.io\. The message you are about to sign names immortalswap\.io; only continue if you run this copy yourself\. A signature made here unlocks the same keys as on immortalswap\.io[\s\S]*Only continue if you trust this copy\./);
    expect(await page.locator('#wallet-key-loopback').count()).toBe(0);
    expect((await choice.getByTestId('wallet-key-warnings').getByRole('listitem').allInnerTexts())[2]).toBe('Only sign this message on immortalswap.io.');
    // Available: the box can be ticked. Nothing was signed to get here, and nothing is until the box is ticked.
    expect(await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).isDisabled()).toBe(true);
    expect(await choice.getByRole('checkbox').isDisabled()).toBe(false);
    expect(wallet.messages).toBe(0);
    await shots(page, 'wallet-key-other-host');
    await choice.getByRole('checkbox').check();
    expect(await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).isDisabled()).toBe(false);
    expect(wallet.messages).toBe(0);
    await context.close();
  });
});

describe('the protocol fee (Amendment 2)', () => {
  it('a sale reviewed at no fee is not taken when the admin raises the fee before the signature: the page shows the new fee and asks again', async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    const wallet = await injectWallet(context, w.taker);
    const page = await context.newPage();
    const errors = watchErrors(page);
    const takerBefore = (await usdcOf(w.taker.publicKey))!;
    try {
      await page.goto(w.url);
      await connectWallet(page);
      await page.getByRole('group', { name: 'Direction' }).getByRole('button', { name: 'Sell XMR' }).click();
      await page.getByRole('button', { name: 'USDC · Solana' }).click();
      await page.getByTestId('offer').getByRole('link', { name: 'Sell XMR' }).click();
      await page.getByLabel('XMR to sell').fill('0.25');
      await page.getByLabel('Your XMR refund address').fill(await xmr.walletAddress());
      await expect.poll(() => page.getByTestId('you-receive').innerText()).toBe('37.50 USDC');
      await saveRecoveryFile(page);
      await page.getByTestId('lock-button').click();
      const confirm = page.getByTestId('confirm-lock');
      expect(await confirm.getByTestId('confirm-fee').innerText()).toMatch(/^Protocol fee: none during the beta\./);
      await confirm.getByRole('checkbox').check();

      // The admin raises the fee to the ceiling after the review and before the signature.
      await w.setFee(5);
      await confirm.getByRole('button', { name: /^Post deposit/ }).click();
      const changed = page.locator('#fee-changed');
      await changed.waitFor({ timeout: 30_000 });
      // Nothing was signed, nothing was opened, nothing moved.
      expect(wallet.signed).toBe(0);
      expect((await w.client.listSwapsByTaker(w.taker.publicKey)).filter((s) => s.state === SWAP_STATE.PENDING)).toEqual([]);
      expect((await usdcOf(w.taker.publicKey))!).toBe(takerBefore);
      // 37.5 USDC at 0.05% = 0.01875 USDC.
      expect(await changed.innerText()).toMatch(/The protocol fee was raised while you were reviewing\. Nothing was sent[\s\S]*You agreed to no protocol fee; the fee in force is now 0\.05%\. With it you would receive 37\.48125 USDC \(0\.01875 USDC of fee\) for 0\.25 XMR, and your deposit back\./);
      expect(await confirm.getByTestId('confirm-fee').innerText()).toMatch(/^Protocol fee: 0\.05%\. You pay it when selling XMR: 0\.01875 USDC is taken out of what you receive\./);
      await shots(page, 'fee-raised');
      // The old tick does not stand for the new figures.
      expect(await confirm.getByRole('checkbox').isChecked()).toBe(false);
      expect(await confirm.getByRole('button', { name: /^Post deposit/ }).isDisabled()).toBe(true);

      // Asked again and agreed: one signature, and the swap is pinned to the fee that was shown.
      await confirm.getByRole('checkbox').check();
      await confirm.getByRole('button', { name: /^Post deposit/ }).click();
      await page.getByTestId('swap-page').waitFor();
      const ref = refOf(page);
      const view = (await w.client.getSwap(ref))!;
      expect(view.feeBps).toBe(5);
      expect(wallet.signed).toBe(1);

      // The admin removes the fee again: this swap keeps the fee it opened with, and pays exactly that.
      await w.setFee(0);
      expect(await w.stepMakers(ref)).toEqual(['1: funded']);
      const pay = page.getByTestId('pay-xmr');
      await pay.waitFor({ timeout: 60_000 });
      await xmr.pay((await pay.locator('code').first().getAttribute('title'))!, XMR / 4n);
      await expect.poll(async () => (await w.client.getSwap(ref))!.state, { timeout: 60_000 }).toBe(SWAP_STATE.NOTICED);
      await xmr.settle(2);
      await w.warpTo(deadlinesOf('solana', (await w.client.getSwap(ref))!).tReadyMin!);
      expect(await w.stepMakers(ref)).toEqual(['1: set_ready']);
      await expect.poll(async () => (await w.client.getSwap(ref))?.state ?? SWAP_STATE.DONE, { timeout: 60_000 }).toBe(SWAP_STATE.DONE);
      await expect.poll(() => usdcOf(w.taker.publicKey), { timeout: 30_000 }).toBe(takerBefore + 37_500_000n - 18_750n);
      await expect.poll(() => page.locator('#sold-outcome').innerText(), { timeout: 30_000 }).toMatch(/37\.50 USDC, less the 0\.05% protocol fee this swap opened with \(0\.01875 USDC\), and your deposit are in your wallet\./);
      expect(errors).toEqual([]);
    } finally {
      await w.setFee(0);
      await context.close();
    }
  });
});
