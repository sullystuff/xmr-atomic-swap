// Amendment 1, the wallet-derived key (SPEC 11.3; scenario W-1) at system level: a purchase
// opened with the wallet key in place of a recovery file, against the real daemon, then resumed
// and completed in a fresh browser profile with one signature and nothing else; a wallet whose
// signatures differ is refused the mode, and so is a wallet whose swaps were opened with a file.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { base58Decode } from '@xmrswap/protocol';
import { type SolanaSigner, seedSigner } from '@xmrswap/sdk';
import { isMined } from '../src/monero.js';
import { SdkTaker } from '../src/taker.js';
import { openTab, openTabOnHosts, refInUrl, text } from '../src/ui.js';
import { SOL, XMR, fill, waitFor } from '../src/util.js';
import { type World, startWorld, stopShared } from '../src/world.js';
import { advanceTo, connect, counterDelta, counters, deadlines, expectClean, openOffer, pageNote, readSwap, scenario, swapState, track, untilPhase, untilState } from './helpers.js';

let w: World;
const CHOICE = 'Another way: use my wallet key (advanced, off by default)';
const WARNINGS = [
  'Anyone who obtains this signature, for example a phishing site that asks you to sign the same message, can take XMR you have not yet collected and act on your open swaps.',
  'If you lose this wallet you lose access to those swaps unless you also export a recovery file.',
  'Only sign this message on immortalswap.io.',
];

/** An Ed25519 signature with a random nonce in place of the deterministic one (RFC 8032 verifies it all the same). */
function randomisedEd25519(seed: Uint8Array, message: Uint8Array): Uint8Array {
  const L = ed25519.Point.Fn.ORDER;
  const le = (b: Uint8Array): bigint => b.reduceRight((a, x) => (a << 8n) | BigInt(x), 0n);
  const toLe = (v: bigint): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));
  const h = sha512(seed).slice(0, 32);
  h[0]! &= 248;
  h[31] = (h[31]! & 127) | 64;
  const a = le(h) % L;
  const A = ed25519.getPublicKey(seed);
  const r = (le(sha512(randomBytes(64))) % (L - 1n)) + 1n;
  const R = ed25519.Point.BASE.multiply(r).toBytes();
  const k = le(sha512(Uint8Array.from([...R, ...A, ...message]))) % L;
  return Uint8Array.from([...R, ...toLe((r + k * a) % L)]);
}

beforeAll(async () => {
  w = await startWorld({ ethereum: false, inventoryBlocks: 12 });
});
afterAll(async () => {
  await w?.stop();
  await stopShared();
});

