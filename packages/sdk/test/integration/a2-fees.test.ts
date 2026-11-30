// Amendment 2 on both chains: the protocol fee is the admin's setting, zero on a fresh
// deployment, pinned per swap at its open, and bounded by the party that pays it. The SDK
// against the real program (tools/svm-rpc) and the real contract (anvil), with real XMR on the
// Monero regtest for the full swaps.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { type DerivedKeys, type EthQuote, type JointAddress, init } from '@xmrswap/core-wasm';
import { type Address, COUNTER, MAX_FEE_BPS, SWAP_STATE, base58Decode } from '@xmrswap/protocol';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { ContractError, ethSessionBudget } from '../../src/ethereum/client.js';
import { buildNotice, jointSpendKey, newSwapNonce, openNotice, solanaMakerShare, swapJointAddress, takerSwapKeys } from '../../src/flows/keys.js';
import { makerStep } from '../../src/flows/maker.js';
import { planEthereumOpen, planSolanaOpen } from '../../src/flows/open.js';
import { takerStep } from '../../src/flows/taker.js';
import { type SwapView, deadlinesOf } from '../../src/machine/view.js';
import { fetchPool, fetchProof, leafArgument, pickLeaf, uploadOwnProof } from '../../src/messages/blobs.js';
import { FeeAboveMax, claimFee, isFeeAboveMax, openRefusal } from '../../src/registry/fee.js';
import { priceEthQuote, priceOffer, swapClaimPayout, takerReceives } from '../../src/registry/pricing.js';
import { ethQuoteProblem, signEthQuote } from '../../src/signing/eip712.js';
import { offerProblem } from '../../src/signing/solana.js';
import { ProgramError, seedSigner } from '../../src/solana/client.js';
import { hex, hex0x, unhex } from '../../src/util.js';
import { ETH_NATIVE, type EthWorld, startEthereum } from './eth.js';
import { type SolWorld, startSolana } from './sol.js';
import * as xmr from './xmr.js';

const X = xmr.XMR;
const jointKeys = (j: JointAddress) => ({ viewPriv: hex(j.viewPriv), spendPub: hex(j.spendPub) });
const codeOfAsync = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? `other: ${(e as Error).message}`;
  }
  return 'accepted';
};

beforeAll(async () => {
  await init();
  await xmr.funded();
});

// ====================================================================== Solana

