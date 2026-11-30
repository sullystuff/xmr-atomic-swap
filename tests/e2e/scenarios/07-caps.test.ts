// Amendment 1, the protocol's beta caps (SPEC 11.1; scenarios C-1, C-2, C-3) at system level:
// a world deployed as a real one is (caps switched on, every cap zero), the real daemon, the
// built web UI and console in Chromium. The admin's calls are sent by the harness with the
// admin key (Solana) and the contract owner (anvil's first account).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ETH_NATIVE, type Market } from '@xmrswap/protocol';
import { WIDE_CAPS } from '../src/chains.js';
import { SdkTaker } from '../src/taker.js';
import { type TakerTab, openTab, text } from '../src/ui.js';
import { ETH, SOL, XMR, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { advanceTo, capsOf, chainOf, swapState, connect, consolePage, counterDelta, counters, deadlines, ensureBackup, expectClean, openOffer, readSwap, registerRecoverySecrets, scenario, track, uiLockBuy, untilPhase, untilState } from './helpers.js';

let w: World;
let tab: TakerTab;
let consoleTab: TakerTab;
let taker: SdkTaker;
const MARKETS: Market[] = ['sol', 'usdc_sol', 'eth', 'usdc_eth'];
const HALF = XMR / 2n;
const QUARTER = XMR / 4n;

/** Set one market's caps and leave the other asset of its chain as it is. */
async function setCaps(market: Market, maxSwap: bigint, maxOpen: bigint): Promise<void> {
  if (chainOf(market) === 'solana') {
    const [sol, usdc] = [await w.sol.client.getCaps(0), await w.sol.client.getCaps(1)];
    const i = market === 'sol' ? 0 : 1;
    const swap: [bigint, bigint] = [sol.maxSwap, usdc.maxSwap];
    const open: [bigint, bigint] = [sol.maxOpen, usdc.maxOpen];
    swap[i] = maxSwap;
    open[i] = maxOpen;
    await w.sol.setCaps(swap, open);
  } else await w.eth!.setCaps(market === 'eth' ? ETH_NATIVE : w.eth!.usdc, maxSwap, maxOpen);
}
const WIDE: Record<Market, readonly [bigint, bigint]> = { sol: WIDE_CAPS.sol, usdc_sol: WIDE_CAPS.usdc, eth: [100n * ETH, 1000n * ETH], usdc_eth: WIDE_CAPS.usdc };
const wide = (market: Market): Promise<void> => setCaps(market, WIDE[market][0], WIDE[market][1]);
/** The daemon's own account of the caps and of what they do to its offers. */
const daemonCaps = () => w.maker.api<{ caps: { market: string; caps: { on: boolean; max_swap: string; max_open: string; open_value: string; headroom: string } | null }[]; offers: { market: string; direction: string; enabled: boolean; capacity_xmr: string; capacity_limit: string; cap_reached: string | null; reason: string | null }[] }>('GET', '/api/caps');
const offerOf = async (market: string, direction: string) => (await daemonCaps()).offers.find((o) => o.market === market && o.direction === direction)!;

/** The daemon's published offer (Solana) or signed quote (Ethereum) for buying `xmr` on a market is back at a size the caps no longer shape. */
async function offered(market: Market, xmr: bigint, direction: 0 | 1 = 0): Promise<void> {
  await waitFor(`${market} on offer for ${xmr} piconero`, async () => {
    if ((await offerOf(market, direction === 0 ? 'sell_xmr' : 'buy_xmr')).cap_reached) return false;
    if (chainOf(market) === 'solana') return (await taker.offer(w.maker, market, direction)).capacityXmr >= xmr;
    return (await taker.boardQuote(w.maker, market, direction)).quote.maxXmr >= xmr;
  }, { timeoutMs: 120_000, intervalMs: 1000, context: daemonCaps });
}

beforeAll(async () => {
  // As deployed: nothing can open. The world therefore cannot wait for live offers.
  // (The ETH quote stays valid for ten minutes, so that it outlives the minute the daemon is stopped for in the wording scenario.)
  w = await startWorld({ caps: 'unset', waitOffers: false, inventoryBlocks: 24, makers: [{ markets: { sol: { sell_xmr: {}, buy_xmr: {} }, usdc_sol: { sell_xmr: {}, buy_xmr: {} }, eth: { sell_xmr: { offer_valid_seconds: 600 }, buy_xmr: {} }, usdc_eth: { sell_xmr: {}, buy_xmr: {} } } }] });
  taker = new SdkTaker(w);
  tab = track(await openTab({ solKey: w.sol.taker, ethKey: w.eth!.taker, eth: w.eth }), true);
  consoleTab = track(await openTab({ solKey: w.sol.stranger }), true);
});
afterAll(async () => {
  await tab?.close().catch(() => undefined);
  await consoleTab?.close().catch(() => undefined);
  await w?.stop();
  await stopShared();
});

describe('C-3: a fresh deployment is fail-closed', () => {
  it('nothing can open on either chain: the daemon runs, publishes no offer and says why; the page says "The protocol is not open yet"; the console shows the caps; after set_caps the offers appear', scenario(() => w, async () => {
    const { page } = tab;
    for (const m of MARKETS) expect(await capsOf(w, m)).toEqual({ on: true, maxSwap: 0n, maxOpen: 0n, openValue: 0n });
    // The daemon is up and healthy, and every configured offer is stopped by the cap, in those words.
    const dc = await waitFor('the daemon to have judged its offers', async () => {
      const c = await daemonCaps();
      return c.offers.length === 8 && c.offers.every((o) => o.reason) ? c : null;
    }, { timeoutMs: 120_000, context: daemonCaps });
    for (const o of dc.offers) {
      expect(o.enabled, `${o.market} ${o.direction}`).toBe(false);
      expect(o.capacity_xmr).toBe('0');
      expect(o.reason).toMatch(/^cap reached:/);
      expect(o.cap_reached).toMatch(/^(SwapCapExceeded|OpenCapExceeded)$/);
    }
    for (const c of dc.caps) expect(c.caps).toMatchObject({ on: true, max_swap: '0', max_open: '0', open_value: '0', headroom: '0' });
    // Nothing is offered on-chain: no enabled Solana offer, no Ethereum quote on the board.
    for (const asset of [0, 1]) for (const direction of [0, 1]) expect((await w.sol.client.getOffer(w.maker.makerPda, asset, direction))?.enabled ?? 0).toBe(0);
    expect(((await w.sol.client.getEthBoard(w.maker.makerPda))?.slots ?? []).filter((s) => s.used === 1)).toEqual([]);

    // The taker's page: information, not an error, and no offer to take.
    await page.goto(w.ui.url);
    await text(page, 'The protocol is not open yet').waitFor();
    expect(await page.locator('#caps-closed').getAttribute('data-kind')).toBe('info');
    expect(await page.getByTestId('offer').count()).toBe(0);
    await connect(page, 'ethereum');
    await page.getByRole('button', { name: 'ETH', exact: true }).click();
    await text(page, 'The protocol is not open yet').waitFor();
    expect(await page.getByTestId('offer').count()).toBe(0);

    // The maker's console says the same on its caps panel.
    const cp = await consolePage(consoleTab, w.maker, 'dashboard');
    const panel = cp.getByTestId('caps-panel').first();
    await panel.waitFor();
    console.log(`[caps] console panel, fresh:\n${await panel.innerText()}`);
    expect(await panel.innerText()).toMatch(/The protocol is not open yet\./);
    expect(await panel.getByRole('table', { name: 'Protocol beta caps' }).getByRole('row').count()).toBe(5);

    // The admin sets caps: offers appear by themselves.
    await w.sol.setCaps([WIDE_CAPS.sol[0], WIDE_CAPS.usdc[0]], [WIDE_CAPS.sol[1], WIDE_CAPS.usdc[1]]);
    await wide('eth');
    await wide('usdc_eth');
    await waitFor('every offer live under the new caps', async () => (await daemonCaps()).offers.every((o) => o.enabled && o.cap_reached === null), { timeoutMs: 180_000, context: daemonCaps });
    await taker.offer(w.maker, 'sol', 0);
    await page.goto(w.ui.url);
    await page.reload();
    await page.getByTestId('offer').first().waitFor({ timeout: 60_000 });
    expect(await text(page, 'The protocol is not open yet').count()).toBe(0);
    expectClean(w, [tab]);
  }));
});

describe('C-1: exactly at a cap opens, one unit above is refused by the chain with the cap\'s own error', () => {
  for (const market of MARKETS) {
    it(`${market}: max_swap − 1 → SwapCapExceeded; open value + amount − 1 → OpenCapExceeded; exactly at both → opens, and the open value is the amount`, scenario(() => w, async () => {
      const before = await capsOf(w, market);
      await offered(market, QUARTER);
      await expect(taker.open(market, 0, QUARTER, { beforeSend: ({ amount }) => setCaps(market, amount - 1n, WIDE[market][1]) })).rejects.toThrow(/SwapCapExceeded/);
      expect((await capsOf(w, market)).openValue).toBe(before.openValue);
      await wide(market);
      await offered(market, QUARTER);
      await expect(taker.open(market, 0, QUARTER, { beforeSend: ({ amount }) => setCaps(market, amount, before.openValue + amount - 1n) })).rejects.toThrow(/OpenCapExceeded/);
      expect((await capsOf(w, market)).openValue).toBe(before.openValue);
      await wide(market);
      await offered(market, QUARTER);
      const o = await taker.open(market, 0, QUARTER, { beforeSend: ({ amount }) => setCaps(market, amount, before.openValue + amount) });
      expect(await capsOf(w, market)).toMatchObject({ maxSwap: o.amount, maxOpen: before.openValue + o.amount, openValue: before.openValue + o.amount });
      // Wound up by the taker's refund once the maker's XMR is out: entering HOLD subtracts the swap exactly once.
      await untilPhase(w, o.ref, 'xmr_relayed');
      await taker.refund(o);
      await untilState(w, o.ref, 'HOLD');
      expect((await capsOf(w, market)).openValue).toBe(before.openValue);
      await wide(market);
      await w.mine(2);
    }));
  }
});

describe('C-1 in the browser: the page words the cap as the protocol\'s, asks the wallet for nothing, and the daemon shrinks its offers', () => {
  it('sol: above the per-swap cap is refused at the field; exactly at it locks; when the open value reaches the open cap the daemon reports "cap reached" and the page offers nothing; settling a swap frees room and the next one opens', scenario(() => w, async () => {
    const { page } = tab;
    const c0 = await counters(w.maker, 'solana');
    const base = await capsOf(w, 'sol');
    await offered('sol', HALF);
    const price = (await taker.offer(w.maker, 'sol', 0)).prices[0]!;
    const amount = price / 2n; // 0.5 XMR
    // Per swap: exactly 0.5 XMR's worth. In all: room for two of them.
    // The daemon is stopped for a moment so that its offer on-chain stays as large as it was: what refuses the size is then the
    // protocol's cap alone, and the page must say so (a running daemon shrinks its offer to the cap within seconds, see below).
    await w.maker.stop();
    await setCaps('sol', amount, base.openValue + 2n * amount);

    await openOffer(tab, w, 'sol', 'buy');
    const line = await page.getByTestId('caps-line').first().innerText();
    console.log(`[caps] caps-line: ${line}`);
    expect(line).toMatch(/at most 0\.765 SOL per swap/);
    expect(line).toMatch(/0\.00 of 1\.53 SOL is open across all swaps right now, leaving room for 1\.53 SOL\./);
    const prompts = tab.sol.signed;
    await page.getByLabel('XMR to buy').fill('0.51');
    await page.getByLabel('Your XMR address').fill(w.takerXmr);
    const alert = page.getByRole('alert').filter({ hasText: 'beta limit' });
    await alert.waitFor();
    expect(await alert.innerText()).toMatch(/above the protocol's beta limit of 0\.765 SOL per swap\. It is a limit of the protocol, not of this maker/);
    expect(await alert.innerText()).toMatch(/The largest this offer can take under the limit right now is 0\.50? XMR/);
    await ensureBackup(page);
    expect(await page.getByTestId('lock-button').isDisabled()).toBe(true);
    expect(tab.sol.signed).toBe(prompts);
    // The daemon, back up, sizes its own offer by the cap and says which limit binds.
    await w.maker.start();
    await waitFor('the daemon to size its offer by the per-swap cap', async () => (await offerOf('sol', 'sell_xmr')).capacity_limit === 'max_swap', { timeoutMs: 90_000, context: () => offerOf('sol', 'sell_xmr') });
    expect(BigInt((await offerOf('sol', 'sell_xmr')).capacity_xmr)).toBe(HALF);
    await waitFor('the capped offer on-chain', async () => (await w.sol.client.getOffer(w.maker.makerPda, 0, 0))?.capacityXmr === HALF, { timeoutMs: 60_000 });

    // Exactly at the cap: it locks.
    const first = await uiLockBuy(tab, w, { market: 'sol', xmr: '0.5' });
    registerRecoverySecrets(w, first.recoveryFile, 'caps');
    expect((await readSwap(w, first.ref))!.amount).toBe(amount);
    expect(tab.sol.signed).toBe(prompts + 1);
    // A second one (another taker, through the SDK) takes the rest of the room: the open value is at the open cap.
    await offered('sol', HALF);
    const second = await taker.open('sol', 0, HALF);
    expect((await capsOf(w, 'sol')).openValue).toBe(base.openValue + 2n * amount);

    // The daemon: both SOL offers are stopped by the cap and say so; nothing else is.
    const stopped = await waitFor('the daemon to report the cap', async () => {
      const o = await offerOf('sol', 'sell_xmr');
      return o.cap_reached ? o : null;
    }, { timeoutMs: 60_000, context: daemonCaps });
    expect(stopped).toMatchObject({ enabled: false, capacity_xmr: '0', cap_reached: 'OpenCapExceeded' });
    expect(stopped.reason).toMatch(/^cap reached:/);
    expect((await offerOf('usdc_sol', 'sell_xmr')).enabled).toBe(true);
    const status = await w.maker.status() as unknown as { cap_reached: { market: string; code: string }[]; alerts: { kind: string }[] };
    expect(status.cap_reached.some((c) => c.market === 'sol' && c.code === 'OpenCapExceeded')).toBe(true);
    expect(status.alerts.some((a) => a.kind === 'cap_reached')).toBe(true);
    // The console's caps panel: all of it open, nothing left.
    const cp = await consolePage(consoleTab, w.maker, 'dashboard');
    const panel = cp.getByTestId('caps-panel').first();
    await waitFor('the console to show the SOL cap as used up', async () => /1\.53/.test(await panel.innerText()), { timeoutMs: 30_000, context: () => panel.innerText() });
    console.log(`[caps] console panel, at the open cap:\n${await panel.innerText()}`);

    // The page (another tab of the same profile, the swap's own tab stays open): no SOL offer can be taken; the reason is the protocol's limit.
    const page2 = await tab.context.newPage();
    await page2.goto(w.ui.url);
    await page2.getByRole('heading', { name: 'Buy XMR directly from makers' }).waitFor();
    await waitFor('the page to stop offering SOL', async () => {
      await page2.getByRole('button', { name: /Refresh/ }).click().catch(() => undefined);
      return (await page2.getByTestId('offer').getByRole('link', { name: 'Buy XMR' }).count()) === 0;
    }, { timeoutMs: 60_000, intervalMs: 1500 });
    console.log(`[caps] offers page at the open cap:\n${await page2.locator('main').innerText()}`);
    expect(await page2.locator('main').innerText()).toMatch(/1\.53 of 1\.53 SOL|leaving room for 0(\.00)? SOL|no room/i);
    await page2.close();

    // The first swap settles: its value leaves the open value, the daemon offers again, and the next swap opens.
    await untilState(w, first.ref, 'NOTICED');
    await untilPhase(w, first.ref, 'xmr_relayed');
    await w.mine(2);
    const noticed = (await readSwap(w, first.ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
    await untilState(w, first.ref, 'DONE');
    expect((await capsOf(w, 'sol')).openValue).toBe(base.openValue + amount);
    const back = await waitFor('the daemon to offer SOL again', async () => {
      const o = await offerOf('sol', 'sell_xmr');
      return o.enabled ? o : null;
    }, { timeoutMs: 60_000, context: daemonCaps });
    expect(back.cap_reached).toBeNull();
    await offered('sol', HALF);
    const third = await taker.open('sol', 0, HALF);
    expect((await capsOf(w, 'sol')).openValue).toBe(base.openValue + 2n * amount);
    // Wind the two SDK swaps up; the open value returns to where it started.
    for (const o of [second, third]) {
      await untilPhase(w, o.ref, 'xmr_relayed');
      await taker.refund(o);
    }
    expect((await capsOf(w, 'sol')).openValue).toBe(base.openValue);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toMatchObject({ locks: 3, completed: 1, taker_refunds_noticed: 2 });
    await wide('sol');
    await w.mine(12);
    await text(page, 'The XMR is in your wallet').waitFor({ timeout: 180_000 }).catch(() => undefined);
    await page.goto(w.ui.url);
    expectClean(w, [tab]);
  }));

  it('eth: above the per-swap cap is refused at the field with the cap\'s wording and no wallet prompt; a cap lowered between review and lock refuses the lock before the wallet is asked; exactly at the cap it locks and completes', scenario(() => w, async () => {
    const { page } = tab;
    const base = await capsOf(w, 'eth');
    await offered('eth', HALF);
    const q = await taker.boardQuote(w.maker, 'eth', 0);
    const amount = (q.quote.tierPrice[0] * HALF) / XMR;
    console.log(`[caps] eth amount for 0.5 XMR: ${amount}`);
    await w.maker.stop();
    await setCaps('eth', amount, 1000n * ETH);
    await openOffer(tab, w, 'eth', 'buy');
    const prompts = tab.eth!.signed;
    await page.getByLabel('XMR to buy').fill('0.6');
    await page.getByLabel('Your XMR address').fill(w.takerXmr);
    const alert = page.getByRole('alert').filter({ hasText: 'beta limit' });
    await alert.waitFor();
    console.log(`[caps] eth alert: ${await alert.innerText()}`);
    expect(await alert.innerText()).toMatch(/above the protocol's beta limit of 0\.0255 ETH per swap\. It is a limit of the protocol, not of this maker/);
    expect(await page.getByTestId('lock-button').isDisabled()).toBe(true);
    // A size that fits when reviewed; the admin lowers the cap before the lock is sent.
    await page.getByLabel('XMR to buy').fill('0.5');
    await ensureBackup(page);
    await expect.poll(() => page.getByTestId('lock-button').isDisabled(), { timeout: 30_000 }).toBe(false);
    await page.getByTestId('lock-button').click();
    const confirm = page.getByTestId('confirm-lock');
    await confirm.getByRole('checkbox').check();
    await setCaps('eth', amount - 1n, 1000n * ETH);
    // The page re-reads the caps: either the confirmation is already withdrawn, or the click is answered with the refusal. Never the wallet.
    await confirm.getByRole('button', { name: /^Lock / }).click({ timeout: 5000 }).catch(() => undefined);
    const refused = page.getByRole('alert').filter({ hasText: 'beta limit of 0.025499 ETH per swap' }).first();
    await refused.waitFor({ timeout: 60_000 });
    expect(await refused.innerText()).toMatch(/above the protocol's beta limit of 0\.025499 ETH per swap\. It is a limit of the protocol, not of this maker/);
    await page.waitForTimeout(3000);
    expect(tab.eth!.signed).toBe(prompts);
    expect((await capsOf(w, 'eth')).openValue).toBe(base.openValue);

    // Exactly at the cap.
    await w.maker.start();
    await setCaps('eth', amount, 1000n * ETH);
    await offered('eth', HALF);
    const c0 = await counters(w.maker, 'ethereum');
    const { ref } = await uiLockBuy(tab, w, { market: 'eth', xmr: '0.5' });
    expect((await readSwap(w, ref))!.amount).toBe(amount);
    expect((await capsOf(w, 'eth')).openValue).toBe(base.openValue + amount);
    await untilState(w, ref, 'NOTICED');
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(2);
    const noticed = (await readSwap(w, ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
    await untilState(w, ref, 'DONE');
    expect((await capsOf(w, 'eth')).openValue).toBe(base.openValue);
    expect(counterDelta(c0, await counters(w.maker, 'ethereum'))).toEqual({ locks: 1, approvals: 1, notices: 1, readies: 1, completed: 1 });
    await wide('eth');
    await w.mine(12);
    await page.goto(w.ui.url);
    expectClean(w, [tab]);
  }));
});

describe('C-2, invariant 3: admin and maker switches gate only new exposure', () => {
  for (const chain of ['solana', 'ethereum'] as const) {
    const [native, usdc]: [Market, Market] = chain === 'solana' ? ['sol', 'usdc_sol'] : ['eth', 'usdc_eth'];
    it(`${chain}: with swaps open in both directions, every cap is set to zero, the maker is paused (both pause bits on Solana) both epochs are bumped and the fee is raised to its ceiling; one swap still completes, one still refunds with the maker recovering its XMR, a sale still pays out; nothing new opens; the open value returns to zero exactly`, scenario(() => w, async () => {
      const c0 = await counters(w.maker, chain);
      const [n0, u0] = [await capsOf(w, native), await capsOf(w, usdc)];
      expect(n0.openValue).toBe(0n);
      expect(u0.openValue).toBe(0n);
      // Three swaps: a purchase that will complete, a purchase the taker will refund, and a sale (take + fund) that will complete.
      for (const m of [native, usdc]) await offered(m, QUARTER);
      await offered(native, QUARTER, 1);
      const completes = await taker.open(native, 0, QUARTER);
      const refunds = await taker.open(usdc, 0, QUARTER);
      const sale = await taker.open(native, 1, QUARTER);
      await untilPhase(w, completes.ref, 'xmr_relayed');
      await untilPhase(w, refunds.ref, 'xmr_relayed');
      await untilState(w, sale.ref, 'ACTIVE');
      expect((await capsOf(w, native)).openValue).toBe(completes.amount + sale.amount + sale.deposit);
      expect((await capsOf(w, usdc)).openValue).toBe(refunds.amount);

      // ---- every switch an admin or a maker has
      if (chain === 'solana') {
        await w.sol.setCaps([0n, 0n], [0n, 0n]);
        const p = w.sol.client.program;
        // Both pause bits: the owner's and the operator's.
        await w.sol.send([p.setPaused(w.maker.solOperator.publicKey, w.maker.makerPda, true)], [w.maker.solOperator]);
        await w.sol.send([p.setPaused(w.maker.solOwner.publicKey, w.maker.makerPda, true), p.bumpEpochs(w.maker.solOwner.publicKey, w.maker.makerPda, true, true)], [w.maker.solOwner]);
      } else {
        const eth = w.eth!;
        await eth.setCaps(ETH_NATIVE, 0n, 0n);
        await eth.setCaps(eth.usdc, 0n, 0n);
        await eth.send(eth.client.contract.setPaused(true), w.maker.ethOwner);
        await eth.send(eth.client.contract.bumpEpochs(true, true), w.maker.ethOwner);
      }
      // And the fee (Amendment 2): raised to its ceiling while these swaps, opened at no fee, are still open.
      const treasury0 = chain === 'solana' ? await w.sol.treasury() : await w.eth!.treasuryAccrued();
      if (chain === 'solana') await w.sol.setFee(5);
      else await w.eth!.setFee(5);
      // Nothing new is invited: the daemon withdraws every offer and quote of this chain.
      await waitFor('the daemon to stop offering', async () => (await daemonCaps()).offers.filter((o) => chainOf(o.market as Market) === chain).every((o) => !o.enabled), { timeoutMs: 90_000, context: daemonCaps });

      // ---- exits: all of them run to their end
      await w.mine(2);
      // 1. the purchase completes: ready by the taker, claim by the paused maker's daemon
      const s1 = (await taker.must(completes));
      await advanceTo(w, s1, deadlines(s1).tReadyMin!);
      expect((await taker.verify(completes)).ok).toBe(true);
      await taker.call(completes, { name: 'set_ready' });
      await untilState(w, completes.ref, 'DONE');
      // 2. the other purchase is refunded with the taker's key; the daemon takes its XMR back
      await taker.refund(refunds);
      await untilState(w, refunds.ref, 'HOLD');
      // 3. the sale: the taker pays the joint address, announces, the daemon sets ready, the taker claims
      const address = await taker.payAddress(sale);
      const paid = await w.takerWallet.pay(address, QUARTER);
      await taker.postNotice(sale, paid);
      await w.mine(2);
      const s3 = await taker.must(sale);
      await advanceTo(w, s3, deadlines(s3).tReadyMin!);
      await untilState(w, sale.ref, 'READY');
      await taker.claim(sale);
      await waitFor('the sale settled', async () => ['DONE', 'closed'].includes(await swapState(w, sale.ref)), { timeoutMs: 60_000, context: () => swapState(w, sale.ref) });

      expect((await capsOf(w, native)).openValue).toBe(0n);
      expect((await capsOf(w, usdc)).openValue).toBe(0n);
      // Every swap settled at the fee it opened with (none): the treasury did not change.
      expect(chain === 'solana' ? await w.sol.treasury() : await w.eth!.treasuryAccrued()).toEqual(treasury0);
      if (chain === 'solana') await w.sol.setFee(0);
      else await w.eth!.setFee(0);
      const delta = counterDelta(c0, await counters(w.maker, chain));
      expect(delta).toMatchObject({ locks: 2, takes: 1, completed: 2, taker_refunds_noticed: 1 });
      // The maker's XMR of the refunded swap comes back to its wallet (the sweep needs ten blocks).
      await w.mine(10);
      await waitFor('the daemon to recover its XMR', async () => (await w.maker.swapDetail(refunds.ref)).sweep_txid, { timeoutMs: 180_000, context: () => w.maker.swapDetail(refunds.ref) });
      await w.mine(1);

      // ---- back to an open protocol for whatever follows
      if (chain === 'solana') {
        const p = w.sol.client.program;
        await w.sol.send([p.setPaused(w.maker.solOperator.publicKey, w.maker.makerPda, false)], [w.maker.solOperator]);
        await w.sol.send([p.setPaused(w.maker.solOwner.publicKey, w.maker.makerPda, false)], [w.maker.solOwner]);
        await w.sol.setCaps([WIDE_CAPS.sol[0], WIDE_CAPS.usdc[0]], [WIDE_CAPS.sol[1], WIDE_CAPS.usdc[1]]);
      } else {
        await w.eth!.send(w.eth!.client.contract.setPaused(false), w.maker.ethOwner);
        await wide('eth');
        await wide('usdc_eth');
      }
      await waitFor('the daemon to offer again', async () => (await daemonCaps()).offers.filter((o) => chainOf(o.market as Market) === chain).every((o) => o.enabled), { timeoutMs: 180_000, context: daemonCaps });
      expectClean(w);
    }));
  }
});
