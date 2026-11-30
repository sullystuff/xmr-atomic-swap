// The maker chooses its price sources (SPEC "the maker chooses its price sources"): a daemon
// whose ONLY sources are two wXMR pools (USDC-quoted and SOL-quoted), with no cross-check and
// with only the wXMR bridge enabled as a refill venue. The pools are two pairs of token accounts
// created in svm-rpc; nothing else can price anything, and the loopback stand-in for the price
// API must never be asked.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ata, seedSigner } from '@xmrswap/sdk';
import { SdkTaker } from '../src/taker.js';
import { type TakerTab, openTab, text } from '../src/ui.js';
import { SOL, USDC, XMR, fill, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { advanceTo, consolePage, counterDelta, counters, deadlines, expectClean, readSwap, registerRecoverySecrets, scenario, track, uiLockBuy, untilPhase, untilState } from './helpers.js';

let w: World;
let consoleTab: TakerTab;
let started = 0;
const WINDOW = 120;
const pool = seedSigner(fill(240)).publicKey;
const poolSol = seedSigner(fill(241)).publicKey;

beforeAll(async () => {
  w = await startWorld({
    ethereum: false,
    waitOffers: false,
    inventoryBlocks: 12,
    makers: [async ({ sol, priceUrl }) => {
      // Two pools: 1,000 wXMR against 150,000 USDC (150 USDC per XMR), and 1,000 wXMR against 1,500 wrapped SOL (1.5 SOL per XMR).
      const wxmr = await sol.svm.createMint(12, sol.admin.publicKey);
      const wsol = await sol.svm.createMint(9, sol.admin.publicKey);
      await sol.svm.mintTo(wxmr, pool, 1000n * XMR);
      await sol.svm.mintTo(sol.usdc, pool, 150_000n * USDC);
      await sol.svm.mintTo(wxmr, poolSol, 1000n * XMR);
      await sol.svm.mintTo(wsol, poolSol, 1500n * SOL);
      started = Date.now();
      return {
        markets: { usdc_sol: { sell_xmr: { source: 'wxmr_pool' }, buy_xmr: { source: 'wxmr_pool' } }, sol: { sell_xmr: { source: 'wxmr_pool_sol' } } },
        pricingToml: `[pricing]
refresh_seconds = 3
max_age_seconds = 120
cross_check = "none"

# Present only so that a request to a keyed price API, if the daemon ever made one, would land on loopback and be counted.
[pricing.sources.coingecko]
base_url = "${priceUrl}"

[pricing.sources.wxmr_pool]
base_vault = "${ata(pool, wxmr).toBase58()}"
quote_vault = "${ata(pool, sol.usdc).toBase58()}"
average_seconds = ${WINDOW}

[pricing.sources.wxmr_pool_sol]
base_vault = "${ata(poolSol, wxmr).toBase58()}"
quote_vault = "${ata(poolSol, wsol).toBase58()}"
average_seconds = ${WINDOW}
`,
        extraToml: `[rebalance]\nmode = "alert"\n\n[rebalance.venues.wxmr_bridge]\nenabled = true\n`,
      };
    }],
  });
  consoleTab = track(await openTab({ solKey: w.sol.stranger }), true);
});
afterAll(async () => {
  await consoleTab?.close().catch(() => undefined);
  await w?.stop();
  await stopShared();
});

describe('a maker priced by wXMR pools alone', () => {
  it('before the averaging window is full the daemon quotes nothing and the console says the pool\'s averaging window is still filling (formerly BUG-6); then it publishes from the pools, the console names the pool as what prices each offer, and only the wXMR bridge is a refill venue; a USDC purchase in the browser and a SOL purchase complete at the pool prices; no price API was ever asked', scenario(() => w, async () => {
    type OfferRow = { market: string; direction: string; enabled: boolean; source?: string; priced_by?: string | null; disabled_reason?: string; state?: string; price_wait?: { code: string; source: string; filled_secs?: number; window_secs?: number; ready_at?: number } | null };
    // (The route lists every market; this maker's file switches three offers on.)
    const offers = async () => (await w.maker.api<{ offers: OfferRow[] }>('GET', '/api/offers')).offers.filter((o) => o.disabled_reason !== 'switched off');
    // ---- while the window fills
    expect(Date.now() - started).toBeLessThan(WINDOW * 1000 - 10_000);
    const early = await waitFor('the daemon to report its offers', async () => {
      const o = await offers();
      return o.length === 3 && o.every((x) => /averaging window/.test(x.disabled_reason ?? '')) ? o : null;
    }, { timeoutMs: 30_000, context: offers });
    for (const o of early) {
      expect(o.enabled).toBe(false);
      // As a code, not as text to be matched: waiting for the averaging window of its own source, with the progress and when it ends.
      expect(o.state).toBe('waiting');
      expect(o.price_wait).toMatchObject({ code: 'averaging_window', source: o.source, window_secs: 120 });
      expect(o.price_wait!.filled_secs! >= 0 && o.price_wait!.filled_secs! < 120).toBe(true);
      expect(typeof o.price_wait!.ready_at).toBe('number');
      expect(o.disabled_reason).toMatch(/^no reference price: wxmr_pool(_sol)?: the averaging window is not filled yet \(\d+ of 120 s\)/);
    }
    for (const asset of [0, 1]) expect((await w.sol.client.getOffer(w.maker.makerPda, asset, 0))?.enabled ?? 0).toBe(0);
    const cp = await consolePage(consoleTab, w.maker, 'offers');
    // The console says what the maker is waiting for, on each of the three offers (formerly BUG-6), not "off" or "broken".
    const filling = cp.getByText(/the pool’s averaging window is still filling \(\d+ of 120 s\); quoting starts by itself in /);
    await filling.first().waitFor({ timeout: 20_000 });
    expect(await filling.count()).toBe(3);
    const waiting = cp.locator('[data-testid="offer-state"][data-state="waiting"]');
    expect(await waiting.count()).toBe(3);
    expect(await waiting.allInnerTexts()).toEqual(['Waiting for a price', 'Waiting for a price', 'Waiting for a price']);
    // With a countdown to the moment quoting starts, and never as "Off": the only offers shown as off are the five the file switches off.
    expect(await filling.first().innerText()).toMatch(/quoting starts by itself in (\d+m )?\d+s|quoting starts by itself in a moment/);
    expect(await cp.locator('[data-testid="offer-state"][data-state="off"]').count()).toBe(5);

    // ---- the window is full: offers from the pools
    const live = await waitFor('offers priced by the pools', async () => {
      const o = await offers();
      return o.every((x) => x.enabled) ? o : null;
    }, { timeoutMs: (WINDOW + 90) * 1000, intervalMs: 2000, context: offers });
    // By themselves: nothing was touched between the two readings.
    for (const o of live) {
      expect(o.state).toBe('live');
      expect(o.price_wait ?? null).toBeNull();
    }
    expect(live.find((o) => o.market === 'usdc_sol' && o.direction === 'sell_xmr')).toMatchObject({ source: 'wxmr_pool', priced_by: 'wxmr_pool' });
    expect(live.find((o) => o.market === 'sol')).toMatchObject({ source: 'wxmr_pool_sol', priced_by: 'wxmr_pool_sol' });
    const taker = new SdkTaker(w);
    // 150 USDC per XMR and 1.5 SOL per XMR from the reserves, plus the offer's 2%.
    expect((await taker.offer(w.maker, 'usdc_sol', 0)).prices[0]).toBe(153_000_000n);
    expect((await taker.offer(w.maker, 'sol', 0)).prices[0]).toBe(1_530_000_000n);
    expect((await taker.offer(w.maker, 'usdc_sol', 1)).prices[0]).toBe(147_000_000n);
    await cp.reload();
    const table = cp.getByRole('table').filter({ has: cp.getByRole('columnheader', { name: 'Priced by, now' }) }).first();
    await table.waitFor({ timeout: 30_000 });
    await waitFor('the console to name the pools', async () => /wXMR pool \(SOL-quoted\)/.test(await table.innerText()) && /wXMR pool(?! \()/.test(await table.innerText()), { timeoutMs: 30_000, context: () => table.innerText() });
    console.log(`[pool] console offers table:\n${await table.innerText()}`);
    expect(await table.innerText()).not.toMatch(/CoinGecko|CoinMarketCap|Fallback in use/);
    expect(await table.innerText()).toMatch(/priced in SOL directly, no USD figure/);
    const rp = await consolePage(consoleTab, w.maker, 'rebalancing');
    await rp.getByText('Only the wXMR bridge is enabled. That is a complete setup: every refill goes through the bridge, and waits when the bridge is offline or too costly.').first().waitFor({ timeout: 30_000 });

    // ---- swaps at the pool prices
    const c0 = await counters(w.maker, 'solana');
    const tab = track(await openTab({ solKey: w.sol.taker }));
    const { ref, recoveryFile } = await uiLockBuy(tab, w, { market: 'usdc_sol', xmr: '0.5' });
    registerRecoverySecrets(w, recoveryFile, 'pool');
    expect((await readSwap(w, ref))!.amount).toBe(76_500_000n);
    const viaSdk = await taker.open('sol', 0, XMR / 4n);
    expect(viaSdk.amount).toBe(382_500_000n);
    await untilState(w, ref, 'NOTICED');
    // Both locks are out before a block is mined (the notice is on-chain a moment before the XMR leaves).
    await untilPhase(w, ref, 'xmr_relayed');
    await untilPhase(w, viaSdk.ref, 'xmr_relayed');
    await w.mine(2);
    const noticed = (await readSwap(w, ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin!);
    await untilState(w, ref, ['DONE', 'closed']);
    expect((await taker.verify(viaSdk)).ok).toBe(true);
    await taker.call(viaSdk, { name: 'set_ready' });
    await untilState(w, viaSdk.ref, ['DONE', 'closed']);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toEqual({ locks: 2, notices: 2, readies: 2, completed: 2 });
    await w.mine(10);
    await text(tab.page, /Sweep sent, waiting for a block/).waitFor({ timeout: 180_000 });
    await w.mine(1);
    await text(tab.page, 'The XMR is in your wallet').waitFor({ timeout: 90_000 });

    // ---- the pools were the only source: the keyed price API (its loopback stand-in) got no request at all
    expect(w.prices.hits).toBe(0);
    expectClean(w, [tab]);
  }));
});
