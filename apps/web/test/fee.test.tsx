// Amendment 2: the protocol fee is the admin's setting, read from the chain. None on a fresh
// deployment (the beta); pinned into each swap at its open; paid by the claimer (the maker when
// the taker buys XMR, the taker when it sells); refused on-chain above the payer's limit.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FeeAboveMax, ProgramError, init } from '@xmrswap/sdk';
import { FEE_UNREADABLE, feeHeadline, feeStatement, soldSum } from '../src/lib/fee.js';
import { FEE_ABOVE_MAKER_LIMIT, feeAboveMakerLimitText, routerOffer } from '../src/lib/market.js';
import { FeeRefused, feeRefusal } from '../src/lib/open.js';
import { planOrder } from '../src/lib/orders.js';
import { FEE_CEILING, ModelChain, NO_FEE, SOL, XMR, row } from './fakes.js';
import { DEST, makeRig, mount } from './harness.js';

await init();
const TXID = 'cd'.repeat(32);
const AT5 = { feeBps: 5, maxFeeBps: FEE_CEILING };
const disabled = (el: HTMLElement): boolean => (el as HTMLButtonElement).disabled;
const text = (id: string): string => screen.getByTestId(id).textContent ?? '';

async function reviewSell(user: ReturnType<typeof userEvent.setup>, xmr = '1') {
  await user.type(await screen.findByLabelText('XMR to sell'), xmr);
  await user.type(screen.getByLabelText('Your XMR refund address'), DEST);
}
async function reviewBuy(user: ReturnType<typeof userEvent.setup>, xmr = '1') {
  await user.type(await screen.findByLabelText('XMR to buy'), xmr);
  await user.type(screen.getByLabelText('Your XMR address'), DEST);
}
async function confirm(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  await waitFor(() => expect(disabled(screen.getByTestId('lock-button'))).toBe(false));
  await user.click(screen.getByTestId('lock-button'));
  await user.click(within(screen.getByRole('dialog')).getByRole('checkbox'));
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name }));
}
/** Run a sale to its end: the maker funds, the XMR arrives, the maker sets ready, the session key claims. */
async function finishSale(rig: ReturnType<typeof makeRig>, ref: string) {
  rig.chain.maker.fund(ref);
  rig.monero.deposits = [{ txid: TXID, inPool: true, blockHeight: null, amount: XMR }];
  await rig.pass();
  rig.chain.advance(200);
  rig.chain.maker.ready(ref);
  await rig.pass();
}

describe('no protocol fee (a fresh deployment, the beta)', () => {
  it('selling: you receive the whole amount, the page says "none during the beta" with the rule, and the take is bound to a fee of zero', async () => {
    const user = userEvent.setup();
    const rig = makeRig({ rows: [row(1, { direction: 1 })] });
    await mount(rig, `#/swap/new/${rig.rows[0]!.id}`);
    rig.backup();
    await reviewSell(user);
    expect(text('you-receive')).toBe('1.50 SOL');
    expect(screen.getByText('No protocol fee is taken; your deposit comes back with it.')).toBeTruthy();
    expect(text('protocol-fee')).toBe("None during the beta. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
    await waitFor(() => expect(disabled(screen.getByTestId('lock-button'))).toBe(false));
    await user.click(screen.getByTestId('lock-button'));
    expect(text('confirm-fee')).toBe("Protocol fee: none during the beta. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
    await user.click(within(screen.getByRole('dialog')).getByRole('checkbox'));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Post deposit/ }));
    await waitFor(() => expect(rig.requests).toHaveLength(1));
    // The fee on the review screen is the taker's limit.
    expect(rig.requests[0]!.maxFeeBps).toBe(0);
    const [ref, view] = [...rig.chain.swaps.entries()][0]!;
    expect(view.feeBps).toBe(0);
    await screen.findByTestId('swap-page');
    await finishSale(rig, ref);
    // Exactly what was shown is what was paid, and no fee is mentioned as taken.
    const out = await waitFor(() => document.getElementById('sold-outcome')!);
    await waitFor(() => expect(document.getElementById('sold-outcome')!.textContent).toBe('Complete1.50 SOL and your deposit are in your wallet.'));
    void out;
    expect(document.getElementById('sold-outcome')!.textContent).not.toMatch(/fee/i);
  });

  it('buying: the same statement, and what you lock is the price with nothing added', async () => {
    const user = userEvent.setup();
    const rig = makeRig();
    await mount(rig, `#/swap/new/${rig.rows[0]!.id}`);
    rig.backup();
    await reviewBuy(user);
    expect(text('you-pay')).toBe('1.50 SOL');
    expect(text('you-receive')).toBe('1.00 XMR');
    expect(text('protocol-fee')).toMatch(/^None during the beta\./);
    await confirm(user, /^Lock /);
    await waitFor(() => expect(rig.chain.swaps.size).toBe(1));
    const view = [...rig.chain.swaps.values()][0]!;
    expect(view.amount).toBe((150n * SOL) / 100n);
    expect(view.feeBps).toBe(0);
  });
});

