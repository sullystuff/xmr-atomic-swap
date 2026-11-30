// Amendment 2: the protocol fee is configuration. It is read from the chain and never assumed;
// a swap's amounts come from its own pinned fee; the payer (the maker in A, the taker in B)
// states the highest fee it accepts and an open above it is `FeeAboveMax`. Vectors: fee.json,
// the fee rows and sequences of transitions.json (replayed in machine.test.ts).
import { beforeAll, describe, expect, it } from 'vitest';
import { BorshInstructionCoder, type Idl } from '@coral-xyz/anchor';
import { Keypair, PublicKey } from '@solana/web3.js';
import { feeAccepted, feeOf, init, setFee } from '@xmrswap/core-wasm';
import { ACCOUNT_SIZE, type Address, CHAIN_CONSTS, type Config, DEV_PROGRAM_ID, INITIAL_FEE_BPS, MAX_FEE_BPS, type Maker, type Offer, type ProtocolFee, type Quote, SWAP_STATE, encodeAccount, feePayer } from '@xmrswap/protocol';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { decodeFunctionData } from 'viem';
import { ContractError, EthereumClient, XmrSwapContract } from '../src/ethereum/client.js';
import { planEthereumOpen, planSolanaOpen } from '../src/flows/open.js';
import { NO_SWAP, type OpenArgs, apply, errorOf } from '../src/machine/model.js';
import { FeeAboveMax, assertFeeAccepted, checkedFee, claimFee, feeLimit, formatFeeBps, isFeeAboveMax, openRefusal } from '../src/registry/fee.js';
import { CapReached } from '../src/registry/caps.js';
import { priceEthQuote, priceOffer, swapClaimPayout, takerReceives } from '../src/registry/pricing.js';
import { type RouterOffer, planRoute } from '../src/router/plan.js';
import { ethQuoteProblem, quoteFromMessage, signEthQuote } from '../src/signing/eip712.js';
import { offerProblem, offerTermsHash, solQuoteProblem } from '../src/signing/solana.js';
import { ProgramError, SolanaClient } from '../src/solana/client.js';
import { XmrSwapProgram } from '../src/solana/instructions.js';
import { configPda, makerPda } from '../src/solana/pdas.js';
import { FakeEthereum } from '../src/testing/ethereum.js';
import { FakeSolana } from '../src/testing/solana.js';
import { SdkError, codeOf, hex, hex0x, unhex } from '../src/util.js';
import { repoRoot, rng, vector } from './helpers.js';

beforeAll(async () => {
  await init();
});

const r = rng(41);
const X = 10n ** 12n;
const fee = (feeBps: number): ProtocolFee => ({ feeBps, maxFeeBps: MAX_FEE_BPS });
const caught = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return null;
};