describe('W-1: the wallet is the backup', () => {
  it('a purchase is opened with the wallet key (two identical signatures, no file); the browser is closed; the daemon locks its XMR; a fresh profile with the wallet alone signs once, proves the key against the swap on-chain, sets ready, and collects the XMR', scenario(() => w, async () => {
    const alice = seedSigner(fill(99));
    await w.sol.fund(alice.publicKey, 10n * SOL);
    const c0 = await counters(w.maker, 'solana');
    // What the wallet is asked to sign is kept, to read it afterwards.
    const signedBytes: Uint8Array[] = [];
    const recording: SolanaSigner = { publicKey: alice.publicKey, sign: async (m) => (signedBytes.push(Uint8Array.from(m)), alice.sign(m)) };
    const tab = track(await openTab({ solKey: recording }));
    const { page } = tab;
    await openOffer(tab, w, 'sol', 'buy');
    await page.getByLabel('XMR to buy').fill('0.3');
    await page.getByLabel('Your XMR address').fill(w.takerXmr);
    expect(await page.getByTestId('lock-button').isDisabled()).toBe(true);
    // The separate, opt-in choice: three warnings and a box to tick before anything is signed.
    await page.getByText(CHOICE).click();
    const choice = page.getByTestId('wallet-key');
    expect(await choice.getByTestId('wallet-key-warnings').getByRole('listitem').allInnerTexts()).toEqual(WARNINGS);
    expect(tab.sol.messages).toBe(0);
    expect(await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).isDisabled()).toBe(true);
    await choice.getByRole('checkbox').check();
    await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).click();
    await page.locator('[data-testid="backup"][data-state="saved"]').waitFor({ timeout: 30_000 });
    // A wallet that is new here signs twice, and the two signatures must be identical.
    expect(tab.sol.messages).toBe(2);
    // The message names the site (the default, immortalswap.io: this harness sets nothing), the program and the wallet; the page is
    // on loopback, where it shows no "wrong site" warning.
    expect(signedBytes).toHaveLength(2);
    const message = Buffer.from(signedBytes[0]!).toString('utf8');
    expect(message.split('\n')[0]).toBe('Sign this only on immortalswap.io to unlock your XMR swap keys.');
    expect(message).toContain(`program: ${w.sol.client.programId}`);
    expect(message).toContain(`wallet: ${alice.publicKey}`);
    expect(Buffer.from(signedBytes[1]!).equals(Buffer.from(signedBytes[0]!))).toBe(true);
    expect(await page.getByText(/You are not on/).count()).toBe(0);
    await expect.poll(() => page.getByTestId('lock-button').isDisabled(), { timeout: 30_000 }).toBe(false);
    await page.getByTestId('lock-button').click();
    const confirm = page.getByTestId('confirm-lock');
    await confirm.getByRole('checkbox').check();
    await confirm.getByRole('button', { name: /^Lock / }).click();
    await page.getByTestId('swap-page').waitFor({ timeout: 60_000 });
    const ref = refInUrl(page);
    expect(tab.sol.signed).toBe(1);
    expect(tab.errors).toEqual([]);
    // No recovery file was ever downloaded in this profile; the browser is closed for good.
    await tab.close();

    // The daemon locks real XMR while no tab is open; the lock reaches its depth; nobody sets ready.
    await untilPhase(w, ref, 'xmr_relayed');
    await w.mine(2);
    const noticed = (await readSwap(w, ref))!;
    await advanceTo(w, noticed, deadlines(noticed).tReadyMin! + 30n);
    await new Promise((r) => setTimeout(r, 3000));
    expect(await swapState(w, ref)).toBe('NOTICED');

    // A fresh profile: no file, no storage, only the wallet.
    const second = track(await openTab({ solKey: alice }));
    const p2 = second.page;
    await p2.goto(`${w.ui.url}/#/activity`);
    await connect(p2, 'solana');
    await p2.getByText(CHOICE).click();
    const choice2 = p2.getByTestId('wallet-key');
    await choice2.getByRole('checkbox').check();
    await choice2.getByRole('button', { name: 'Sign with my wallet to unlock' }).click();
    await untilState(w, ref, ['READY', 'DONE', 'closed']);
    // One signature: the key was proved against the swap found on-chain. No transaction asked of the wallet.
    expect(second.sol.messages).toBe(1);
    expect(second.sol.signed).toBe(0);
    await untilState(w, ref, ['DONE', 'closed']);
    expect(counterDelta(c0, await counters(w.maker, 'solana'))).toEqual({ locks: 1, notices: 1, readies: 1, completed: 1 });
    await w.mine(10);
    await p2.locator(`a[href="#/swap/${ref}"]`).first().click();
    // The fresh profile does not know where the XMR should go: the page asks, then sweeps.
    await p2.getByLabel('Your XMR address').fill(w.takerXmr);
    await p2.getByRole('button', { name: 'Sweep to this address' }).click();
    await text(p2, /Sweep sent, waiting for a block/).waitFor({ timeout: 180_000 });
    const sweep = (await pageNote(p2, ref)).sweepTxid!;
    await w.mine(1);
    await waitFor('the sweep mined', () => isMined(sweep));
    const got = await w.takerWallet.received(sweep);
    expect(got !== null && got > (3n * XMR) / 10n - XMR / 10n).toBe(true);
    expect(second.sol.messages).toBe(1);
    expect(second.sol.signed).toBe(0);
    expectClean(w, [second]);
  }));

  it('a wallet that signs the same message differently each time is refused the mode: nothing is unlocked and the lock stays disabled', scenario(() => w, async () => {
    const real = seedSigner(fill(98));
    await w.sol.fund(real.publicKey, 10n * SOL);
    // A signer that draws a fresh nonce for every signature (as a multi-party or a non-standard signer may): each signature
    // is a VALID Ed25519 signature of the message by this key, and no two are the same bytes.
    const flaky: SolanaSigner = { publicKey: real.publicKey, sign: (m) => randomisedEd25519(fill(98), m) };
    const [s1, s2] = [await flaky.sign(new Uint8Array([1, 2, 3])), await flaky.sign(new Uint8Array([1, 2, 3]))];
    expect(ed25519.verify(s1, new Uint8Array([1, 2, 3]), base58Decode(real.publicKey)) && ed25519.verify(s2, new Uint8Array([1, 2, 3]), base58Decode(real.publicKey))).toBe(true);
    expect(Buffer.from(s1).equals(Buffer.from(s2))).toBe(false);
    const tab = track(await openTab({ solKey: flaky }));
    const { page } = tab;
    await openOffer(tab, w, 'sol', 'buy');
    await page.getByLabel('XMR to buy').fill('0.3');
    await page.getByLabel('Your XMR address').fill(w.takerXmr);
    await page.getByText(CHOICE).click();
    const choice = page.getByTestId('wallet-key');
    await choice.getByRole('checkbox').check();
    await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).click();
    await text(page, 'The wallet key was not set up').waitFor({ timeout: 30_000 });
    const why = await choice.getByRole('alert').innerText();
    console.log(`[wallet-key] refusal for a non-deterministic signer: ${why}`);
    expect(why).toMatch(/different|not the same|same signature|twice|each time/i);
    expect(tab.sol.messages).toBe(2);
    expect(await page.locator('[data-testid="backup"][data-state="saved"]').count()).toBe(0);
    expect(await page.getByTestId('lock-button').isDisabled()).toBe(true);
    expect(tab.sol.signed).toBe(0);
    expectClean(w, [tab]);
  }));

  it('a wallet whose swap on-chain was opened with a recovery file is refused the mode after one signature and told to load the file', scenario(() => w, async () => {
    const taker = new SdkTaker(w);
    const o = await taker.open('sol', 0, XMR / 4n);
    const tab = track(await openTab({ solKey: w.sol.taker }));
    const { page } = tab;
    await page.goto(`${w.ui.url}/#/activity`);
    await connect(page, 'solana');
    await page.getByText(CHOICE).click();
    const choice = page.getByTestId('wallet-key');
    await choice.getByRole('checkbox').check();
    await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).click();
    await text(page, 'The wallet key was not set up').waitFor({ timeout: 30_000 });
    expect(await choice.getByRole('alert').innerText()).toMatch(/does not produce the keys of the swaps this wallet already has on-chain[\s\S]*load the recovery file to resume them/);
    expect(tab.sol.messages).toBe(1);
    await untilPhase(w, o.ref, 'xmr_relayed');
    await taker.refund(o);
    await w.mine(12);
    expectClean(w, [tab]);
  }));

  it('the same page under another host name warns "You are not on immortalswap.io" before any signature and says what the message names; under immortalswap.io itself it shows no warning (both names resolve to loopback inside the test browser only)', scenario(() => w, async () => {
    const port = Number(new URL(w.ui.url).port);
    const key = seedSigner(fill(97));
    const tab = track(await openTabOnHosts({ solKey: key, hosts: ['swap-mirror.test', 'immortalswap.io'], port }));
    const { page } = tab;
    await page.goto(`http://swap-mirror.test:${port}/#/activity`);
    await connect(page, 'solana');
    await page.getByText(CHOICE).click();
    const choice = page.getByTestId('wallet-key');
    await choice.getByText('You are not on immortalswap.io').waitFor({ timeout: 30_000 });
    expect(await choice.innerText()).toMatch(/This page is served from swap-mirror\.test, not from immortalswap\.io\. The message you are about to sign names immortalswap\.io; only continue if you run this copy yourself\. A signature made here unlocks the same keys as on immortalswap\.io/);
    // The one box to tick says it too, and nothing can be signed before it is ticked.
    expect(await choice.locator('label.check').innerText()).toMatch(/I know this page is not immortalswap\.io, and I trust this copy\./);
    expect(await choice.getByRole('button', { name: 'Sign with my wallet to unlock' }).isDisabled()).toBe(true);
    expect(await choice.getByTestId('wallet-key-warnings').getByRole('listitem').allInnerTexts()).toEqual(WARNINGS);
    expect(tab.sol.messages).toBe(0);
    // The site itself: the same page, no warning.
    await page.goto(`http://immortalswap.io:${port}/#/activity`);
    await connect(page, 'solana');
    await page.getByText(CHOICE).click();
    await page.getByTestId('wallet-key').getByTestId('wallet-key-warnings').waitFor({ timeout: 30_000 });
    expect(await page.getByText(/You are not on/).count()).toBe(0);
    expect(await page.getByTestId('wallet-key').locator('label.check').innerText()).not.toMatch(/not immortalswap\.io/);
    expect(tab.sol.messages).toBe(0);
    expect(w.leakedSecrets()).toEqual([]);
  }));
});