describe('a fee in force', () => {
  it('selling: the taker pays it; the figure is this swap\'s, shown with the amount; the swap keeps it when the admin changes the fee later', async () => {
    const user = userEvent.setup();
    const rig = makeRig({ rows: [row(1, { direction: 1 })] });
    rig.chain.feeBps = 5;
    await mount(rig, `#/swap/new/${rig.rows[0]!.id}`);
    rig.backup();
    await reviewSell(user);
    // 1.5 SOL at 0.05% = 0.00075 SOL.
    expect(text('you-receive')).toBe('1.49925 SOL');
    expect(screen.getByText('After the 0.05% protocol fee (0.00075 SOL), which the seller of XMR pays; your deposit comes back with it.')).toBeTruthy();
    expect(text('protocol-fee')).toBe("0.05%. You pay it when selling XMR: 0.00075 SOL is taken out of what you receive. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
    await confirm(user, /^Post deposit/);
    await waitFor(() => expect(rig.requests).toHaveLength(1));
    expect(rig.requests[0]!.maxFeeBps).toBe(5);
    const [ref, view] = [...rig.chain.swaps.entries()][0]!;
    expect(view.feeBps).toBe(5);
    await screen.findByTestId('swap-page');
    // The admin removes the fee while the swap is open: this swap still pays what it opened with.
    rig.chain.feeBps = 0;
    await finishSale(rig, ref);
    await waitFor(() => expect(document.getElementById('sold-outcome')!.textContent).toBe('Complete1.50 SOL, less the 0.05% protocol fee this swap opened with (0.00075 SOL), and your deposit are in your wallet.'));
  });

  it('buying: the maker pays it; what you lock and what you get do not change', async () => {
    const user = userEvent.setup();
    const rig = makeRig();
    rig.chain.feeBps = 5;
    await mount(rig, `#/swap/new/${rig.rows[0]!.id}`);
    rig.backup();
    await reviewBuy(user);
    expect(text('you-pay')).toBe('1.50 SOL');
    expect(text('you-receive')).toBe('1.00 XMR');
    expect(text('protocol-fee')).toBe("0.05%. The maker pays it out of what it receives (0.00075 SOL); it does not change what you pay or what you get. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
    await confirm(user, /^Lock /);
    await waitFor(() => expect(rig.chain.swaps.size).toBe(1));
    expect([...rig.chain.swaps.values()][0]!).toMatchObject({ amount: (150n * SOL) / 100n, feeBps: 5 });
  });

  it('a fee that cannot be read is never shown as a price: selling is blocked and no bound is displayed', async () => {
    const user = userEvent.setup();
    const rig = makeRig({ rows: [row(1, { direction: 1 }, {}, null)], fee: null });
    await mount(rig, `#/swap/new/${rig.rows[0]!.id}`);
    rig.backup();
    await reviewSell(user);
    expect(text('you-receive')).toBe('—');
    expect(text('protocol-fee')).toBe('Not read from the chain.');
    expect(disabled(screen.getByTestId('lock-button'))).toBe(true);
    expect(screen.getAllByText(FEE_UNREADABLE).length).toBeGreaterThan(0);
    await expect(rig.app.openSwap({ row: rig.rows[0]!, xmr: XMR, destination: DEST, acknowledged: true })).rejects.toThrow(/could not be read from the chain/);
    expect(rig.chain.swaps.size).toBe(0);
  });
});

describe('the fee is raised between review and signing (selling)', () => {
  it('nothing is sent and nothing is retried: the new fee and total are shown and the user is asked again', async () => {
    const user = userEvent.setup();
    const rig = makeRig({ rows: [row(1, { direction: 1 })] });
    await mount(rig, `#/swap/new/${rig.rows[0]!.id}`);
    rig.backup();
    await reviewSell(user);
    expect(text('you-receive')).toBe('1.50 SOL');
    await waitFor(() => expect(disabled(screen.getByTestId('lock-button'))).toBe(false));
    await user.click(screen.getByTestId('lock-button'));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('checkbox'));
    // The admin raises the fee after the review, before the signature.
    rig.chain.feeBps = 5;
    await user.click(within(dialog).getByRole('button', { name: /^Post deposit/ }));
    const box = await waitFor(() => {
      const el = document.getElementById('fee-changed');
      expect(el).not.toBeNull();
      return el!;
    });
    // Refused for a limit of zero; no swap exists; one attempt, not two.
    expect(rig.requests).toHaveLength(1);
    expect(rig.requests[0]!.maxFeeBps).toBe(0);
    expect(rig.chain.swaps.size).toBe(0);
    expect(box.textContent).toMatch(/^The protocol fee was raised while you were reviewing\. Nothing was sent/);
    expect(box.textContent).toContain('You agreed to no protocol fee; the fee in force is now 0.05%. With it you would receive 1.49925 SOL (0.00075 SOL of fee) for 1.00 XMR, and your deposit back. Tick the box again to accept the new figures, or go back.');
    expect(text('confirm-fee')).toMatch(/^Protocol fee: 0\.05%\. You pay it when selling XMR: 0\.00075 SOL/);
    // The old tick does not confirm the new figures.
    expect((within(dialog).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(disabled(within(dialog).getByRole('button', { name: /^Post deposit/ }))).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(rig.requests).toHaveLength(1);
    // Asked again, and agreed: the take goes through at the new fee, bound to it.
    await user.click(within(dialog).getByRole('checkbox'));
    await user.click(within(dialog).getByRole('button', { name: /^Post deposit/ }));
    await waitFor(() => expect(rig.chain.swaps.size).toBe(1));
    expect(rig.requests[1]!.maxFeeBps).toBe(5);
    expect([...rig.chain.swaps.values()][0]!.feeBps).toBe(5);
  });

  it('going back instead leaves nothing open and the review screen shows the new fee', async () => {
    const user = userEvent.setup();
    const rig = makeRig({ rows: [row(1, { direction: 1 })] });
    await mount(rig, `#/swap/new/${rig.rows[0]!.id}`);
    rig.backup();
    await reviewSell(user);
    await waitFor(() => expect(disabled(screen.getByTestId('lock-button'))).toBe(false));
    await user.click(screen.getByTestId('lock-button'));
    await user.click(within(screen.getByRole('dialog')).getByRole('checkbox'));
    rig.chain.feeBps = 3;
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Post deposit/ }));
    await waitFor(() => expect(document.getElementById('fee-changed')).not.toBeNull());
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Go back' }));
    expect(rig.chain.swaps.size).toBe(0);
    expect(text('you-receive')).toBe('1.49955 SOL');
    expect(text('protocol-fee')).toMatch(/^0\.03%\. You pay it when selling XMR: 0\.00045 SOL/);
  });

  it('the refusal is recognised from the SDK and from the chain, and worded for who pays', () => {
    const taker = feeRefusal(new FeeAboveMax(5, 0, 'taker'), 1)!;
    expect(taker).toBeInstanceOf(FeeRefused);
    expect(taker.message).toBe('The protocol fee was raised while you were reviewing: it is now 0.05%, and you agreed to none. Nothing was sent. Review the new figures and confirm again.');
    const chain = feeRefusal(new ProgramError('FeeAboveMax', { InstructionError: [2, { Custom: 6056 }] }, []), 1, { maxFeeBps: 2 })!;
    expect(chain).toMatchObject({ payer: 'taker', feeBps: null, maxFeeBps: 2 });
    expect(feeRefusal(new FeeAboveMax(5, 2, 'maker'), 0)!.message).toBe(`${feeAboveMakerLimitText(5, 2)} Nothing was locked.`);
    expect(feeRefusal(new Error('User rejected the request.'), 1)).toBeNull();
  });
});