describe('fee.json', () => {
  const v = vector('fee');
  it('the ceiling, the fresh value, set_fee, the fee of a claim and the binding rule', () => {
    expect([v.max_fee_bps, v.initial_fee_bps]).toEqual([MAX_FEE_BPS, INITIAL_FEE_BPS]);
    expect([MAX_FEE_BPS, INITIAL_FEE_BPS]).toEqual([5, 0]);
    for (const chain of ['solana', 'ethereum'] as const) expect(CHAIN_CONSTS[chain].maxFeeBps).toBe(5);
    const seen: Record<string, number> = {};
    for (const c of v.cases) {
      const i = c.input;
      seen[i.op] = (seen[i.op] ?? 0) + 1;
      if (i.op === 'set_fee') {
        const f = () => setFee(i.caller === 'admin', i.new_fee_bps);
        if (c.valid) expect(f(), c.name).toBe(c.output.fee_bps);
        else expect(codeOf(f), c.name).toBe(c.error);
      } else if (i.op === 'fee') {
        const amount = BigInt(i.amount);
        expect(claimFee(amount, i.fee_bps).toString(), c.name).toBe(c.output.fee);
        expect(feeOf(amount, i.fee_bps), c.name).toBe(claimFee(amount, i.fee_bps));
        // A: the maker receives amount − fee. The treasury is paid only when the fee is not zero.
        expect(swapClaimPayout({ direction: 0, amount, deposit: 0n, feeBps: i.fee_bps }).paid.toString(), c.name).toBe(c.output.to_claimer);
        expect(claimFee(amount, i.fee_bps) > 0n, c.name).toBe(c.output.treasury_payout);
      } else {
        expect(feeAccepted(i.fee_bps, i.max_fee_bps), c.name).toBe(c.valid);
        for (const direction of [0, 1]) {
          const e = caught(() => assertFeeAccepted(direction, i.fee_bps, i.max_fee_bps));
          if (c.valid) expect(e, c.name).toBe(null);
          else {
            expect(e, c.name).toBeInstanceOf(FeeAboveMax);
            expect(e, c.name).toMatchObject({ code: c.error, feeBps: i.fee_bps, maxFeeBps: i.max_fee_bps, payer: direction === 0 ? 'maker' : 'taker' });
          }
        }
      }
    }
    expect(seen).toEqual({ set_fee: 11, fee: 11, accept: 7 });
  });

  it('the vectors added to transitions.json are there to be replayed (machine.test.ts replays every row and sequence)', () => {
    const t = vector('transitions');
    for (const chain of ['solana', 'ethereum'] as const) {
      expect(t.sequences.filter((q: any) => q.chain === chain && q.name.startsWith('fee/')).length).toBe(49);
      expect(t.multi_sequences.filter((q: any) => q.chain === chain && q.name.startsWith('fee/')).length).toBe(2);
      expect(t.rows.filter((x: any) => x.chain === chain && (x.step.env.fee_bps !== undefined || x.step.args.max_fee_bps !== undefined)).length).toBe(14);
    }
  });
});

describe('a swap keeps the fee it opened with; only lock and take read the fee in force', () => {
  const baseArgs = (over: Partial<OpenArgs> = {}): OpenArgs => ({ offerMode: 0, approval: false, amount: 1_500_000_000n, xmr: X, wA: 60, wN: 600, dC: 5400, wC: 1800, wF: 604_800, depth: 10, depBps: 100, ...over });
  for (const chain of ['solana', 'ethereum'] as const) {
    it(`${chain}: the fee changes between reading an offer and opening against it, both directions`, () => {
      const env = (feeBps: number) => ({ takerCanReceive: true, makerCanReceive: true, treasuryCanReceive: true, openPending: 0, feeBps });
      // Windows inside each chain's own bounds.
      const args = (over: Partial<OpenArgs> = {}): OpenArgs => baseArgs(chain === 'ethereum' ? { wA: 600, wN: 1800, dC: 10_800, wC: 5400, ...over } : over);
      for (const name of ['lock', 'take'] as const) {
        // Read at 0, limit 0 (A: the maker's offer; B: the taker's default). The admin raises the fee: refused.
        expect(errorOf(chain, NO_SWAP, { name, args: args({ maxFeeBps: 0 }) }, 'taker', 1_800_000_000n, env(5)), name).toBe('FeeAboveMax');
        expect(errorOf(chain, NO_SWAP, { name, args: args({ maxFeeBps: 0 }) }, 'taker', 1_800_000_000n, env(1)), name).toBe('FeeAboveMax');
        // Read at 5, limit 5. The admin lowers the fee: the open proceeds at the lower fee.
        const lowered = apply(chain, NO_SWAP, { name, args: args({ maxFeeBps: 5 }) }, 'taker', 1_800_000_000n, env(0));
        expect(lowered.swap.feeBps, name).toBe(0);
        // Unchanged: opens at exactly the limit.
        expect(apply(chain, NO_SWAP, { name, args: args({ maxFeeBps: 3 }) }, 'taker', 1_800_000_000n, env(3)).swap.feeBps, name).toBe(3);
        // A refused open opens nothing and moves nothing.
        expect(codeOf(() => apply(chain, NO_SWAP, { name, args: args({ maxFeeBps: 2 }) }, 'taker', 1_800_000_000n, env(3))), name).toBe('FeeAboveMax');
      }
    });

    it(`${chain}: opened at 0 and settled after a raise pays no fee; opened at 5 and settled after a cut pays 5 bps`, () => {
      const seq = (name: string) => vector('transitions').sequences.find((q: any) => q.chain === chain && q.name === name);
      for (const dir of ['A', 'B']) {
        const raised = seq(`fee/${dir}/raised-while-open`);
        const claim = raised.steps.find((s: any) => s.call === 'claim');
        expect(claim.expect.payouts.some((p: any) => p.to === 'treasury'), `${dir} raised`).toBe(false);
        expect(claim.env.fee_bps ?? 5, `${dir} raised: the fee in force at the claim`).toBe(5);
        const lowered = seq(`fee/${dir}/lowered-while-open`);
        const claim2 = lowered.steps.find((s: any) => s.call === 'claim');
        const amount = BigInt(lowered.steps[0].expect.swap.amount);
        expect(claim2.expect.payouts.find((p: any) => p.to === 'treasury').amount, `${dir} lowered`).toBe(claimFee(amount, 5).toString());
        expect(claim2.env.fee_bps, `${dir} lowered: the fee in force at the claim`).toBe(0);
      }
    });
  }

  it('a figure for an existing swap comes from its own fee, whatever is in force', () => {
    const amount = 1_500_000_000n;
    expect(swapClaimPayout({ direction: 0, amount, deposit: 15_000_000n, feeBps: 0 })).toEqual({ fee: 0n, paid: amount });
    expect(swapClaimPayout({ direction: 0, amount, deposit: 15_000_000n, feeBps: 5 })).toEqual({ fee: 750_000n, paid: amount - 750_000n });
    // B: the payout address gets amount − fee and the take deposit.
    expect(swapClaimPayout({ direction: 1, amount, deposit: 15_000_000n, feeBps: 2 })).toEqual({ fee: 300_000n, paid: amount - 300_000n + 15_000_000n });
    expect(swapClaimPayout({ direction: 1, amount, deposit: 15_000_000n, feeBps: 0 }).paid).toBe(amount + 15_000_000n);
  });
});

