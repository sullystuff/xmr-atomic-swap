// Amendment 1, the keyless freeze in the sell direction (SPEC 11.6 "Sell direction"; scenario
// Z-3): the maker-downtime mitigation. The real daemon is pointed at the REAL watcher service
// (`[watcher]` in its configuration), names it when it funds a take, and hands it the swap. The
// daemon is then killed across the taker's claim-open time while the taker's announced XMR lock
// is false. With the watcher the escrow survives; the control without one shows the loss.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hex } from '@xmrswap/sdk';
import { SdkTaker } from '../src/taker.js';
import { type TakerTab, openTab } from '../src/ui.js';
import { XMR, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { balances, consolePage, counterDelta, counters, deadlines, expectClean, readSwap, scenario, swapState, track, untilState } from './helpers.js';

let w: World;
let taker: SdkTaker;
let consoleTab: TakerTab;
const HALF = XMR / 2n;

beforeAll(async () => {
  w = await startWorld({
    ethereum: false,
    watcher: true,
    inventoryBlocks: 12,
    // Buying XMR for USDC the maker allows a 24-hour pause and has a watcher; buying it for SOL it allows none (the control).
    makers: [({ watcher }) => ({ watcher: { url: watcher!.url, solanaKey: watcher!.solana }, markets: { usdc_sol: { sell_xmr: {}, buy_xmr: { freeze_window_hours: 24 } }, sol: { sell_xmr: {}, buy_xmr: {} } } })],
  });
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

describe('Z-3: the maker\'s daemon is down while a taker with a false lock notice waits for its claim to open', () => {
  it('with the maker\'s watcher: the daemon names the real service at fund and registers the swap; killed; the false notice; the service pauses the swap at the cutoff; the taker\'s claim at its claim-open time is refused; the restarted daemon refunds inside the pause; the escrow is intact and the take deposit returns at once', scenario(() => w, async () => {
    const c0 = await counters(w.maker, 'solana');
    const b0 = await balances(w, 'usdc_sol');
    const fee0 = await w.watcher!.solBalance();
    const o = await taker.open('usdc_sol', 1, HALF);
    await untilState(w, o.ref, 'ACTIVE');
    const funded = (await readSwap(w, o.ref))!;
    // Named at fund, by the daemon; the service has the swap on file and the daemon holds its signed acknowledgement.
    expect(funded.watcherAddress).toBe(w.watcher!.solana);
    const detail = await waitFor('the daemon to hold the watcher\'s acknowledgement', async () => {
      const d = await w.maker.swapDetail(o.ref);
      return d.watcher_ack ? d : null;
    }, { timeoutMs: 90_000, context: async () => ({ detail: await w.maker.swapDetail(o.ref), watcher: await w.maker.api('GET', '/api/watcher') }) });
    expect(detail.watcher_ack.watcher).toBe(w.watcher!.solana);
    expect(detail.extras).toMatchObject({ watcher: w.watcher!.solana, freeze_window_secs: 86_400 });
    expect(await w.watcher!.watch(hex(funded.swapRef))).toMatchObject({ status: 'watching', freeze_transactions: [] });
    const ws = await w.maker.api<{ status: { url: string; reachable: boolean; solana: string; watching: number }; acks: { ref: string; open: boolean }[] }>('GET', '/api/watcher');
    expect(ws.status).toMatchObject({ url: w.watcher!.url, reachable: true, solana: w.watcher!.solana });
    expect(ws.acks.some((a) => a.ref === o.ref && a.open)).toBe(true);
    // The console shows the maker's watcher and that this swap is in its hands.
    const cp = await consolePage(consoleTab, w.maker, `swaps/${o.ref}`);
    const card = cp.locator('section').filter({ has: cp.getByRole('heading', { name: 'Watcher for this swap', exact: true }) }).first();
    await card.waitFor({ timeout: 30_000 });
    console.log(`[watcher-sell] console watcher card:\n${await card.innerText()}`);
    expect(await card.innerText()).toContain(w.watcher!.solana.slice(0, 6));

    // ---- the daemon goes down
    await w.maker.kill();
    // The taker announces a payment that does not exist.
    await taker.postNotice(o, randomBytes(32).toString('hex'));
    const noticed = (await readSwap(w, o.ref))!;
    const d = deadlines(noticed);
    await w.sol.warpTo(d.tCut! - 1n);
    await new Promise((r) => setTimeout(r, 4000));
    expect(await swapState(w, o.ref)).toBe('NOTICED');
    await w.sol.warpTo(d.tCut!);
    await untilState(w, o.ref, 'FROZEN', 60_000);
    const frozen = (await readSwap(w, o.ref))!;
    expect(frozen.tFreeze! <= d.tCo! - 300n).toBe(true);
    const spent = fee0 - (await w.watcher!.solBalance());
    expect(spent > 0n && spent <= 10_000n).toBe(true);
    // ---- the taker's claim-open time passes with the daemon still down: the claim is refused
    await w.sol.warpTo(d.tCo! + 60n);
    await expect(taker.claim(o)).rejects.toThrow();
    expect(await swapState(w, o.ref)).toBe('FROZEN');

    // ---- hours later the daemon is back, inside the pause
    await w.sol.warpTo(d.tCo! + 6n * 3600n);
    await w.maker.start();
    await waitFor('the daemon\'s refund', async () => ['DONE', 'closed'].includes(await swapState(w, o.ref)), { timeoutMs: 120_000, context: () => w.maker.swapDetail(o.ref) });
    // The escrow is back with the operator, the take deposit with the taker (at once: it can never be held after a pause), the treasury got nothing.
    const b1 = await balances(w, 'usdc_sol');
    expect(b1.makerOperator).toBe(b0.makerOperator);
    expect(b1.taker).toBe(b0.taker);
    expect(b1.treasury).toBe(b0.treasury);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toEqual({ takes: 1, approvals: 1, notices: 1, freezes: 1, backouts_after_freeze: 1 });
    const f = await w.maker.api<{ freezes: { ref: string; frozen_by: string; direction: string }[] }>('GET', '/api/freezes');
    expect(f.freezes.find((x) => x.ref === o.ref)).toMatchObject({ direction: 'B', frozen_by: 'maker_watcher' });
    expect((await w.watcher!.watch(hex(funded.swapRef)))!.status).toBe('frozen');
    expectClean(w);
  }));

  it('the control, without a watcher (an offer with no freeze window): the same downtime and the same false notice, and the taker takes the escrow at its claim-open time without having paid any XMR', scenario(() => w, async () => {
    const c0 = await counters(w.maker, 'solana');
    const b0 = await balances(w, 'sol');
    const o = await taker.open('sol', 1, HALF);
    await untilState(w, o.ref, 'ACTIVE');
    const funded = (await readSwap(w, o.ref))!;
    expect(funded.watcherAddress).toBeNull();
    expect(await w.watcher!.watch(hex(funded.swapRef))).toBeNull();
    await w.maker.kill();
    await taker.postNotice(o, randomBytes(32).toString('hex'));
    const noticed = (await readSwap(w, o.ref))!;
    const d = deadlines(noticed);
    await w.sol.warpTo(d.tCo! - 1n);
    await expect(taker.claim(o)).rejects.toThrow();
    expect(await swapState(w, o.ref)).toBe('NOTICED');
    await w.sol.warpTo(d.tCo!);
    await taker.claim(o);
    await waitFor('the claim settled', async () => ['DONE', 'closed'].includes(await swapState(w, o.ref)));
    // The loss: the operator's escrow is gone, and no XMR was ever paid for it.
    const b1 = await balances(w, 'sol');
    expect(b0.makerOperator - b1.makerOperator >= o.amount).toBe(true);
    expect(b1.treasury - b0.treasury).toBe((o.amount * 5n) / 10_000n);
    await w.maker.start();
    await waitFor('the restarted daemon to have seen the outcome', async () => ['DONE', 'NONE'].includes((await w.maker.swapDetail(o.ref)).state), { timeoutMs: 90_000, context: () => w.maker.swapDetail(o.ref) });
    const delta = counterDelta(c0, await counters(w.maker, 'solana'));
    expect(delta['takes']).toBe(1);
    expect(delta['freezes']).toBeUndefined();
    expect(delta['backouts_after_freeze']).toBeUndefined();
    console.log(`[watcher-sell] control counters: ${JSON.stringify(delta)}`);
    expectClean(w);
  }));
});