describe('Solana: the protocol fee is configuration', () => {
  let w: SolWorld;
  const seed = new Uint8Array(32).fill(61);
  const PRICE = 150_000_000n;
  beforeAll(async () => {
    // A fresh deployment: nobody has called set_fee.
    w = await startSolana({ feeBps: 0 });
  });
  afterAll(async () => {
    await w?.stop();
  });
  const pda = (s: SwapView) => new PublicKey(s.swapRef).toBase58();
  async function liveOffer(asset: number, direction: number) {
    let offer = (await w.client.getOffer(w.makerPda, asset, direction))!;
    if ((await w.now()) > offer.updatedAt + BigInt(offer.validSecs) - 30n) {
      await w.send([w.client.program.refreshOffers(w.operator.publicKey, w.makerPda, [{ asset, direction, enabled: true, prices: [offer.prices[0]!, 0n, 0n], capacityXmr: 1000n * X }])], [w.operator]);
      offer = (await w.client.getOffer(w.makerPda, asset, direction))!;
    }
    return offer;
  }
  /** Plan against the live offer with the fee read now, as a client does. `fee: null` builds a buy without reading it. */
  async function plan(asset: number, direction: 0 | 1, extra: { maxFeeBps?: number } = {}) {
    const offer = await liveOffer(asset, direction);
    const fee = await w.client.getFee();
    const p = planSolanaOpen({ program: w.client.program, taker: w.taker.publicKey, makerPda: w.makerPda, maker: await w.maker(), seed, xmr: X, source: { offer }, rentExemptMinimum: w.rent0, fee, ...extra });
    return { plan: p, offer, fee, pricing: priceOffer(offer, X, undefined, fee.feeBps), session: seedSigner(p.keys.sessionSecret) };
  }
  async function open(asset: number, direction: 0 | 1) {
    const o = await plan(asset, direction);
    await w.send(o.plan.instructions, [w.taker]);
    return { ...o, s: (await w.swap(o.plan.swapPda))! };
  }
  async function fund(s: SwapView): Promise<{ s: SwapView; share: DerivedKeys }> {
    const share = w.newShare();
    await w.exec(s, makerStep({ swap: s, now: await w.now(), approval: { approve: true } }), {}, { makerShare: { ...solanaMakerShare(share, base58Decode(w.makerPda)), spendPub: share.spendPub, view: share.view } });
    return { s: (await w.swap(pda(s)))!, share };
  }
  // Escrow-only paths (the program sees only the notice). Each swap is first brought to NOTICED, while
  // its pending and notice windows are open; only then is the clock moved to its claim delay.
  async function noticedA(s: SwapView): Promise<{ s: SwapView; share: DerivedKeys }> {
    const share = w.shares.get(hex(s.makerSpendPub))!;
    await w.exec(s, makerStep({ swap: s, now: await w.now(), commitmentsOk: true, lockTx: 'prepared' }), {}, { notice: buildNotice(s, w.makerEnc.encSecret, new Uint8Array(32).fill(0xa2), share.view) });
    return { s: (await w.swap(pda(s)))!, share };
  }
  /** The maker's claim without ready at T_co. */
  async function claimA(n: { s: SwapView; share: DerivedKeys }): Promise<{ done: SwapView; sig: string }> {
    await w.warpTo(deadlinesOf('solana', n.s).tCo!);
    const sig = await w.exec(n.s, makerStep({ swap: n.s, now: await w.now(), lockTx: 'relayed', withoutReady: 'claim' }), {}, { secret: n.share.spend });
    return { done: (await w.swap(pda(n.s)))!, sig };
  }
  type Opened = { s: SwapView; plan: ReturnType<typeof planSolanaOpen>; session: ReturnType<typeof seedSigner> };
  async function noticedB(o: Opened): Promise<Opened> {
    const f = await fund(o.s);
    await w.exec(f.s, takerStep({ swap: f.s, now: await w.now(), paid: true }), { session: o.session }, { notice: buildNotice(f.s, o.plan.keys.encSecret, new Uint8Array(32).fill(0xb2), o.plan.keys.view) });
    return { ...o, s: (await w.swap(o.plan.swapPda))! };
  }
  /** The taker's claim without ready at T_co. */
  async function claimB(o: Opened): Promise<{ done: SwapView; sig: string }> {
    await w.warpTo(deadlinesOf('solana', o.s).tCo!);
    const sig = await w.exec(o.s, takerStep({ swap: o.s, now: await w.now(), paid: true }), { session: o.session }, { secret: o.plan.keys.spend });
    return { done: (await w.swap(o.plan.swapPda))!, sig };
  }
  const feeOfClaimed = async (sig: string): Promise<bigint> => ((await w.client.eventsOf(sig)).find((e) => e.name === 'Claimed')!.data as { fee: bigint }).fee;

  it('a fresh deployment charges nothing; only the admin sets the fee, never above the ceiling', async () => {
    expect(await w.client.getFee()).toEqual({ feeBps: 0, maxFeeBps: MAX_FEE_BPS });
    expect((await w.client.getConfig())!.feeBps).toBe(0);
    expect(await codeOfAsync(w.send([w.client.program.setFee(w.admin.publicKey, 6)], [w.admin]))).toBe('FeeTooHigh');
    expect(await codeOfAsync(w.send([w.client.program.setFee(w.stranger.publicKey, 1)], [w.stranger]))).toBe('Unauthorized');
    expect(await codeOfAsync(w.send([w.client.program.setFee(w.operator.publicKey, 0)], [w.operator]))).toBe('Unauthorized');
    expect((await w.client.getFee()).feeBps).toBe(0);
  });

  it('a full buy at a fee of zero, with real XMR: the maker receives the whole amount and the treasury is untouched', async () => {
    await w.publishOffer({ asset: 0, direction: 0, mode: 0, price: PRICE });
    const treasury = await w.treasury();
    const payoutBefore = await w.balance(w.payout.publicKey);
    const o = await open(0, 0);
    expect(o.plan).toMatchObject({ feePayer: 'maker', feeBps: 0, maxFeeBps: 5, fee: 0n });
    expect(o.s).toMatchObject({ state: SWAP_STATE.ACTIVE, feeBps: 0, amount: PRICE });
    const share = w.shares.get(hex(o.s.makerSpendPub))!;
    const joint = swapJointAddress(o.s, share.view, 'regtest');
    const lockTx = await xmr.prepareTransfer(joint.address, o.s.xmr);
    await w.exec(o.s, makerStep({ swap: o.s, now: await w.now(), commitmentsOk: true, lockTx: 'prepared' }), {}, { notice: buildNotice(o.s, w.makerEnc.encSecret, xmr.txidBytes(lockTx.txid), share.view) });
    await xmr.relay(lockTx.txHex);
    let s = (await w.swap(o.plan.swapPda))!;
    const opened = openNotice(s, o.plan.keys.encSecret)!;
    await xmr.settle(2);
    const lock = await xmr.verifyUntil(lockTx.txid, jointKeys(swapJointAddress(s, opened.view, 'regtest')), s.xmr, s.depth, 'confirmed');
    await w.warpTo(deadlinesOf('solana', s).tReadyMin!);
    await w.exec(s, takerStep({ swap: s, now: await w.now(), noticeOpens: true, lock: xmr.report(lock) }), { session: o.session });
    s = (await w.swap(o.plan.swapPda))!;
    const sig = await w.exec(s, makerStep({ swap: s, now: await w.now(), lockTx: 'relayed', lock: xmr.report(lock) }), {}, { secret: share.spend });
    s = (await w.swap(o.plan.swapPda))!;
    expect(s).toMatchObject({ state: SWAP_STATE.DONE, outcome: COUNTER.completed, feeBps: 0 });
    // Exact: the whole amount, no fee; nothing reached the treasury, in lamports or in USDC.
    expect(swapClaimPayout(s)).toEqual({ fee: 0n, paid: PRICE });
    expect(await w.balance(w.payout.publicKey)).toBe(payoutBefore + PRICE);
    expect(await w.treasury()).toEqual(treasury);
    expect(await feeOfClaimed(sig)).toBe(0n);
    const swept = await xmr.sweep({ spendKey: jointSpendKey(s, o.plan.keys.spend, 'taker'), viewKey: joint.viewPriv, lock, txid: lockTx.txid });
    expect(swept.published).toBe(true);
  });

  it('a sell at a fee of zero (USDC): the taker receives the whole amount and its deposit; the treasury vault is untouched', async () => {
    await w.publishOffer({ asset: 1, direction: 1, mode: 0, price: PRICE });
    const treasury = await w.treasury();
    const takerUsdc = await w.tokenBalance(w.taker.publicKey);
    const o = await open(1, 1);
    expect(o.plan).toMatchObject({ feePayer: 'taker', feeBps: 0, maxFeeBps: 0, fee: 0n });
    expect(takerReceives(o.pricing)).toBe(o.pricing.amount);
    const { done, sig } = await claimB(await noticedB(o));
    expect(done).toMatchObject({ state: SWAP_STATE.DONE, feeBps: 0 });
    expect(await w.tokenBalance(w.taker.publicKey)).toBe(takerUsdc + o.pricing.amount);
    expect(await w.treasury()).toEqual(treasury);
    expect(await feeOfClaimed(sig)).toBe(0n);
  });

  it('opened at 0, the fee is raised to 5 mid-swap: both directions still settle with no fee', async () => {
    const a = await open(0, 0);
    const b = await open(1, 1);
    const na = await noticedA(a.s);
    const nb = await noticedB(b);
    const treasury = await w.treasury();
    await w.setFee(5);
    expect(await w.client.getFee()).toEqual({ feeBps: 5, maxFeeBps: 5 });
    // The swaps kept the fee they opened with.
    expect([(await w.swap(a.plan.swapPda))!.feeBps, (await w.swap(b.plan.swapPda))!.feeBps]).toEqual([0, 0]);
    const payoutBefore = await w.balance(w.payout.publicKey);
    const takerUsdc = await w.tokenBalance(w.taker.publicKey);
    const ca = await claimA(na);
    const cb = await claimB(nb);
    expect(await w.balance(w.payout.publicKey)).toBe(payoutBefore + a.pricing.amount);
    expect(await w.tokenBalance(w.taker.publicKey)).toBe(takerUsdc + b.pricing.amount + b.pricing.deposit);
    expect(await w.treasury()).toEqual(treasury);
    expect([await feeOfClaimed(ca.sig), await feeOfClaimed(cb.sig)]).toEqual([0n, 0n]);
  });

  it('a full swap at 5 bps in each direction; then opened at 5 and the fee cut to 0 mid-swap: still 5 bps', async () => {
    expect((await w.client.getFee()).feeBps).toBe(5);
    for (const lowered of [false, true]) {
      if (lowered) await w.setFee(5);
      const a = await open(0, 0);
      const b = await open(1, 1);
      expect([a.s.feeBps, b.s.feeBps]).toEqual([5, 5]);
      expect(b.plan).toMatchObject({ feeBps: 5, maxFeeBps: 5, fee: claimFee(b.pricing.amount, 5) });
      expect(a.pricing.fee).toBe(75_000n);
      const na = await noticedA(a.s);
      const nb = await noticedB(b);
      if (lowered) {
        await w.setFee(0);
        expect((await w.client.getFee()).feeBps).toBe(0);
      }
      const treasury = await w.treasury();
      const payoutBefore = await w.balance(w.payout.publicKey);
      const takerUsdc = await w.tokenBalance(w.taker.publicKey);
      const ca = await claimA(na);
      const cb = await claimB(nb);
      // Exact: each claimer is paid amount − its swap's own 5 bps; the treasury gains exactly the two fees.
      expect(await w.balance(w.payout.publicKey)).toBe(payoutBefore + a.pricing.amount - 75_000n);
      expect(await w.tokenBalance(w.taker.publicKey)).toBe(takerUsdc + b.pricing.amount - 75_000n + b.pricing.deposit);
      const after = await w.treasury();
      expect(after.lamports - treasury.lamports).toBe(75_000n);
      expect(after.usdc - treasury.usdc).toBe(75_000n);
      expect([await feeOfClaimed(ca.sig), await feeOfClaimed(cb.sig)]).toEqual([75_000n, 75_000n]);
      expect(swapClaimPayout(ca.done)).toEqual({ fee: 75_000n, paid: a.pricing.amount - 75_000n });
    }
    expect((await w.client.getFee()).feeBps).toBe(0);
  });

  it('a sell: the fee is raised between the plan and the transaction → refused with FeeAboveMax, nothing spent; lowered → proceeds at the lower fee', async () => {
    // The taker is shown a fee of 0 and its take says so.
    const shown = await plan(1, 1);
    expect(shown.plan.maxFeeBps).toBe(0);
    await w.setFee(5);
    const sol = await w.balance(w.taker.publicKey);
    const usdc = await w.tokenBalance(w.taker.publicKey);
    const e = await w.send(shown.plan.instructions, [w.taker]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProgramError);
    expect(e).toMatchObject({ code: 'FeeAboveMax' });
    expect(isFeeAboveMax(e) && openRefusal(e) === 'fee-above-max').toBe(true);
    // The refusal came from the simulation: no transaction was sent, no swap exists, nothing moved.
    expect(await w.swap(shown.plan.swapPda)).toBe(null);
    expect([await w.balance(w.taker.publicKey), await w.tokenBalance(w.taker.publicKey)]).toEqual([sol, usdc]);
    // Re-plan: the taker is shown 5 bps and what it would receive, and accepts.
    const again = await plan(1, 1);
    expect(again.plan).toMatchObject({ feeBps: 5, maxFeeBps: 5 });
    expect(takerReceives(again.pricing)).toBe(again.pricing.amount - 75_000n);
    // The fee is lowered before it sends: the take goes through, at the lower fee.
    await w.setFee(2);
    await w.send(again.plan.instructions, [w.taker]);
    const s = (await w.swap(again.plan.swapPda))!;
    expect(s).toMatchObject({ state: SWAP_STATE.PENDING, feeBps: 2 });
    const takerUsdc = await w.tokenBalance(w.taker.publicKey);
    const { done } = await claimB(await noticedB({ ...again, s }));
    expect(swapClaimPayout(done).fee).toBe(30_000n);
    expect(await w.tokenBalance(w.taker.publicKey)).toBe(takerUsdc + again.pricing.amount - 30_000n + again.pricing.deposit);
    // A limit under the fee in force is refused by the client before anything is built.
    expect(() => planSolanaOpen({ program: w.client.program, taker: w.taker.publicKey, makerPda: w.makerPda, maker: { encKeyVersion: 1, operator: w.operator.publicKey }, seed, xmr: X, source: { offer: again.offer }, rentExemptMinimum: w.rent0, fee: { feeBps: 2, maxFeeBps: 5 }, maxFeeBps: 1 })).toThrow(FeeAboveMax);
  });

  it('a buy: the maker\'s offer accepts 0; the fee is raised → the lock is refused; the maker accepts more → it opens; lowered → the lower fee', async () => {
    await w.setFee(0);
    await w.publishOffer({ asset: 0, direction: 0, mode: 0, price: PRICE, terms: { maxFeeBps: 0 } });
    const maker = await w.maker();
    let offer = await liveOffer(0, 0);
    expect(offer.maxFeeBps).toBe(0);
    expect(offerProblem(offer, maker, await w.now(), { feeBps: 0 })).toBe(null);
    // The taker reads the offer and plans; then the admin raises the fee.
    const shown = planSolanaOpen({ program: w.client.program, taker: w.taker.publicKey, makerPda: w.makerPda, maker, seed, xmr: X, source: { offer }, rentExemptMinimum: w.rent0, fee: await w.client.getFee() });
    await w.setFee(5);
    const sol = await w.balance(w.taker.publicKey);
    expect(await codeOfAsync(w.send(shown.instructions, [w.taker]))).toBe('FeeAboveMax');
    expect(await w.swap(shown.swapPda)).toBe(null);
    expect(await w.balance(w.taker.publicKey)).toBe(sol);
    // A client that reads the fee again sees why before it builds anything.
    expect(offerProblem(offer, maker, await w.now(), { feeBps: (await w.client.getFee()).feeBps })).toBe('FeeAboveMax');
    await expect((async () => planSolanaOpen({ program: w.client.program, taker: w.taker.publicKey, makerPda: w.makerPda, maker, seed, xmr: X, source: { offer }, rentExemptMinimum: w.rent0, fee: await w.client.getFee() }))()).rejects.toMatchObject({ code: 'FeeAboveMax', payer: 'maker' });
    // The maker republishes, accepting up to the ceiling: other terms, another hash.
    const before = hex(offer.termsHash);
    await w.publishOffer({ asset: 0, direction: 0, mode: 0, price: PRICE, terms: { maxFeeBps: 5 } });
    offer = await liveOffer(0, 0);
    expect(hex(offer.termsHash)).not.toBe(before);
    // The old plan carries the old terms hash: refused as changed terms, not opened at a fee the maker had not accepted.
    expect(await codeOfAsync(w.send(shown.instructions, [w.taker]))).toBe('TermsChanged');
    // The fee is lowered between this plan and its transaction: the lock opens at the lower fee.
    const o = await plan(0, 0);
    expect(o.plan).toMatchObject({ feeBps: 5, maxFeeBps: 5, feePayer: 'maker' });
    await w.setFee(3);
    await w.send(o.plan.instructions, [w.taker]);
    const s = (await w.swap(o.plan.swapPda))!;
    expect(s).toMatchObject({ state: SWAP_STATE.ACTIVE, feeBps: 3 });
    const payoutBefore = await w.balance(w.payout.publicKey);
    const { done } = await claimA(await noticedA(s));
    expect(swapClaimPayout(done)).toEqual({ fee: 45_000n, paid: PRICE - 45_000n });
    expect(await w.balance(w.payout.publicKey)).toBe(payoutBefore + PRICE - 45_000n);
    await w.setFee(0);
  });
});