describe('pricing and plans use the fee read from the chain', () => {
  const PROGRAM = new PublicKey(DEV_PROGRAM_ID);
  const idl = JSON.parse(readFileSync(path.join(repoRoot, 'interfaces/solana/xmr_swap.idl.json'), 'utf8'));
  const coder = new BorshInstructionCoder(idl as Idl);
  const program = new XmrSwapProgram(PROGRAM, new PublicKey(r.bytes(32)));
  const taker = Keypair.fromSeed(r.bytes(32)).publicKey.toBase58();
  const maker = makerPda(PROGRAM, new PublicKey(r.bytes(32))).toBase58();
  const makerRec = { encKeyVersion: 4, operator: Keypair.fromSeed(r.bytes(32)).publicKey.toBase58() } as Maker;
  const seed = r.bytes(32);
  const offer = (direction: number, over: Partial<Offer> = {}): Offer => {
    const base = { maker, asset: 0, direction, enabled: 1, mode: 0, seq: 17n, updatedAt: 1_800_000_000n, validSecs: 60, minXmr: X / 10n, maxXmr: 100n * X, capacityXmr: 100n * X, priceAbove: [0n, 0n, 0n], prices: [150_000_000n, 0n, 0n], depthAbove: [0n, 0n, 0n], depths: Uint8Array.of(2, 0, 0), depBps: 100, wA: 60, wN: 600, dC: 6060, wC: 1800, wF: 604_800, wZ: 0, maxFeeBps: 5, poolFilled: 1, poolUsed: 0, ...over } as unknown as Offer;
    return { ...base, termsHash: offerTermsHash(base) };
  };
  const input = (over: object = {}) => ({ program, taker, makerPda: maker, maker: makerRec, seed, xmr: 2n * X, source: { offer: offer(1) }, rentExemptMinimum: 890_880n, ...over });
  const takeArgs = (plan: ReturnType<typeof planSolanaOpen>) => (coder.decode(Buffer.from(plan.instructions.at(-1)!.data))!.data as any).args;

  it('prices "you receive" at the fee in force; without one the figure is the bound at the ceiling and says so', () => {
    const o = offer(1);
    const amount = 300_000_000n;
    expect(priceOffer(o, 2n * X, undefined, 0)).toMatchObject({ amount, fee: 0n, feeBps: 0, feeKnown: true });
    expect(takerReceives(priceOffer(o, 2n * X, undefined, 0))).toBe(amount);
    expect(priceOffer(o, 2n * X, undefined, 5)).toMatchObject({ fee: 150_000n, feeBps: 5, feeKnown: true });
    expect(takerReceives(priceOffer(o, 2n * X, undefined, 3))).toBe(amount - 90_000n);
    expect(priceOffer(o, 2n * X)).toMatchObject({ fee: 150_000n, feeBps: MAX_FEE_BPS, feeKnown: false });
    for (const bad of [6, -1, 1.5]) expect(codeOf(() => priceOffer(o, 2n * X, undefined, bad))).toBe('BadFee');
    const q = quoteFromMessage(vector('eip712').cases[0].input.typed_data.message);
    expect(priceEthQuote(q, 2n * X, undefined, 0).fee).toBe(0n);
    expect(priceEthQuote(q, 2n * X, undefined, 5).fee).toBe(60_500_000_000_000n);
  });

  it('Solana sell: the taker pays and bounds the fee in take; the default limit is exactly the fee it was shown', () => {
    // No fee read: no plan. The SDK never assumes a fee.
    expect(codeOf(() => planSolanaOpen(input()))).toBe('FeeUnknown');
    const at0 = planSolanaOpen(input({ fee: fee(0) }));
    expect(at0).toMatchObject({ direction: 1, feePayer: 'taker', feeBps: 0, maxFeeBps: 0, fee: 0n });
    expect(takeArgs(at0).max_fee_bps).toBe(0);
    const at5 = planSolanaOpen(input({ fee: fee(5) }));
    expect(at5).toMatchObject({ feeBps: 5, maxFeeBps: 5, fee: 150_000n });
    expect(takeArgs(at5).max_fee_bps).toBe(5);
    // A taker that accepts more than it was shown says so; a figure above the ceiling is the ceiling.
    expect(takeArgs(planSolanaOpen(input({ fee: fee(0), maxFeeBps: 2 }))).max_fee_bps).toBe(2);
    expect(planSolanaOpen(input({ fee: fee(1), maxFeeBps: 400 })).maxFeeBps).toBe(5);
    // A limit under the fee in force can only be refused: said before anything is signed.
    const e = caught(() => planSolanaOpen(input({ fee: fee(3), maxFeeBps: 2 })));
    expect(e).toBeInstanceOf(FeeAboveMax);
    expect(e).toMatchObject({ feeBps: 3, maxFeeBps: 2, payer: 'taker' });
    expect((e as Error).message).toBe('FeeAboveMax: the protocol fee is 3 bps, above the 2 bps the taker accepts');
    // In a sell the offer's own limit is not checked: the maker does not pay.
    expect(planSolanaOpen(input({ fee: fee(5), source: { offer: offer(1, { maxFeeBps: 0 }) } })).maxFeeBps).toBe(5);
    // The plan's limit is what the chain is given: raise → refused, lower → opens at the lower fee.
    const env = (feeBps: number) => ({ takerCanReceive: true, makerCanReceive: true, treasuryCanReceive: true, openPending: 0, feeBps });
    const open = { offerMode: 0, approval: false, amount: at0.amount, xmr: 2n * X, wA: 60, wN: 600, dC: 6060, wC: 1800, wF: 604_800, depth: 2, depBps: 100 };
    expect(errorOf('solana', NO_SWAP, { name: 'take', args: { ...open, maxFeeBps: at0.maxFeeBps } }, 'taker', 1_800_000_000n, env(5))).toBe('FeeAboveMax');
    expect(apply('solana', NO_SWAP, { name: 'take', args: { ...open, maxFeeBps: at5.maxFeeBps } }, 'taker', 1_800_000_000n, env(0)).swap).toMatchObject({ state: SWAP_STATE.PENDING, feeBps: 0 });
  });

  it('Solana buy: the maker pays; its offer or quote carries the limit, the terms hash covers it, and the taker is shown it', () => {
    const o5 = offer(0);
    const o0 = offer(0, { maxFeeBps: 0 });
    // The limit is a term: two offers that differ only in it hash differently; one at the ceiling hashes as before the amendment.
    expect(hex(o5.termsHash)).not.toBe(hex(o0.termsHash));
    const lock = planSolanaOpen(input({ source: { offer: o5 }, fee: fee(5) }));
    expect(lock).toMatchObject({ direction: 0, feePayer: 'maker', feeBps: 5, maxFeeBps: 5, fee: 150_000n });
    expect(hex(Uint8Array.from((coder.decode(Buffer.from(lock.instructions[0]!.data))!.data as any).args.expected_terms_hash))).toBe(hex(o5.termsHash));
    // Without a fee read a buy can still be planned (the taker does not pay); the figure shown is the bound at the maker's limit.
    expect(planSolanaOpen(input({ source: { offer: o5 } }))).toMatchObject({ feeBps: null, maxFeeBps: 5, fee: 150_000n });
    expect(planSolanaOpen(input({ source: { offer: o0 } }))).toMatchObject({ feeBps: null, maxFeeBps: 0, fee: 0n });
    // The fee in force is above what the maker accepts: the lock would be refused.
    const e = caught(() => planSolanaOpen(input({ source: { offer: o0 }, fee: fee(1) })));
    expect(e).toMatchObject({ code: 'FeeAboveMax', payer: 'maker', feeBps: 1, maxFeeBps: 0 });
    expect(planSolanaOpen(input({ source: { offer: o0 }, fee: fee(0) })).fee).toBe(0n);
    // The taker names no limit in a buy.
    expect(codeOf(() => planSolanaOpen(input({ source: { offer: o5 }, fee: fee(0), maxFeeBps: 5 })))).toBe('BadFee');
    // A quote likewise.
    const quote = { maker, taker, asset: 0, direction: 0, depth: 25, xmr: 2n * X, amount: 300_000_000n, depBps: 50, quoteId: 9n, wZ: 0, maxFeeBps: 2 } as Quote;
    expect(planSolanaOpen(input({ source: { quote }, fee: fee(2) }))).toMatchObject({ maxFeeBps: 2, fee: 60_000n });
    expect(codeOf(() => planSolanaOpen(input({ source: { quote }, fee: fee(3) })))).toBe('FeeAboveMax');
    // The checks a UI runs on what it lists.
    const m = { paused: 0, quoteEpoch: 1 } as Maker;
    expect(offerProblem(o0, m, 1_800_000_010n, { feeBps: 0 })).toBe(null);
    expect(offerProblem(o0, m, 1_800_000_010n, { feeBps: 1 })).toBe('FeeAboveMax');
    expect(offerProblem(o0, m, 1_800_000_010n)).toBe(null);
    expect(offerProblem(offer(1, { maxFeeBps: 0 }), m, 1_800_000_010n, { feeBps: 5 })).toBe(null);
    const q = { ...quote, expiresAt: 1_800_000_100n, epoch: 1 } as Quote;
    const want = { makerPda: maker, taker, asset: 0, direction: 0, xmr: 2n * X, quoteId: 9n, now: 1_800_000_010n };
    expect(solQuoteProblem(q, m, { ...want, feeBps: 2 })).toBe(null);
    expect(solQuoteProblem(q, m, { ...want, feeBps: 3 })).toBe('FeeAboveMax');
  });

  it('Ethereum: take carries the taker\'s limit as its last argument; a buy is checked against the signed quote', async () => {
    const v = vector('eip712');
    const contract = new XmrSwapContract(v.domain.verifyingContract);
    const sig = unhex(v.cases[0].output.signature);
    const takerAddr = hex0x(r.bytes(20)) as Address;
    const mk = { encKeyVersion: 2, encKey: unhex(vector('notice').keys.maker_pub) };
    const qb = quoteFromMessage(v.cases.find((c: any) => c.name === 'quote-public-eth-b').input.typed_data.message);
    const base = { contract, taker: takerAddr, quote: qb, sig, maker: mk, seed, xmr: qb.minXmr, sessionBudget: 7n };
    const { IXmrSwapAbi } = await import('@xmrswap/protocol');
    const last = (plan: ReturnType<typeof planEthereumOpen>) => (decodeFunctionData({ abi: IXmrSwapAbi, data: plan.call.data }).args as unknown as unknown[]).at(-1);
    expect(codeOf(() => planEthereumOpen(base))).toBe('FeeUnknown');
    const at0 = planEthereumOpen({ ...base, fee: fee(0) });
    expect(at0).toMatchObject({ direction: 1, feePayer: 'taker', feeBps: 0, maxFeeBps: 0, fee: 0n });
    expect(last(at0)).toBe(0);
    const at5 = planEthereumOpen({ ...base, fee: fee(5) });
    expect(last(at5)).toBe(5);
    expect(at5.fee).toBe(claimFee(at5.amount, 5));
    expect(last(planEthereumOpen({ ...base, fee: fee(0), maxFeeBps: 4 }))).toBe(4);
    expect(codeOf(() => planEthereumOpen({ ...base, fee: fee(4), maxFeeBps: 3 }))).toBe('FeeAboveMax');
    // The builder refuses a take with no limit.
    expect(codeOf(() => contract.take({ quote: qb, sig, xmr: qb.minXmr, deposit: 1n, minReceive: 1n, swapNonce: r.bytes(16), sessionKey: takerAddr, sessionBudget: 0n, takerKeys: { spendPub: r.bytes(32), key: takerAddr, key2: takerAddr, viewShare: r.bytes(32), encKey: r.bytes(32), makerEncVersion: 1, makerEncKey: r.bytes(32) }, payout: takerAddr } as never))).toBe('BadFee');

    // A buy: the maker's signed quote carries its limit (the vectors have quotes at 0 and at 2).
    const withLimit = (n: number) => v.cases.find((c: any) => c.input.typed_data?.primaryType === 'Quote' && c.input.typed_data.message.maxFeeBps === n && c.input.typed_data.message.direction === 0);
    const c2 = withLimit(2);
    expect(c2).toBeDefined();
    const q2 = quoteFromMessage(c2.input.typed_data.message);
    expect(q2.maxFeeBps).toBe(2);
    const leaf = { index: 1, key: takerAddr, key2: takerAddr, spendPub: r.bytes(32), proof: [r.bytes(32)] };
    const buy = { contract, taker: takerAddr, quote: q2, sig: unhex(c2.output.signature), maker: mk, seed, xmr: q2.minXmr, sessionBudget: 7n, leaf };
    expect(planEthereumOpen({ ...buy, fee: fee(2) })).toMatchObject({ direction: 0, feePayer: 'maker', feeBps: 2, maxFeeBps: 2 });
    expect(planEthereumOpen(buy)).toMatchObject({ feeBps: null, maxFeeBps: 2 });
    expect(caught(() => planEthereumOpen({ ...buy, fee: fee(3) }))).toMatchObject({ code: 'FeeAboveMax', payer: 'maker' });
    // The quote check a UI runs: signed by the operator, and its limit against the fee in force.
    const operatorKey = hex0x(r.bytes(32));
    const { privateKeyToAccount } = await import('viem/accounts');
    const operator = privateKeyToAccount(operatorKey).address.toLowerCase() as Address;
    const d = { chainId: 31337n, contract: v.domain.verifyingContract as Address };
    const q = { ...q2, validUntil: 1_800_000_200n, epoch: 3 };
    const s = await signEthQuote(operatorKey, d, q);
    const state = { operator, paused: false, quoteEpoch: 3 };
    const use = { now: 1_800_000_000n, direction: 0, sender: takerAddr };
    expect(await ethQuoteProblem(d, q, s, state as never, { ...use, feeBps: 2 })).toBe(null);
    expect(await ethQuoteProblem(d, q, s, state as never, { ...use, feeBps: 3 })).toBe('FeeAboveMax');
    expect(await ethQuoteProblem(d, q, s, state as never, use)).toBe(null);
    // The limit is signed: a quote altered to accept more does not verify.
    expect(await ethQuoteProblem(d, { ...q, maxFeeBps: 5 }, s, state as never, { ...use, feeBps: 3 })).toBe('BadSigner');
  });

  it('the router drops a maker whose offer accepts less than the fee in force, and says why', () => {
    const SOL = 10n ** 9n;
    const ro = (id: string, over: Partial<RouterOffer>): RouterOffer => {
      const raw = offer(0, { prices: [150n * SOL / 100n, 0n, 0n], depths: Uint8Array.of(25, 0, 0) } as never);
      return { id, makerId: id, chain: 'solana', asset: 0, minXmr: raw.minXmr, maxXmr: raw.maxXmr, capacityXmr: raw.capacityXmr, mode: 0, approvalWindow: 60, depBps: 100, withholdRate: 0, faultRate: 0, price: (x) => priceOffer(raw, x), ...over };
    };
    const order = { totalPay: 30n * SOL, worstPrice: 2n * SOL, maxInFlight: 1000n * SOL, deadline: 1n, maxWaves: 1 };
    const plan = planRoute(order, [ro('zero', { maxFeeBps: 0, feeBps: 5 }), ro('five', { maxFeeBps: 5, feeBps: 5 }), ro('unknown', {})]);
    expect(plan.dropped).toContainEqual({ offerId: 'zero', reason: 'fee-above-max' });
    expect(plan.waves[0]!.legs.every((l) => l.offerId !== 'zero')).toBe(true);
    expect(planRoute(order, [ro('zero', { maxFeeBps: 0, feeBps: 0 })]).waves[0]!.legs[0]!.offerId).toBe('zero');
  });
});

