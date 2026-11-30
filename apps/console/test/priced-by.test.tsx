/** Which source is pricing each offer right now (the daemon's A17), and the wait for a pool's averaging window. */
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../src/api/client.js';
import { getPath, parseToml } from '../src/lib/config/toml.js';
import { MOCK_TOKEN, MockDaemon } from '../src/mock/daemon.js';
import { DEFAULT_TOML, REF } from '../src/mock/fixtures.js';
import { mockFetch } from '../src/mock/transport.js';
import { PRICE_WAIT_CODES, type PriceWait } from '../src/api/extensions.js';
import { offerBadge, priceWaitBadge } from '../src/pages/market.js';
import { T0, mount, text } from './harness.js';

const READY = DEFAULT_TOML.replace('token = "<wXMR token address>"\npool = "<pool address>"', 'token = "WXMRexampleToken"\npool = "PoolExample"\nbase_vault = "BaseVaultExample"\nquote_vault = "QuoteVaultExample"');
const rowOf = (table: HTMLElement, head: string): HTMLElement => within(table).getAllByRole('row').find((r) => text(r).startsWith(head)) as HTMLElement;

describe('offer views: source fields', () => {
  it('carry the file’s choice and the source in use, including a fallback and no price', async () => {
    const daemon = new MockDaemon({ toml: READY });
    const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(daemon) });
    const sol = async () => (await client.call('offers')).offers.find((o) => o.market === 'sol' && o.direction === 'sell_xmr');
    expect(await sol()).toMatchObject({ source: 'wxmr_pool', fallbacks: ['coingecko'], cross_check: 'coinmarketcap', priced_by: 'wxmr_pool', price_unit: 'usd', enabled: true });
    // The pool's time-weighted price is not there until its window has filled: the fallback prices meanwhile.
    daemon.poolWindow('wxmr_pool', { have: 120, of: 300 });
    expect(await sol()).toMatchObject({ source: 'wxmr_pool', priced_by: 'coingecko', enabled: true });
    daemon.poolWindow('wxmr_pool', null);
    expect((await sol())?.priced_by).toBe('wxmr_pool');
  });
  it('report no price, with the reason, when the only source is a pool whose window is still filling', async () => {
    const only = '[pricing.sources.wxmr_pool]\ntoken = "T"\npool = "P"\nbase_vault = "B"\nquote_vault = "Q"\n[liquidity]\noutput_ladder = [{ size_xmr = 5, count = 4 }]\n[daemon]\nmode = "live"\n[markets.usdc_sol.sell_xmr]\nenabled = true\nsource = "wxmr_pool"\n';
    const daemon = new MockDaemon({ toml: only, now: () => T0 });
    const client = new DaemonClient({ token: MOCK_TOKEN, fetch: mockFetch(daemon) });
    daemon.poolWindow('wxmr_pool', { have: 40, of: 300 });
    const o = (await client.call('offers')).offers.find((x) => x.market === 'usdc_sol' && x.direction === 'sell_xmr');
    expect(o).toMatchObject({ enabled: false, live: false, priced_by: null, source: 'wxmr_pool', fallbacks: [], cross_check: null, price_tiers: [] });
    // What the daemon really says there (BUG-6): its reason is "no reference price", and the code for why is beside it.
    expect(o?.disabled_reason).toBe('no reference price: wxmr_pool: the averaging window is not filled yet (40 of 300 s)');
    expect([o?.state, o?.disabled_code, o?.cap]).toEqual(['waiting', 'price_waiting', null]);
    expect(o?.terms.enabled).toBe(true);
    expect(o?.price_wait).toEqual({
      code: 'averaging_window',
      source: 'wxmr_pool',
      message: 'the averaging window is not filled yet (40 of 300 s)',
      filled_secs: 40,
      window_secs: 300,
      ready_at: T0 + 260,
      tried: [{ source: 'wxmr_pool', code: 'averaging_window', message: 'the averaging window is not filled yet (40 of 300 s)' }],
    });
    daemon.poolWindow('wxmr_pool', null);
    expect((await client.call('offers')).offers.find((x) => x.market === 'usdc_sol' && x.direction === 'sell_xmr')).toMatchObject({ enabled: true, priced_by: 'wxmr_pool', price_wait: null, state: 'live', disabled_code: null });
  });
  it('has a badge for every code of the contract, and none of them is "Off"', () => {
    const badges = PRICE_WAIT_CODES.map((code) => priceWaitBadge({ code, source: 's', message: 'm' }));
    expect(badges).toEqual(['Waiting for a price', 'Paused by a guardrail', 'Price source down', 'Pool below minimum liquidity', 'Paused by a guardrail', 'Paused by a guardrail', 'Paused by a guardrail', 'Configuration problem', 'No price']);
  });
});