describe('buying from a maker whose fee limit is below the fee in force', () => {
  const rows = () => [row(1, { maxFeeBps: 0 }), row(2, { price: (151n * SOL) / 100n })];

  it('the offer is listed as unavailable with the reason, and its review page cannot lock', async () => {
    const rig = makeRig({ rows: rows() });
    rig.chain.feeBps = 5;
    await mount(rig, '#/');
    const offers = await screen.findAllByTestId('offer');
    expect(offers).toHaveLength(2);
    const blocked = offers.find((o) => o.textContent!.includes('Unavailable'))!;
    expect(blocked.textContent).toContain(`${FEE_ABOVE_MAKER_LIMIT} The fee in force is 0.05%; this maker accepts none.`);
    expect(within(blocked).queryByRole('link', { name: 'Buy XMR' })).toBeNull();
    expect(offers.filter((o) => within(o).queryByRole('link', { name: 'Buy XMR' }) !== null)).toHaveLength(1);
    cleanup();

    const user = userEvent.setup();
    const two = makeRig({ rows: rows() });
    two.chain.feeBps = 5;
    await mount(two, `#/swap/new/${two.rows[0]!.id}`);
    two.backup();
    await reviewBuy(user);
    expect(disabled(screen.getByTestId('lock-button'))).toBe(true);
    expect(screen.getAllByText(new RegExp('the maker pays the protocol fee on this swap, and its offer does not accept the fee now in force')).length).toBeGreaterThan(0);
  });

  it('with no fee in force the same offer is available: a limit of zero accepts a fee of zero', async () => {
    const rig = makeRig({ rows: rows() });
    await mount(rig, '#/');
    const offers = await screen.findAllByTestId('offer');
    expect(offers.filter((o) => within(o).queryByRole('link', { name: 'Buy XMR' }) !== null)).toHaveLength(2);
  });

  it('the large-swap router leaves it out of the plan and says why', async () => {
    const [blocked, ok] = [row(1, { maxFeeBps: 0, maxXmr: XMR }, {}, AT5), row(2, { price: (151n * SOL) / 100n, maxXmr: XMR }, {}, AT5)];
    expect(routerOffer(blocked!)).toMatchObject({ maxFeeBps: 0, feeBps: 5 });
    const plan = planOrder({ market: 'sol', worstPrice: ((16n * SOL) / 10n).toString(), deadline: '0', minDepth: 2, excluded: [], caps: {} } as never, [blocked!, ok!], (SOL * 9n) / 10n, 10n * SOL);
    expect(plan.dropped).toEqual([{ offerId: blocked!.id, reason: 'fee-above-max' }]);
    expect(plan.waves.flatMap((w) => w.legs.map((l) => l.offerId))).toEqual([ok!.id]);

    const user = userEvent.setup();
    const rig = makeRig({ rows: [row(1, { maxFeeBps: 0, maxXmr: XMR }), row(2, { price: (151n * SOL) / 100n, maxXmr: XMR })] });
    rig.chain.feeBps = 5;
    await mount(rig, '#/large');
    await user.type(await screen.findByLabelText('Total to spend (SOL)'), '0.9');
    await user.type(screen.getByLabelText('Worst acceptable rate (SOL per XMR)'), '1.6');
    await waitFor(() => expect(document.body.textContent).toMatch(/Left out: .*\(the maker pays the protocol fee and its offer does not accept the fee now in force\)/));
    expect(text('large-fee')).toBe("Protocol fee: 0.05%. The maker pays it out of what it receives; it does not change what you pay or what you get. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
  });
});

describe('the Status page shows the fee in force and the ceiling, read from the chain', () => {
  it('none in force', async () => {
    const rig = makeRig({ settings: { solanaRpc: '' } });
    await rig.app.refreshRegistry();
    await mount(rig, '#/status');
    await waitFor(() => expect(text('fee-solana')).toBe("None in force (none during the beta). Ceiling: 0.05%, the most the protocol's admin can set."));
    expect(text('fee-ethereum')).toBe('Not read: no Ethereum RPC is set.');
  });
  it('a fee in force', async () => {
    const rig = makeRig({ settings: { solanaRpc: '' } });
    rig.chain.feeBps = 2;
    await rig.app.refreshRegistry();
    await mount(rig, '#/status');
    await waitFor(() => expect(text('fee-solana')).toBe("0.02% in force. Ceiling: 0.05%, the most the protocol's admin can set."));
  });
});

describe('the wording comes from the chain\'s figures', () => {
  it('headline, payer and rule', () => {
    expect(feeHeadline(null)).toBe('Protocol fee: not read from the chain');
    expect(feeHeadline(NO_FEE)).toBe('Protocol fee: none during the beta');
    expect(feeStatement(NO_FEE, 1, 0n, 'sol')).toBe("Protocol fee: none during the beta. The protocol's admin can set up to 0.05%; a swap keeps the fee it opened with.");
    // The ceiling is whatever the chain reports, not a number in the page.
    expect(feeStatement({ feeBps: 1, maxFeeBps: 3 }, 1, 150_000n, 'sol')).toBe("Protocol fee: 0.01%. You pay it when selling XMR: 0.00015 SOL is taken out of what you receive. The protocol's admin can set up to 0.03%; a swap keeps the fee it opened with.");
    expect(feeStatement(null, 1, null, 'sol')).toBe('Protocol fee: not read from the chain.');
  });

  it('a finished sale is described from the swap\'s own pinned fee', () => {
    const chain = new ModelChain();
    const view = chain.open({ direction: 1 }).view;
    expect(soldSum({ ...view, feeBps: 0 }, 'sol')).toMatchObject({ text: '1.50 SOL and your deposit', fee: 0n });
    expect(soldSum({ ...view, feeBps: 5 }, 'sol')).toMatchObject({ text: '1.50 SOL, less the 0.05% protocol fee this swap opened with (0.00075 SOL), and your deposit', fee: 750_000n });
  });

  it('no source file of the page hard-codes a fee', () => {
    const root = path.resolve(__dirname, '../src');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx|css|html)$/.test(e.name)) files.push(p);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(30);
    const hard = [/0\.05\s*%/, /\b0\.0005\b/, /\b5\s*bps\b/i, /\bfive basis points\b/i, /\*\s*5n\s*\)?\s*\/\s*10_?000n/, /feeBps\s*[:=]\s*[1-9]/, /FEE_BPS\s*=\s*\d/];
    const hits = files.flatMap((f) => {
      const src = readFileSync(f, 'utf8');
      return hard.filter((re) => re.test(src)).map((re) => `${path.relative(root, f)}: ${re}`);
    });
    expect(hits).toEqual([]);
  });
});