describe('reading the fee, the limit a payer states, and the refusal as an expected outcome', () => {
  it('Solana: getFee reads Config.fee_bps (offset 188) and the ceiling; a fresh deployment is zero', async () => {
    const PROGRAM = new PublicKey(DEV_PROGRAM_ID);
    const fake = new FakeSolana();
    const client = new SolanaClient({ transport: fake, programId: PROGRAM });
    await expect(client.getFee()).rejects.toMatchObject({ code: 'NotInitialized' });
    const key = () => Keypair.fromSeed(r.bytes(32)).publicKey.toBase58();
    const config = (feeBps: number): Config => ({ admin: key(), treasuryAuthority: key(), clusterTag: r.bytes(32), usdcMint: key(), splitMode: 0, bump: 255, treasuryBump: 254, capsOn: 1, maxSwap: [0n, 0n], maxOpen: [0n, 0n], openValue: [0n, 0n], feeBps, reserved: new Uint8Array(66) });
    const put = (feeBps: number) => fake.setAccount(configPda(PROGRAM).toBase58(), PROGRAM.toBase58(), encodeAccount('Config', config(feeBps), ACCOUNT_SIZE.Config));
    put(0);
    expect(await client.getFee()).toEqual({ feeBps: 0, maxFeeBps: 5 });
    put(3);
    expect(await client.getFee()).toEqual({ feeBps: 3, maxFeeBps: 5 });
    expect(fake.accounts.get(configPda(PROGRAM).toBase58())!.data[188]).toBe(3);
    // An account that claims a fee above the ceiling is not a state this program can be in: not shown as a fee.
    put(6);
    await expect(client.getFee()).rejects.toMatchObject({ code: 'BadFee' });
    // set_fee: admin and config, two bytes of argument.
    const ix = new XmrSwapProgram(PROGRAM).setFee(key(), 5);
    expect(ix.keys.length).toBe(2);
    expect(ix.keys[1]).toMatchObject({ pubkey: configPda(PROGRAM), isWritable: true });
    expect([...ix.data.subarray(8)]).toEqual([5, 0]);
  });

  it('Ethereum: getFee reads feeBps() and MAX_FEE_BPS() at the tag asked for', async () => {
    const CONTRACT = vector('eip712').domain.verifyingContract as Address;
    const fake = new FakeEthereum(CONTRACT);
    const client = new EthereumClient({ transport: fake, contract: CONTRACT });
    fake.views.feeBps = (_a, ctx) => (ctx.tag === 'latest' ? 5 : 0);
    fake.views.MAX_FEE_BPS = () => 5;
    expect(await client.getFee()).toEqual({ feeBps: 0, maxFeeBps: 5 });
    expect(await client.getFee('latest')).toEqual({ feeBps: 5, maxFeeBps: 5 });
    fake.views.feeBps = () => 7;
    await expect(client.getFee()).rejects.toMatchObject({ code: 'BadFee' });
    fake.views.feeBps = () => 0;
    fake.views.MAX_FEE_BPS = () => 50;
    await expect(client.getFee()).rejects.toMatchObject({ code: 'BadFee' });
    const d = decodeFunctionData({ abi: (await import('@xmrswap/protocol')).IXmrSwapAbi, data: new XmrSwapContract(CONTRACT).setFeeBps(5).data });
    expect([d.functionName, d.args]).toEqual(['setFeeBps', [5]]);
  });

  it('the limit a payer states: by default exactly the fee in force, at most the ceiling', () => {
    expect(feeLimit(fee(0))).toBe(0);
    expect(feeLimit(fee(3))).toBe(3);
    expect(feeLimit(fee(0), 5)).toBe(5);
    expect(feeLimit(fee(0), 2)).toBe(2);
    expect(feeLimit(fee(0), 9_999)).toBe(5);
    for (const bad of [-1, 1.5, 70_000]) expect(codeOf(() => feeLimit(fee(0), bad))).toBe('BadFee');
    expect(checkedFee(5, 5)).toEqual({ feeBps: 5, maxFeeBps: 5 });
    expect([feePayer(0), feePayer(1)]).toEqual(['maker', 'taker']);
    expect([formatFeeBps(0), formatFeeBps(5), formatFeeBps(2), formatFeeBps(100)]).toEqual(['0%', '0.05%', '0.02%', '1%']);
  });

  it('FeeAboveMax is an expected outcome on every path: plan, simulation, landed transaction, both chains', () => {
    const cases: unknown[] = [new FeeAboveMax(5, 0, 'taker'), new ProgramError('FeeAboveMax', { InstructionError: [2, { Custom: 6056 }] }, []), new ContractError('FeeAboveMax', 'execution reverted'), new SdkError('FeeAboveMax')];
    for (const e of cases) {
      expect(isFeeAboveMax(e)).toBe(true);
      expect(openRefusal(e)).toBe('fee-above-max');
    }
    // Told apart from the other expected outcomes and from real failures.
    expect(openRefusal(new CapReached('OpenCapExceeded', { on: true, maxSwap: 1n, maxOpen: 1n, openValue: 1n }))).toBe('cap-reached');
    expect(openRefusal(new ProgramError('PriceMoved', {}, []))).toBe('price-moved');
    expect(openRefusal(new ProgramError('TermsChanged', {}, []))).toBe('offer-changed');
    expect(openRefusal(new ContractError('Expired', ''))).toBe('offer-changed');
    for (const e of [new ProgramError('FeeTooHigh', {}, []), new ProgramError('Unauthorized', {}, []), new Error('boom'), null, 'x']) {
      expect(isFeeAboveMax(e)).toBe(false);
      expect(openRefusal(e)).toBe(null);
    }
  });
});