describe('Offers page: priced by, now', () => {
  it('shows the source pricing each offer, and flags a fallback in use', async () => {
    // In the mock's own file the pool's addresses are placeholders, so the SOL market runs on its fallback.
    mount('#/offers');
    const table = await screen.findByRole('table', { name: 'Offers' });
    expect(text(rowOf(table, 'SOLSell XMR'))).toContain('CoinGecko Fallback in useprimary wXMR pool is unavailable · checked against CoinMarketCap');
    expect(text(rowOf(table, 'USDC-SOLSell XMR'))).toContain('CoinGecko then CoinMarketCap · checked against CoinMarketCap');
    expect(text(rowOf(table, 'USDC-ETHSell XMR'))).toContain('CoinGecko no fallback · checked against CoinMarketCap');
    expect(text(rowOf(table, 'ETHSell XMR'))).toContain('not offered');
  });

  it('shows the pool as the pricing source when it is the primary and readable', async () => {
    mount('#/offers', { toml: READY });
    const table = await screen.findByRole('table', { name: 'Offers' });
    const row = text(rowOf(table, 'SOLSell XMR'));
    expect(row).toContain('wXMR pool then CoinGecko · checked against CoinMarketCap');
    expect(row).not.toContain('Fallback in use');
  });

  it('makes "no price yet" a visible state while the pool’s averaging window fills, then shows the price', async () => {
    const only = '[pricing.sources.wxmr_pool]\ntoken = "T"\npool = "P"\nbase_vault = "B"\nquote_vault = "Q"\n[liquidity]\noutput_ladder = [{ size_xmr = 5, count = 4 }]\n[daemon]\nmode = "live"\n[markets.usdc_sol.sell_xmr]\nenabled = true\nsource = "wxmr_pool"\n';
    const m = mount('#/offers', { toml: only, prepare: (d) => d.poolWindow('wxmr_pool', { have: 40, of: 300 }) });
    const table = await screen.findByRole('table', { name: 'Offers' });
    const row = (): HTMLElement => rowOf(table, 'USDC-SOLSell XMR');
    expect(text(within(row()).getByTestId('no-price'))).toBe('No pricewXMR pool: the pool’s averaging window is still filling (40 of 300 s); quoting starts by itself in 4m 20s.');
    expect(within(row()).getByTestId('price-wait').getAttribute('data-code')).toBe('averaging_window');
    // Never "Off": the badge says it is waiting, and the daemon's own reason stands beside it word for word.
    const status = within(row()).getAllByRole('cell')[0] as HTMLElement;
    expect(text(status)).toBe('Waiting for a priceno reference price: wxmr_pool: the averaging window is not filled yet (40 of 300 s)');
    // The window fills: the daemon pushes, and the offer shows its source and price.
    act(() => m.daemon.poolWindow('wxmr_pool', null));
    await waitFor(() => expect(within(row()).queryByTestId('no-price')).toBeNull());
    expect(text(row())).toContain('Live');
    expect(text(row())).toContain('wXMR pool no fallback · no cross-check');
    expect(text(row())).toContain('420.597 USDC');
  });
});