// ====================================================================== Ethereum

describe('Ethereum: the protocol fee is configuration', () => {
  let w: EthWorld;
  const seed = new Uint8Array(32).fill(62);
  const BUDGET = ethSessionBudget(5_000_000_000n);
  let quoteCounter = 900n;
  beforeAll(async () => {
    w = await startEthereum({ feeBps: 0 });
  });
  afterAll(async () => {
    await w?.stop();
  });
  const takerAddr = () => w.taker.address.toLowerCase() as Address;
  const makerAddr = () => w.owner.address.toLowerCase() as Address;
  const accrued = (token: Address) => w.client.read<bigint>('treasuryAccrued', [token], 'latest');
  async function signQuote(over: Partial<EthQuote> & { direction: 0 | 1 }): Promise<{ q: EthQuote; sig: Uint8Array }> {
    const m = await w.maker();
    const token = over.token ?? unhex(ETH_NATIVE);
    const usdc = hex0x(token) === w.usdc;
    const q: EthQuote = {
      maker: unhex(makerAddr()), taker: new Uint8Array(20), token, approvalMode: 0, minXmr: X / 100n, maxXmr: 1000n * X,
      tierXmr: [0n, 0n, 0n], tierPrice: [usdc ? 150_000_000n : 60_000_000_000_000_000n, 0n, 0n], depthXmr: [0n, 0n, 0n], depth: [2, 0, 0],
      depositBps: 100, approvalWindow: 600, noticeWindow: 1800, claimDelay: 7200, claimWindow: 5400, finalWindow: 604_800,
      validUntil: (await w.now()) + 170n, epoch: m.quoteEpoch, keyRoot: over.direction === 0 ? w.newPool(2) : new Uint8Array(32), quoteId: ++quoteCounter, freezeWindow: 0, maxFeeBps: 5, ...over,
    };
    return { q, sig: await signEthQuote(w.operatorKey, w.deployment, q) };
  }
  /** Plan a lock (A) or a take (B) with the fee read now. */
  async function plan(quote: { q: EthQuote; sig: Uint8Array }, extra: { readFee?: boolean } = {}) {
    const { q, sig } = quote;
    const swapNonce = newSwapNonce();
    const keys = takerSwapKeys(seed, 'ethereum', swapNonce);
    await uploadOwnProof(w.http, keys.spend);
    const fee = await w.client.getFee('latest');
    const common = { contract: w.client.contract, taker: takerAddr(), quote: q, sig, maker: { encKeyVersion: 1, encKey: w.makerEnc.encPub }, seed, swapNonce, xmr: X, sessionBudget: BUDGET, ...(extra.readFee === false ? {} : { fee }) };
    let p;
    if (q.direction === 0) {
      const pool = await fetchPool(w.http, q.keyRoot);
      const leaf = await pickLeaf(pool, { isKeyUsed: (k) => w.client.isKeyUsed(makerAddr(), k, 'latest') });
      await fetchProof(w.http, { spendPub: leaf.spendPub, keyAddr: leaf.key, keyAddr2: leaf.key2 }, [keys.spendPub]);
      p = planEthereumOpen({ ...common, leaf: leafArgument(pool, leaf) });
    } else p = planEthereumOpen(common);
    return { plan: p, fee, pricing: priceEthQuote(q, X, undefined, fee.feeBps), session: privateKeyToAccount(hex0x(p.keys.sessionSecret)), usdc: hex0x(q.token) === w.usdc };
  }
  async function send(o: Awaited<ReturnType<typeof plan>>) {
    if (o.usdc) await w.usdcApprove(w.taker, o.plan.direction === 0 ? o.plan.amount : o.plan.deposit);
    await w.send(o.plan.call, w.taker);
    return { ...o, s: (await w.swap(o.plan.swapId))! };
  }
  const open = async (quote: { q: EthQuote; sig: Uint8Array }) => send(await plan(quote));
  // Escrow-only paths: each swap is brought to NOTICED while its windows are open; then the clock moves to its claim delay.
  async function noticedA(s: SwapView): Promise<{ s: SwapView; share: DerivedKeys }> {
    await w.exec(s, makerStep({ swap: s, now: await w.now(), takerProofOk: true, approval: { approve: true } }), {});
    const a = (await w.swap(s.swapRef))!;
    const share = w.shares.get(hex(a.makerSpendPub))!;
    await w.exec(a, makerStep({ swap: a, now: await w.now(), commitmentsOk: true, lockTx: 'prepared' }), {}, { notice: buildNotice(a, w.makerEnc.encSecret, new Uint8Array(32).fill(0xa3), share.view) });
    return { s: (await w.swap(s.swapRef))!, share };
  }
  async function claimA(n: { s: SwapView; share: DerivedKeys }): Promise<SwapView> {
    await w.advanceTo(deadlinesOf('ethereum', n.s).tCo!);
    await w.exec(n.s, makerStep({ swap: n.s, now: await w.now(), lockTx: 'relayed', withoutReady: 'claim' }), {}, { secret: n.share.spend });
    return (await w.swap(n.s.swapRef))!;
  }
  type Opened = { s: SwapView; plan: ReturnType<typeof planEthereumOpen>; session: PrivateKeyAccount };
  async function noticedB(o: Opened): Promise<Opened> {
    const share = w.newShare();
    if (o.s.asset === w.usdc) await w.usdcApprove(w.operator, o.s.amount);
    await w.exec(o.s, makerStep({ swap: o.s, now: await w.now(), takerProofOk: true, approval: { approve: true } }), {}, { makerShare: { spendPub: share.keys.spendPub, key: share.key, key2: share.key2, view: share.keys.view } });
    const s = (await w.swap(o.plan.swapId))!;
    await w.exec(s, takerStep({ swap: s, now: await w.now(), makerProofOk: true, paid: true }), { session: o.session }, { notice: buildNotice(s, o.plan.keys.encSecret, new Uint8Array(32).fill(0xb3), o.plan.keys.view) });
    return { ...o, s: (await w.swap(o.plan.swapId))! };
  }
  async function claimB(o: Opened): Promise<SwapView> {
    await w.advanceTo(deadlinesOf('ethereum', o.s).tCo!);
    await w.exec(o.s, takerStep({ swap: o.s, now: await w.now(), paid: true }), { session: o.session }, { secret: o.plan.keys.spend });
    return (await w.swap(o.plan.swapId))!;
  }
  const usdcB = () => signQuote({ direction: 1, token: unhex(w.usdc) });

  it('a fresh deployment charges nothing; only the owner sets the fee, never above the ceiling', async () => {
    expect(await w.client.getFee('latest')).toEqual({ feeBps: 0, maxFeeBps: MAX_FEE_BPS });
    await expect(w.setFee(6)).rejects.toBeDefined();
    expect(await codeOfAsync(w.send(w.client.contract.setFeeBps(1), w.stranger))).toBe('Unauthorized');
    expect(await codeOfAsync(w.send(w.client.contract.setFeeBps(0), w.operator))).toBe('Unauthorized');
    expect((await w.client.getFee('latest')).feeBps).toBe(0);
  });

  it('a full buy at a fee of zero, with real XMR: the maker receives the whole amount and the treasury accrues nothing', async () => {
    const quote = await signQuote({ direction: 0 });
    const treasury = await accrued(ETH_NATIVE);
    const payoutBefore = await w.balance(w.payout.address);
    const o = await open(quote);
    expect(o.plan).toMatchObject({ feePayer: 'maker', feeBps: 0, maxFeeBps: 5, fee: 0n });
    expect(o.s).toMatchObject({ state: SWAP_STATE.PENDING, feeBps: 0 });
    await w.exec(o.s, makerStep({ swap: o.s, now: await w.now(), takerProofOk: true, approval: { approve: true } }), {});
    let s = (await w.swap(o.plan.swapId))!;
    const share = w.shares.get(hex(s.makerSpendPub))!;
    const joint = swapJointAddress(s, share.view, 'regtest');
    const lockTx = await xmr.prepareTransfer(joint.address, s.xmr);
    await w.exec(s, makerStep({ swap: s, now: await w.now(), commitmentsOk: true, lockTx: 'prepared' }), {}, { notice: buildNotice(s, w.makerEnc.encSecret, xmr.txidBytes(lockTx.txid), share.view) });
    await xmr.relay(lockTx.txHex);
    s = (await w.swap(o.plan.swapId))!;
    await xmr.settle(2);
    const lock = await xmr.verifyUntil(lockTx.txid, jointKeys(joint), s.xmr, s.depth, 'confirmed');
    await w.advanceTo(deadlinesOf('ethereum', s).tReadyMin!);
    await w.exec(s, takerStep({ swap: s, now: await w.now(), noticeOpens: true, lock: xmr.report(lock) }), { session: o.session });
    s = (await w.swap(o.plan.swapId))!;
    await w.exec(s, makerStep({ swap: s, now: await w.now(), lockTx: 'relayed', lock: xmr.report(lock) }), {}, { secret: share.spend });
    s = (await w.swap(o.plan.swapId))!;
    expect(s).toMatchObject({ state: SWAP_STATE.DONE, outcome: COUNTER.completed, feeBps: 0 });
    expect(swapClaimPayout(s)).toEqual({ fee: 0n, paid: o.pricing.amount });
    expect(await w.balance(w.payout.address)).toBe(payoutBefore + o.pricing.amount);
    expect(await accrued(ETH_NATIVE)).toBe(treasury);
    const swept = await xmr.sweep({ spendKey: jointSpendKey(s, o.plan.keys.spend, 'taker'), viewKey: joint.viewPriv, lock, txid: lockTx.txid });
    expect(swept.published).toBe(true);
  });

  it('a sell at a fee of zero (USDC): the taker receives the whole amount and its deposit; nothing accrues', async () => {
    const treasury = await accrued(w.usdc);
    const takerUsdc = await w.usdcBalance(w.taker.address);
    const o = await open(await usdcB());
    expect(o.plan).toMatchObject({ feePayer: 'taker', feeBps: 0, maxFeeBps: 0, fee: 0n });
    expect(takerReceives(o.pricing)).toBe(o.pricing.amount);
    const done = await claimB(await noticedB(o));
    expect(done).toMatchObject({ state: SWAP_STATE.DONE, feeBps: 0 });
    expect(await w.usdcBalance(w.taker.address)).toBe(takerUsdc + o.pricing.amount);
    expect(await accrued(w.usdc)).toBe(treasury);
  });

  it('opened at 0, raised to 5 mid-swap: no fee. A full swap at 5 bps in each direction. Opened at 5, cut to 0 mid-swap: still 5 bps', async () => {
    // ---- opened at 0, then raised
    const a0 = await open(await signQuote({ direction: 0 }));
    const b0 = await open(await usdcB());
    const na0 = await noticedA(a0.s);
    const nb0 = await noticedB(b0);
    await w.setFee(5);
    expect(await w.client.getFee('latest')).toEqual({ feeBps: 5, maxFeeBps: 5 });
    let eth = await accrued(ETH_NATIVE);
    let usdc = await accrued(w.usdc);
    let payoutBefore = await w.balance(w.payout.address);
    let takerUsdc = await w.usdcBalance(w.taker.address);
    expect((await claimA(na0)).feeBps).toBe(0);
    expect((await claimB(nb0)).feeBps).toBe(0);
    expect(await w.balance(w.payout.address)).toBe(payoutBefore + a0.pricing.amount);
    expect(await w.usdcBalance(w.taker.address)).toBe(takerUsdc + b0.pricing.amount + b0.pricing.deposit);
    expect([await accrued(ETH_NATIVE), await accrued(w.usdc)]).toEqual([eth, usdc]);

    // ---- at 5 bps, and opened at 5 then cut to 0
    for (const lowered of [false, true]) {
      if (lowered) await w.setFee(5);
      const a = await open(await signQuote({ direction: 0 }));
      const b = await open(await usdcB());
      expect([a.s.feeBps, b.s.feeBps]).toEqual([5, 5]);
      const feeA = claimFee(a.pricing.amount, 5);
      const feeB = claimFee(b.pricing.amount, 5);
      expect(b.plan).toMatchObject({ feeBps: 5, maxFeeBps: 5, fee: feeB });
      expect([a.pricing.fee, b.pricing.fee]).toEqual([feeA, feeB]);
      const na = await noticedA(a.s);
      const nb = await noticedB(b);
      if (lowered) await w.setFee(0);
      eth = await accrued(ETH_NATIVE);
      usdc = await accrued(w.usdc);
      payoutBefore = await w.balance(w.payout.address);
      takerUsdc = await w.usdcBalance(w.taker.address);
      const da = await claimA(na);
      await claimB(nb);
      expect(swapClaimPayout(da)).toEqual({ fee: feeA, paid: a.pricing.amount - feeA });
      expect(await w.balance(w.payout.address)).toBe(payoutBefore + a.pricing.amount - feeA);
      expect(await w.usdcBalance(w.taker.address)).toBe(takerUsdc + b.pricing.amount - feeB + b.pricing.deposit);
      expect([(await accrued(ETH_NATIVE)) - eth, (await accrued(w.usdc)) - usdc]).toEqual([feeA, feeB]);
    }
    expect((await w.client.getFee('latest')).feeBps).toBe(0);
  });

  it('a sell: the fee is raised between the plan and the transaction → reverts with FeeAboveMax, nothing spent; lowered → proceeds at the lower fee', async () => {
    const shown = await plan(await usdcB());
    expect(shown.plan.maxFeeBps).toBe(0);
    await w.usdcApprove(w.taker, shown.plan.deposit);
    await w.setFee(5);
    const [ethBal, usdcBal] = [await w.balance(w.taker.address), await w.usdcBalance(w.taker.address)];
    const e = await w.send(shown.plan.call, w.taker).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ContractError);
    expect(e).toMatchObject({ code: 'FeeAboveMax' });
    expect(isFeeAboveMax(e) && openRefusal(e) === 'fee-above-max').toBe(true);
    // The simulation refused it: nothing was signed, no swap exists, not a wei of gas was spent.
    expect(await w.swap(shown.plan.swapId)).toBe(null);
    expect([await w.balance(w.taker.address), await w.usdcBalance(w.taker.address)]).toEqual([ethBal, usdcBal]);
    // Re-plan at the new fee; it is lowered before the take lands: the take opens at the lower fee.
    const again = await plan(await usdcB());
    expect(again.plan).toMatchObject({ feeBps: 5, maxFeeBps: 5 });
    await w.setFee(2);
    const o = await send(again);
    expect(o.s).toMatchObject({ state: SWAP_STATE.PENDING, feeBps: 2 });
    const takerUsdc = await w.usdcBalance(w.taker.address);
    const done = await claimB(await noticedB(o));
    const fee = claimFee(o.pricing.amount, 2);
    expect(swapClaimPayout(done).fee).toBe(fee);
    expect(await w.usdcBalance(w.taker.address)).toBe(takerUsdc + o.pricing.amount - fee + o.pricing.deposit);
    await w.setFee(0);
  });

  it('a buy: the maker\'s quote accepts 0; the fee is raised → the lock reverts; a quote that accepts more opens; lowered → the lower fee', async () => {
    const zero = await signQuote({ direction: 0, maxFeeBps: 0 });
    const m = await w.maker();
    const use = { now: await w.now(), direction: 0, sender: takerAddr() };
    expect(await ethQuoteProblem(w.deployment, zero.q, zero.sig, m, { ...use, feeBps: 0 })).toBe(null);
    const shown = await plan(zero);
    expect(shown.plan).toMatchObject({ feePayer: 'maker', maxFeeBps: 0, feeBps: 0 });
    await w.setFee(5);
    const ethBal = await w.balance(w.taker.address);
    expect(await codeOfAsync(w.send(shown.plan.call, w.taker))).toBe('FeeAboveMax');
    expect(await w.swap(shown.plan.swapId)).toBe(null);
    expect(await w.balance(w.taker.address)).toBe(ethBal);
    // A client that reads the fee again is told before it builds anything.
    expect(await ethQuoteProblem(w.deployment, zero.q, zero.sig, m, { ...use, feeBps: 5 })).toBe('FeeAboveMax');
    await expect(plan(zero)).rejects.toMatchObject({ code: 'FeeAboveMax', payer: 'maker' });
    // The maker signs a quote that accepts up to the ceiling; the fee is lowered before the lock lands.
    const o = await plan(await signQuote({ direction: 0, maxFeeBps: 5 }));
    expect(o.plan).toMatchObject({ feeBps: 5, maxFeeBps: 5 });
    await w.setFee(3);
    const opened = await send(o);
    expect(opened.s).toMatchObject({ state: SWAP_STATE.PENDING, feeBps: 3 });
    const payoutBefore = await w.balance(w.payout.address);
    const done = await claimA(await noticedA(opened.s));
    const fee = claimFee(o.pricing.amount, 3);
    expect(swapClaimPayout(done)).toEqual({ fee, paid: o.pricing.amount - fee });
    expect(await w.balance(w.payout.address)).toBe(payoutBefore + o.pricing.amount - fee);
  });
});
