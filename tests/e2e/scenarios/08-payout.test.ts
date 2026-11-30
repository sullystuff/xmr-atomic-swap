// Amendment 1, the fresh payout address when selling XMR (SPEC 11.2; scenarios Y-1, Y-2) at
// system level: the real daemon buys the XMR; the taker is the built web UI in Chromium (Solana)
// and an SDK taker (Ethereum, and where the payout must be made unable to receive); parked
// proceeds are delivered by a stranger, by the taker's wallet from the page, and by the maker's
// operator from the console.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ETH_NATIVE, type Market } from '@xmrswap/protocol';
import { ata, seedSigner } from '@xmrswap/sdk';
import { type Opened, SdkTaker } from '../src/taker.js';
import { ethAccount } from '../src/chains.js';
import { type TakerTab, openTab, text } from '../src/ui.js';
import { XMR, fill, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { advanceTo, balances, consolePage, counterDelta, counters, deadlines, expectClean, openOffer, payAddressOnPage, readSwap, registerRecoverySecrets, scenario, swapState, track, uiTakeSell, untilState } from './helpers.js';

let w: World;
let taker: SdkTaker;
let consoleTab: TakerTab;
const QUARTER = XMR / 4n;
/** This file runs on the default deployment: no protocol fee. Every figure below is exact at that fee (the fee path at 5 bps is `01-happy` and `13-fee`). */
const fee = (amount: bigint): bigint => w.fee(amount);

beforeAll(async () => {
  w = await startWorld({ inventoryBlocks: 8 });
  taker = new SdkTaker(w);
  consoleTab = track(await openTab({ solKey: w.sol.stranger }), true);
});
afterAll(async () => {
  await consoleTab?.close().catch(() => undefined);
  await w?.stop();
  await stopShared();
});
beforeEach(async () => {
  if (!w.maker.running) await w.maker.start();
});

/** A sale opened through the SDK, run to the point where the taker may claim: pay the joint address, announce, the daemon confirms and sets ready. */
async function sellUntilReady(market: Market, o: { payout: string; payoutTokenRent?: bigint }): Promise<Opened> {
  const opened = await taker.open(market, 1, QUARTER, o);
  await untilState(w, opened.ref, 'ACTIVE');
  const paid = await w.takerWallet.pay(await taker.payAddress(opened), QUARTER);
  await taker.postNotice(opened, paid);
  await w.mine(2);
  const noticed = await taker.must(opened);
  await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
  await untilState(w, opened.ref, 'READY');
  return opened;
}
const settled = (ref: string) => waitFor('the claim settled', async () => ['DONE', 'closed'].includes(await swapState(w, ref)), { timeoutMs: 60_000 });
/** The sale in the browser from the pay address on: the page finds the payment, announces, and claims with the session key. */
async function finishSaleInPage(tab: TakerTab, ref: string, label: string): Promise<void> {
  const address = await payAddressOnPage(tab.page, label);
  const funded = (await readSwap(w, ref))!;
  await w.takerWallet.pay(address, funded.xmr);
  await untilState(w, ref, 'NOTICED');
  await w.mine(2);
  const noticed = (await readSwap(w, ref))!;
  await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
  await untilState(w, ref, ['READY', 'DONE', 'closed']);
}

describe('Y-1 in the browser (Solana): the proceeds go to an address that has nothing', () => {
  it('SOL: the payout address is named at the take, shown as fixed on the swap page, and receives amount − fee + deposit; the taking wallet receives nothing and signs once', scenario(() => w, async () => {
    const tab = track(await openTab({ solKey: w.sol.taker }));
    const { page } = tab;
    const fresh = seedSigner(fill(181)).publicKey;
    expect(await w.sol.balance(fresh)).toBe(0n);
    const c0 = await counters(w.maker, 'solana');
    const taker0 = (await balances(w, 'sol')).taker;
    const { ref, recoveryFile } = await uiTakeSell(tab, w, {
      market: 'sol', xmr: '0.25',
      beforeLock: async (p) => {
        await p.getByLabel('Pay the SOL to another address (optional)').fill(fresh);
        await expect.poll(async () => p.getByTestId('paid-to').innerText(), { timeout: 30_000 }).toContain(fresh.slice(0, 8));
      },
    });
    registerRecoverySecrets(w, recoveryFile, 'payout');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    expect(view.payoutAddress).toBe(fresh);
    expect(await page.getByTestId('bound-payout').innerText()).toMatch(/SOL is paid to[\s\S]*this was fixed when the offer was taken and cannot change\./);
    expect(await page.getByTestId('payout-in-file').innerText()).toMatch(/Your recovery file records the same address\./);
    await finishSaleInPage(tab, ref, 'payout sol');
    await settled(ref);
    await text(page, 'Complete: paid to the payout address').waitFor({ timeout: 90_000 });
    expect(await page.locator('#sold-outcome').innerText()).toMatch(/0\.3675 SOL and your deposit were paid to the payout address[\s\S]*not to the wallet that took the offer\. On a completed sale the deposit goes with the proceeds\./);
    // Exactly the proceeds, in an account that did not exist; the wallet that took the offer only paid.
    expect(await w.sol.balance(fresh)).toBe(view.amount - fee(view.amount) + view.deposit);
    const taker1 = (await balances(w, 'sol')).taker;
    expect(taker1 < taker0).toBe(true);
    expect(taker0 - taker1 >= view.deposit).toBe(true);
    expect(tab.sol.signed).toBe(1);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toEqual({ takes: 1, approvals: 1, notices: 1, readies: 1, completed: 1 });
    await w.mine(11);
    expectClean(w, [tab]);
  }));

  it('USDC: the address has no token account; the page says who pays for one; the session key\'s claim creates it; the address ends with the USDC and no SOL', scenario(() => w, async () => {
    const tab = track(await openTab({ solKey: w.sol.taker }));
    const { page } = tab;
    const fresh = seedSigner(fill(182)).publicKey;
    const freshAta = ata(fresh, w.sol.usdc).toBase58();
    expect(await w.sol.transport.getAccount(freshAta)).toBeNull();
    const taker0 = (await balances(w, 'usdc_sol')).taker;
    const { ref, recoveryFile } = await uiTakeSell(tab, w, {
      market: 'usdc_sol', xmr: '0.25',
      beforeLock: async (p) => {
        await p.getByLabel('Pay the USDC to another address (optional)').fill(fresh);
        await p.getByText('This address has no USDC account yet').first().waitFor({ timeout: 30_000 });
        expect(await p.getByTestId('payout').innerText()).toMatch(/whoever sends the claim pays for it: 0\.\d+ SOL of account rent/);
      },
    });
    registerRecoverySecrets(w, recoveryFile, 'payout');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    expect(view.payoutAddress).toBe(fresh);
    await finishSaleInPage(tab, ref, 'payout usdc');
    await settled(ref);
    expect(await w.sol.usdcBalance(fresh)).toBe(view.amount - fee(view.amount) + view.deposit);
    expect(await w.sol.balance(fresh)).toBe(0n);
    expect((await balances(w, 'usdc_sol')).taker).toBe(taker0 - view.deposit);
    // One wallet signature in all: the take. The claim and the account creation were the session key's.
    expect(tab.sol.signed).toBe(1);
    await w.mine(11);
    expectClean(w, [tab]);
  }));

  it('an address that cannot be a payout is refused in the page before anything is signed: not an address, the program itself, a token account', scenario(() => w, async () => {
    const tab = track(await openTab({ solKey: w.sol.taker }));
    const { page } = tab;
    await openOffer(tab, w, 'usdc_sol', 'sell');
    await page.getByLabel('XMR to sell').fill('0.25');
    await page.getByLabel('Your XMR refund address').fill(w.takerXmr);
    const field = page.getByLabel('Pay the USDC to another address (optional)');
    // (An associated token account is not on the curve, so the program itself refuses it as an address; the page says the same.)
    const cases: [string, RegExp][] = [
      ['not-an-address', /This is not an address the proceeds can be paid to\. Check it; nothing was sent\./],
      [w.sol.client.programId, /This is not an address the proceeds can be paid to|This address is a program, not a wallet/],
      [ata(w.sol.taker.publicKey, w.sol.usdc).toBase58(), /This is not an address the proceeds can be paid to|This is a token account, not a wallet\./],
    ];
    for (const [value, says] of cases) {
      await field.fill(value);
      await page.getByTestId('payout').getByText(says).first().waitFor({ timeout: 30_000 });
      expect(await page.getByTestId('lock-button').isDisabled(), value).toBe(true);
    }
    expect(tab.sol.signed).toBe(0);
    expectClean(w, [tab]);
  }));
});

describe('Y-2 on Solana: a payout that cannot receive, and who can deliver what was parked', () => {
  const frozenPayout = async (n: number): Promise<{ payout: string; account: string }> => {
    const payout = seedSigner(fill(n)).publicKey;
    await w.sol.fund(payout, 0n, 1n); // creates its USDC account (one base unit in it)
    const account = ata(payout, w.sol.usdc).toBase58();
    await w.sol.svm.setTokenAccountFrozen(account, true);
    return { payout, account };
  };

  it('the claim goes through and the proceeds are parked for the payout address; the taker\'s wallet cannot redirect them; a stranger delivers them once the account can receive, and only to that address', scenario(() => w, async () => {
    const { payout, account } = await frozenPayout(183);
    const o = await sellUntilReady('usdc_sol', { payout });
    await taker.claim(o);
    const done = await taker.must(o);
    const proceeds = o.amount - fee(o.amount) + o.deposit;
    expect(done.owedTaker).toBe(proceeds);
    expect(await w.sol.usdcBalance(payout)).toBe(1n);
    // The taking wallet asks for them to be sent to itself: refused. A stranger's delivery while the account is frozen: nothing moves.
    await expect(taker.call(o, { name: 'withdraw_owed', who: 'payout' }, { destination: ata(w.sol.taker.publicKey, w.sol.usdc).toBase58() }, 'wallet')).rejects.toThrow();
    await expect(taker.call(o, { name: 'push_owed', who: 'payout' }, {}, 'stranger')).rejects.toThrow();
    expect((await taker.must(o)).owedTaker).toBe(proceeds);
    await w.sol.svm.setTokenAccountFrozen(account, false);
    const stranger0 = await w.sol.usdcBalance(w.sol.stranger.publicKey);
    await taker.call(o, { name: 'push_owed', who: 'payout' }, {}, 'stranger');
    expect(await w.sol.usdcBalance(payout)).toBe(1n + proceeds);
    expect(await w.sol.usdcBalance(w.sol.stranger.publicKey)).toBe(stranger0);
    expect((await taker.view(o))?.owedTaker ?? 0n).toBe(0n);
    await w.mine(11);
    expectClean(w);
  }));

  it('the taking wallet itself may deliver them too, to the payout address and nowhere else (SDK)', scenario(() => w, async () => {
    const { payout, account } = await frozenPayout(190);
    const o = await sellUntilReady('usdc_sol', { payout });
    await taker.claim(o);
    const proceeds = o.amount - fee(o.amount) + o.deposit;
    expect((await taker.must(o)).owedTaker).toBe(proceeds);
    await w.sol.svm.setTokenAccountFrozen(account, false);
    const own0 = await w.sol.usdcBalance(w.sol.taker.publicKey);
    await taker.call(o, { name: 'push_owed', who: 'payout' }, {}, 'wallet');
    expect(await w.sol.usdcBalance(payout)).toBe(1n + proceeds);
    expect(await w.sol.usdcBalance(w.sol.taker.publicKey)).toBe(own0);
    await w.mine(11);
    expectClean(w);
  }));

  it('the console: the maker sees the proceeds parked for the taker\'s payout address on the swap and delivers them with the operator key (deliver-owed); they arrive at that address', scenario(() => w, async () => {
    const { payout, account } = await frozenPayout(184);
    const o = await sellUntilReady('usdc_sol', { payout });
    await taker.claim(o);
    const proceeds = o.amount - fee(o.amount) + o.deposit;
    expect((await taker.must(o)).owedTaker).toBe(proceeds);
    await w.sol.svm.setTokenAccountFrozen(account, false);
    const detail = await waitFor('the daemon to list the parked proceeds', async () => {
      const d = await w.maker.swapDetail(o.ref);
      return (d.parked ?? []).length ? d : null;
    }, { timeoutMs: 90_000, context: () => w.maker.swapDetail(o.ref) });
    expect(detail.parked).toEqual([expect.objectContaining({ for: 'payout', action: 'deliver', account: payout, amount: proceeds.toString() })]);
    const cp = await consolePage(consoleTab, w.maker, `swaps/${o.ref}`);
    const table = cp.getByRole('table', { name: 'Parked payouts' });
    await table.waitFor({ timeout: 30_000 });
    expect(await table.innerText()).toMatch(/The taker’s payout address/);
    expect(await table.innerText()).toContain(payout);
    expect(await table.innerText()).toMatch(/The daemon delivers it to that address with its operator key\./);
    const operator0 = await w.sol.usdcBalance(w.maker.solOperator.publicKey);
    await cp.getByRole('button', { name: 'Deliver parked payout' }).click();
    const confirm = cp.getByRole('alertdialog').getByRole('button', { name: /Deliver/ });
    if (await confirm.count()) await confirm.click();
    await waitFor('the delivery on-chain', async () => (await w.sol.usdcBalance(payout)) === 1n + proceeds, { timeoutMs: 60_000, context: () => cp.locator('main').innerText() });
    await cp.getByText('Delivered.').first().waitFor({ timeout: 30_000 });
    expect(await w.sol.usdcBalance(w.maker.solOperator.publicKey)).toBe(operator0);
    // Nothing left to deliver: the daemon says so when asked again.
    const again = await w.maker.api<{ error?: string; code?: string }>('POST', `/api/swaps/${encodeURIComponent(o.ref)}/deliver-owed`, {}).catch((e: Error) => ({ error: e.message }));
    expect(JSON.stringify(again)).toMatch(/nothing_owed|unknown_swap/);
    await w.mine(11);
    expectClean(w);
  }));

  it('the taker\'s page (formerly BUG-5): proceeds parked for the payout address are shown as parked and not in the wallet; "Deliver to the payout address" delivers them there with one wallet signature; the outcome then says they were paid to the payout address, deposit included', scenario(() => w, async () => {
    const tab = track(await openTab({ solKey: w.sol.taker }));
    const { page } = tab;
    const { payout, account } = await frozenPayout(185);
    const { ref, recoveryFile } = await uiTakeSell(tab, w, { market: 'usdc_sol', xmr: '0.25', beforeLock: async (p) => void (await p.getByLabel('Pay the USDC to another address (optional)').fill(payout)) });
    registerRecoverySecrets(w, recoveryFile, 'payout');
    const view = (await waitFor('the swap', () => readSwap(w, ref)))!;
    const proceeds = view.amount - fee(view.amount) + view.deposit;
    await finishSaleInPage(tab, ref, 'payout parked');
    await waitFor('the claim with the proceeds parked', async () => (await readSwap(w, ref))?.owedTaker === proceeds, { timeoutMs: 90_000, context: async () => page.locator('main').innerText() });
    await text(page, 'The proceeds are parked for the payout address').waitFor({ timeout: 60_000 });
    expect(await page.locator('#deliver').innerText()).toMatch(/Nothing is lost: the amount is held by\s+the program for that address and for no other, and anyone can deliver it there\. Your wallet pays the small fee and the rent of the new account; it cannot redirect the money\./);
    // Where the money is, said plainly: not delivered, not in the wallet.
    const parked = await page.locator('#sold-outcome').innerText();
    expect(parked).toMatch(/Sold, but the proceeds are not delivered yet/);
    expect(parked).toMatch(/USDC is parked for the payout address[\s\S]*it is held by the escrow for that address and no other\. It is not in that address yet, and it is not in your wallet\./);
    await w.sol.svm.setTokenAccountFrozen(account, false);
    const prompts = tab.sol.signed;
    await page.getByRole('button', { name: 'Deliver to the payout address' }).click();
    await waitFor('the delivery on-chain', async () => (await w.sol.usdcBalance(payout)) === 1n + proceeds, { timeoutMs: 60_000, context: async () => page.locator('main').innerText() });
    expect(tab.sol.signed).toBe(prompts + 1);
    // Delivered: the outcome names the payout address and says where the deposit went (with the proceeds, on a completed sale).
    await text(page, 'Complete: paid to the payout address').waitFor({ timeout: 60_000 });
    const outcome = await page.locator('#sold-outcome').innerText();
    expect(outcome).toMatch(/36\.75 USDC and your deposit were paid to the payout address[\s\S]*not to the wallet that took the offer\. On a completed sale the deposit goes with the proceeds\./);
    expect(outcome).not.toMatch(/in your wallet/);
    expect(outcome).not.toMatch(/protocol fee/);
    expect(await page.locator('#deliver').count()).toBe(0);
    await w.mine(11);
    expectClean(w, [tab]);
  }));
});

describe('Y-1 and Y-2 on Ethereum (SDK taker, real daemon)', () => {
  it('ETH and USDC: a sale paid to an address with no balance; the session key\'s claim pays amount − fee + deposit there and nothing to the taking wallet', scenario(() => w, async () => {
    const eth = w.eth!;
    const c0 = await counters(w.maker, 'ethereum');
    for (const [market, n] of [['eth', 186], ['usdc_eth', 187]] as [Market, number][]) {
      const fresh = ethAccount(n).address.toLowerCase();
      const bal = (a: string) => (market === 'eth' ? eth.balance(a) : eth.usdcBalance(a));
      expect(await eth.balance(fresh)).toBe(0n);
      expect(await eth.usdcBalance(fresh)).toBe(0n);
      const o = await sellUntilReady(market, { payout: fresh });
      expect((await taker.must(o)).payoutAddress?.toLowerCase()).toBe(fresh);
      const taker0 = await bal(eth.taker.address);
      await taker.claim(o);
      await settled(o.ref);
      expect(await bal(fresh), market).toBe(o.amount - fee(o.amount) + o.deposit);
      expect(await bal(eth.taker.address), market).toBe(taker0);
      if (market === 'usdc_eth') expect(await eth.balance(fresh)).toBe(0n);
    }
    expect(counterDelta(c0, await counters(w.maker, 'ethereum'))).toEqual({ takes: 2, approvals: 2, notices: 2, readies: 2, completed: 2 });
    await w.mine(11);
    expectClean(w);
  }));

  it('a payout contract that rejects ETH: the claim succeeds and the proceeds are parked under the payout address; a stranger\'s pushOwed moves nothing while it rejects and delivers once it accepts; the stranger gains nothing', scenario(() => w, async () => {
    const eth = w.eth!;
    const payout = ethAccount(188).address.toLowerCase();
    // Code that reverts on any call (PUSH0 PUSH0 REVERT): an address that refuses ETH.
    await eth.rpc('anvil_setCode', [payout, '0x5f5ffd']);
    const o = await sellUntilReady('eth', { payout });
    await taker.claim(o);
    await settled(o.ref);
    const proceeds = o.amount - fee(o.amount) + o.deposit;
    expect(await eth.balance(payout)).toBe(0n);
    const owed = () => eth.client.owedOf(ETH_NATIVE, payout as `0x${string}`, 'latest');
    expect(await owed()).toBe(proceeds);
    const done = await taker.must(o);
    await expect(taker.call(o, { name: 'push_owed', who: 'payout' }, {}, 'stranger', done)).rejects.toThrow();
    expect(await owed()).toBe(proceeds);
    await eth.rpc('anvil_setCode', [payout, '0x']);
    const stranger0 = await eth.balance(eth.stranger.address);
    await taker.call(o, { name: 'push_owed', who: 'payout' }, {}, 'stranger', done);
    expect(await eth.balance(payout)).toBe(proceeds);
    expect(await owed()).toBe(0n);
    expect((await eth.balance(eth.stranger.address)) < stranger0).toBe(true);
    await w.mine(11);
    expectClean(w);
  }));

  it('a blacklisted USDC payout: parked, then delivered by the maker\'s operator through the daemon (deliver-owed) once the address can receive', scenario(() => w, async () => {
    const eth = w.eth!;
    const payout = ethAccount(189).address.toLowerCase();
    await eth.setBlacklisted(payout, true);
    const o = await sellUntilReady('usdc_eth', { payout });
    await taker.claim(o);
    await settled(o.ref);
    const proceeds = o.amount - fee(o.amount) + o.deposit;
    expect(await eth.usdcBalance(payout)).toBe(0n);
    expect(await eth.client.owedOf(eth.usdc, payout as `0x${string}`, 'latest')).toBe(proceeds);
    await eth.setBlacklisted(payout, false);
    const r = await waitFor('the daemon to deliver', async () => {
      const x = await w.maker.api<{ txs?: { id: string; status: string }[]; error?: string }>('POST', `/api/swaps/${encodeURIComponent(o.ref)}/deliver-owed`, {}).catch(() => null);
      return x?.txs?.length ? x : null;
    }, { timeoutMs: 120_000, intervalMs: 3000, context: () => w.maker.swapDetail(o.ref) });
    expect(r.txs).toHaveLength(1);
    await waitFor('the delivery on-chain', async () => (await eth.usdcBalance(payout)) === proceeds, { timeoutMs: 60_000 });
    expect(await eth.client.owedOf(eth.usdc, payout as `0x${string}`, 'latest')).toBe(0n);
    await w.mine(11);
    expectClean(w);
  }));
});