describe('Offers page: why an offer has no price, from the daemon’s code (BUG-6)', () => {
  const ONLY = '[pricing.sources.wxmr_pool]\ntoken = "T"\npool = "P"\nbase_vault = "B"\nquote_vault = "Q"\nmin_liquidity_usd = 50000\n[liquidity]\noutput_ladder = [{ size_xmr = 5, count = 4 }]\n[daemon]\nmode = "live"\n[markets.usdc_sol.sell_xmr]\nenabled = true\nsource = "wxmr_pool"\nfallbacks = ["coingecko"]\n';
  const statusCell = (table: HTMLElement): HTMLElement => within(rowOf(table, 'USDC-SOLSell XMR')).getAllByRole('cell')[0] as HTMLElement;
  const noPrice = (table: HTMLElement): HTMLElement => within(rowOf(table, 'USDC-SOLSell XMR')).getByTestId('no-price');

  it('counts the wait down from ready_at', async () => {
    const realSet = globalThis.setInterval;
    const ticks: (() => void)[] = [];
    globalThis.setInterval = ((fn: () => void) => (ticks.push(fn), 0)) as unknown as typeof setInterval;
    try {
      const m = mount('#/offers', { toml: ONLY.replace('fallbacks = ["coingecko"]\n', ''), prepare: (d) => d.poolWindow('wxmr_pool', { have: 0, of: 150 }) });
      const table = await screen.findByRole('table', { name: 'Offers' });
      expect(text(noPrice(table))).toContain('(0 of 150 s); quoting starts by itself in 2m 30s.');
      m.advance(100);
      act(() => ticks.forEach((t) => t()));
      expect(text(noPrice(table))).toContain('quoting starts by itself in 50s.');
      m.advance(100);
      act(() => ticks.forEach((t) => t()));
      expect(text(noPrice(table))).toContain('quoting starts by itself in a moment.');
    } finally {
      globalThis.setInterval = realSet;
    }
  });

  it('says a source is down, with the primary and each fallback that was tried', async () => {
    mount('#/offers', {
      toml: ONLY,
      prepare: (d) => {
        d.sourceFault('wxmr_pool', { code: 'unavailable', message: 'the RPC endpoint timed out' });
        d.sourceFault('coingecko', { code: 'unavailable', message: 'HTTP 429 from the API' });
      },
    });
    const table = await screen.findByRole('table', { name: 'Offers' });
    expect(text(statusCell(table))).toBe('Price source downno reference price: coingecko: HTTP 429 from the API');
    expect(text(noPrice(table))).toBe('No priceCoinGecko does not answer: HTTP 429 from the APIPrimary wXMR pool: the RPC endpoint timed outFallback CoinGecko: HTTP 429 from the API');
    expect(within(noPrice(table)).getAllByRole('listitem').map((li) => li.getAttribute('data-code'))).toEqual(['unavailable', 'unavailable']);
    expect(within(rowOf(table, 'USDC-SOLSell XMR')).getByTestId('offer-state').getAttribute('data-state')).toBe('no_price');
  });

  it('says the stale price pause stopped quoting, with its setting linked', async () => {
    mount('#/offers', { toml: ONLY.replace('fallbacks = ["coingecko"]\n', ''), prepare: (d) => d.sourceFault('wxmr_pool', { code: 'stale', message: 'the last sample is 95 s old' }) });
    const table = await screen.findByRole('table', { name: 'Offers' });
    expect(text(statusCell(table))).toBe('Paused by a guardrailno reference price: wxmr_pool: the last sample is 95 s old');
    expect(within(rowOf(table, 'USDC-SOLSell XMR')).getByTestId('offer-state').getAttribute('data-state')).toBe('paused');
    expect(text(noPrice(table))).toBe('No priceQuoting is paused by the stale price pause: wXMR pool has no fresh price: the last sample is 95 s old guardrails.stale_pause, under GuardrailsPrimary wXMR pool: the last sample is 95 s old');
    expect(within(noPrice(table)).getByRole('link').getAttribute('href')).toBe('#/config/guardrails');
  });

  it('says the pool is below the minimum liquidity, with the setting linked', async () => {
    mount('#/offers', { toml: ONLY.replace('fallbacks = ["coingecko"]\n', ''), prepare: (d) => d.sourceFault('wxmr_pool', { code: 'below_min_liquidity', message: 'the pool holds 31,200 USD; the minimum is 50,000 USD' }) });
    const table = await screen.findByRole('table', { name: 'Offers' });
    expect(text(statusCell(table))).toBe('Pool below minimum liquidityno reference price: wxmr_pool: the pool holds 31,200 USD; the minimum is 50,000 USD');
    expect(text(noPrice(table))).toBe('No pricewXMR pool: the pool is below your minimum liquidity, so it gives no price. the pool holds 31,200 USD; the minimum is 50,000 USD Minimum pool liquidity, under Price sources');
    expect(within(noPrice(table)).getByRole('link').getAttribute('href')).toBe('#/config/pricing');
  });

  it.each([
    ['disagreement', 'the disagreement pause', 'guardrails.disagreement_pause', 'coingecko and coinmarketcap differ by 4.1%'],
    ['volatility_pause', 'the volatility pause', 'guardrails.volatility_pause', 'the price moved 6.2% in 60 s'],
    ['price_band', 'the hard price band', 'guardrails.price_band_usd', '612.00 USD per XMR is outside 100 to 600'],
  ] as const)('says quoting is paused by the %s guardrail, with its setting linked', async (code, name, key, message) => {
    const m = mount('#/offers', { prepare: (d) => d.guardrail({ code, message }) });
    const table = await screen.findByRole('table', { name: 'Offers' });
    expect(text(statusCell(table))).toBe(`Paused by a guardrailguardrail: ${code}`);
    expect(text(noPrice(table))).toBe(`No priceQuoting is paused by ${name}: ${message} ${key}, under Guardrails`);
    expect(within(noPrice(table)).getByRole('link').getAttribute('href')).toBe('#/config/guardrails');
    expect((await m.client.call('status')).paused.guardrails).toEqual([code]);
    // An offer the file switches off stays "Off", whatever the guardrails do.
    expect(text(within(rowOf(table, 'ETHSell XMR')).getAllByRole('cell')[0] as HTMLElement)).toBe('Offswitched off');
    // It lets go: the offers are live again.
    act(() => m.daemon.guardrail(null));
    await waitFor(() => expect(text(statusCell(table))).toBe('Live'));
  });

  it('names a configuration that gives the offer no price, and shows any other reason word for word', async () => {
    const m = mount('#/offers', { toml: ONLY.replace('fallbacks = ["coingecko"]\n', ''), prepare: (d) => d.sourceFault('wxmr_pool', { code: 'missing_price', message: 'USDC-SOL needs XMR/USD; wxmr_pool gives XMR/SOL and nothing gives SOL/USD' }) });
    const table = await screen.findByRole('table', { name: 'Offers' });
    expect(text(statusCell(table))).toBe('Configuration problemno reference price: wxmr_pool: USDC-SOL needs XMR/USD; wxmr_pool gives XMR/SOL and nothing gives SOL/USD');
    expect(text(noPrice(table))).toBe('No priceThe configuration gives this offer no usable price: USDC-SOL needs XMR/USD; wxmr_pool gives XMR/SOL and nothing gives SOL/USD Price sources in Configuration');
    act(() => m.daemon.sourceFault('wxmr_pool', { code: 'other', message: 'Averaging window? No price. Switched off? Paused.' }));
    // Words that the old pattern matching would have misread are shown as they are.
    await waitFor(() => expect(text(noPrice(table))).toBe('No priceAveraging window? No price. Switched off? Paused.'));
    expect(text(statusCell(table))).toBe('No priceno reference price: wxmr_pool: Averaging window? No price. Switched off? Paused.');
  });

  it('shows an older daemon’s disabled_reason word for word, and reads nothing into it', async () => {
    // No `price_wait`, `state`, `disabled_code` or `cap`: only the text, which says things the console once matched on.
    const m = mount('#/offers', { toml: ONLY.replace('fallbacks = ["coingecko"]\n', ''), prepare: (d) => d.poolWindow('wxmr_pool', { have: 40, of: 300 }) });
    const table = await screen.findByRole('table', { name: 'Offers' });
    await waitFor(() => expect(text(statusCell(table))).toBe('Waiting for a priceno reference price: wxmr_pool: the averaging window is not filled yet (40 of 300 s)'));
    const older = m.daemon.handle.bind(m.daemon);
    m.daemon.handle = ((req: Parameters<typeof older>[0]) => {
      const res = older(req);
      if (req.path === '/api/offers' && res.status === 200) {
        const body = res.body as { offers: { price_wait?: unknown; state?: unknown; disabled_code?: unknown; cap?: unknown; disabled_reason?: string; enabled: boolean; terms: { enabled: boolean } }[] };
        for (const o of body.offers) {
          delete o.price_wait;
          delete o.state;
          delete o.disabled_code;
          delete o.cap;
          if (!o.enabled && o.terms.enabled) o.disabled_reason = 'wxmr_pool: the averaging window is not filled yet (40 of 300 s), no price, Paused';
        }
      }
      return res;
    }) as typeof older;
    act(() => m.daemon.poolWindow('wxmr_pool', { have: 41, of: 300 }));
    await waitFor(() => expect(text(statusCell(table))).toBe('Not publishedwxmr_pool: the averaging window is not filled yet (40 of 300 s), no price, Paused'));
    expect(within(rowOf(table, 'USDC-SOLSell XMR')).queryByTestId('no-price')).toBeNull();
    expect(text(rowOf(table, 'USDC-SOLSell XMR'))).toContain('none right now');
  });

  it('shows Paused from the daemon’s pause flag, with its reason beside it', async () => {
    const m = mount('#/offers');
    const table = await screen.findByRole('table', { name: 'Offers' });
    await m.client.call('pause');
    await waitFor(() => expect(text(statusCell(table))).toBe('Pausedpaused'));
    expect(text(within(rowOf(table, 'ETHSell XMR')).getAllByRole('cell')[0] as HTMLElement)).toBe('Offswitched off');
  });

  it('opens Configuration at the section a link names', async () => {
    const seen: string[] = [];
    const real = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this.id);
    };
    try {
      mount('#/config/guardrails');
      await screen.findByRole('region', { name: 'Guardrails' });
      await waitFor(() => expect(seen).toContain('cfg-guardrails'));
    } finally {
      Element.prototype.scrollIntoView = real;
    }
  });
});

describe('Dashboard: pricing now', () => {
  it('lists the enabled offers with the source in use, marking a fallback and a missing price', async () => {
    const m = mount('', { toml: READY });
    const card = await screen.findByRole('region', { name: 'Pricing now' });
    const table = await within(card).findByRole('table', { name: 'Pricing now' });
    expect(within(table).getAllByRole('row').slice(1).map((r) => text(within(r).getByRole('rowheader')))).toEqual(['USDC-SOL · Sell XMR', 'USDC-SOL · Buy XMR', 'SOL · Sell XMR', 'USDC-ETH · Sell XMR']);
    expect(text(rowOf(table, 'SOL · Sell XMR'))).toContain('wXMR pool');
    act(() => m.daemon.poolWindow('wxmr_pool', { have: 10, of: 300 }));
    await waitFor(() => expect(text(rowOf(table, 'SOL · Sell XMR'))).toContain('CoinGecko Fallback in useprimary wXMR pool is unavailable'));
    expect(within(card).getByRole('link', { name: 'All offers' }).getAttribute('href')).toBe('#/offers');
  });
  it('shows an offer that is waiting for a price rather than dropping it', async () => {
    const only = '[pricing.sources.wxmr_pool]\ntoken = "T"\npool = "P"\nbase_vault = "B"\nquote_vault = "Q"\n[liquidity]\noutput_ladder = [{ size_xmr = 5, count = 4 }]\n[daemon]\nmode = "live"\n[markets.usdc_sol.sell_xmr]\nenabled = true\nsource = "wxmr_pool"\n';
    mount('', { toml: only, empty: true, prepare: (d) => d.poolWindow('wxmr_pool', { have: 40, of: 300 }) });
    const table = await within(await screen.findByRole('region', { name: 'Pricing now' })).findByRole('table', { name: 'Pricing now' });
    expect(text(within(table).getByTestId('no-price'))).toContain('the pool’s averaging window is still filling (40 of 300 s); quoting starts by itself in 4m 20s.');
  });
});

describe('both pools are editable', () => {
  it('has token, pool and reserve addresses, quote, minimum liquidity and averaging window for each', async () => {
    const m = mount('#/config', { toml: READY });
    const pricing = await screen.findByRole('region', { name: 'Price sources' });
    for (const label of ['Token address', 'Pool address', 'wXMR reserve account', 'Quote reserve account', 'Quote asset', 'Minimum pool liquidity', 'Averaging window']) expect(within(pricing).getAllByLabelText(label), label).toHaveLength(2);
    expect(text(pricing)).toContain('Second wXMR pool on Solana (SOL-quoted by default)');
    // The first pool is USDC-quoted by default, the second SOL-quoted.
    expect((within(pricing).getAllByLabelText('Quote asset') as HTMLSelectElement[]).map((s) => s.value)).toEqual(['usdc', 'sol']);
    expect(text(pricing)).toContain('there is no price until the window has filled. 0 = the last read, with no averaging: one pushed read then sets your price.');
    // Fill in the second pool and save: its section appears in the file.
    const second = { token: 'T2', pool: 'P2', base: 'B2', quote: 'Q2' };
    await m.user.type(within(pricing).getAllByLabelText('Token address')[1] as HTMLElement, second.token);
    await m.user.type(within(pricing).getAllByLabelText('Pool address')[1] as HTMLElement, second.pool);
    await m.user.type(within(pricing).getAllByLabelText('wXMR reserve account')[1] as HTMLElement, second.base);
    await m.user.type(within(pricing).getAllByLabelText('Quote reserve account')[1] as HTMLElement, second.quote);
    await m.user.click(within(screen.getByRole('region', { name: 'Save configuration' })).getByRole('button', { name: 'Validate and save' }));
    await waitFor(async () => expect(getPath(parseToml((await m.client.call('configGet')).toml), 'pricing.sources.wxmr_pool_sol')).toEqual({ token: 'T2', pool: 'P2', base_vault: 'B2', quote_vault: 'Q2' }));
    // With it configured, the preset prices the SOL market from it and the USDC markets from the first pool.
    await m.user.click(await screen.findByRole('button', { name: 'Quote from the wXMR pool and refill through the wXMR bridge only' }));
    const summary = text(screen.getByTestId('preset-summary'));
    expect(summary).toContain('USDC-SOL Sell XMR (XMR/USD from wxmr_pool)');
    expect(summary).toContain('SOL Sell XMR (XMR/SOL from wxmr_pool_sol)');
    expect(summary).not.toContain('Leaves');
  });
});

describe('codes with fields elsewhere (the daemon’s A31 and A32)', () => {
  const base = { live: false, enabled: false, terms: { enabled: true }, market: 'sol' } as unknown as Parameters<typeof offerBadge>[0];
  it('takes the offer badge from state and disabled_code, whatever the reason text says', () => {
    const badge = (extra: object): string => offerBadge({ ...base, disabled_reason: 'switched off, paused, no price', ...extra } as typeof base, null).label;
    expect(badge({ state: 'waiting', disabled_code: 'price_waiting' })).toBe('Waiting for a price');
    expect(badge({ state: 'paused', disabled_code: 'operator_pause' })).toBe('Paused');
    expect(badge({ state: 'paused', disabled_code: 'price_paused' })).toBe('Paused by a guardrail');
    expect(badge({ state: 'no_price', disabled_code: 'no_price' })).toBe('No price');
    expect(badge({ state: 'no_capacity', disabled_code: 'no_inventory' })).toBe('No capacity: XMR inventory');
    expect(badge({ state: 'no_capacity', disabled_code: 'no_paying_balance' })).toBe('No capacity: paying balance');
    expect(badge({ state: 'cap_reached', disabled_code: 'cap_reached' })).toBe('Stopped by a protocol cap');
    expect(badge({ state: 'caps_unreadable', disabled_code: 'caps_unreadable' })).toBe('Not published: caps unreadable');
    expect(badge({ state: 'off', disabled_code: 'switched_off' })).toBe('Off');
    expect(badge({ state: 'off', disabled_code: 'config' })).toBe('Kept off by the configuration');
    expect(badge({ state: 'live', disabled_code: null, enabled: true })).toBe('Not published yet');
    expect(badge({ state: 'live', disabled_code: null, enabled: true, live: true })).toBe('Live');
  });

  it('lists the transactions a swap is parked for, from stuck[]', async () => {
    const m = mount(`#/swaps/${REF.review}`);
    const list = await screen.findByRole('list', { name: 'Transactions neither confirmed nor dead' });
    expect(text(list)).toContain('post_notice');
    const s = await m.client.call('swap', { params: { ref: REF.review } });
    expect(s.stuck).toEqual([{ intent_id: 'int-37', call: 'post_notice', tx: s.intents[0]?.tx, since: s.intents[0]?.at, reason: s.last_error }]);
    expect((await m.client.call('swap', { params: { ref: REF.done1 } })).stuck).toEqual([]);
  });

  it('puts the watcher’s last error in plain words from its code, with the daemon’s text beside it', async () => {
    const m = mount('#/status', {
      prepare: (d) => {
        d.watcherState = { reachable: false, solana: null, ethereum: null, watching: 0, last_error: 'ECONNREFUSED 127.0.0.1:8787' };
      },
    });
    const card = await screen.findByTestId('watcher-card');
    await waitFor(() => expect(within(card).getByTestId('watcher-error').getAttribute('data-code')).toBe('unavailable'));
    expect(text(within(card).getByTestId('watcher-error'))).toBe('The watcher does not answer.');
    expect(text(card)).toContain('ECONNREFUSED 127.0.0.1:8787');
    act(() => {
      m.daemon.watcherErrorCode = 'key_mismatch';
      m.daemon.setCaps('sol', null);
    });
    await waitFor(() => expect(text(screen.getByTestId('watcher-error'))).toContain('The watcher reports different keys'));
    act(() => {
      m.daemon.watcherErrorCode = 'SomethingNew';
      m.daemon.setCaps('eth', null);
    });
    await waitFor(() => expect(text(screen.getByTestId('watcher-error'))).toBe('The watcher check failed (SomethingNew).'));
  });
});
