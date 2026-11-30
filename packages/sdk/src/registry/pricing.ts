/**
 * What a swap of a given size costs against an offer or a quote (SPEC 3.1 arithmetic). Rounding
 * (`payAmount`, `receiveAmount`, `depositOf`, `feeOf`) and the tier lookup are the core's.
 */
import { type EthQuote, depositOf, feeOf, payAmount, receiveAmount, tierValue as coreTierValue } from '@xmrswap/core-wasm';
import { type AssetCaps, type ChainName, MAX_FEE_BPS, type Offer, capsRefusal } from '@xmrswap/protocol';
import { SdkError } from '../util.js';
import { CapReached } from './caps.js';

/**
 * The value of the highest used tier with `xmr >= above[i]` (the core's `tierValue`). Tiers are
 * well formed when `above[0] == 0`, tier 0 is used (nonzero value), used thresholds strictly
 * increase and unused tiers trail. Anything else throws with code `TiersInvalid`.
 */
export function tierValue(above: readonly bigint[], values: readonly bigint[], xmr: bigint): bigint {
  if (above.length !== 3 || values.length !== 3) throw new SdkError('TiersInvalid', 'three tiers are expected');
  return coreTierValue([above[0]!, above[1]!, above[2]!], [values[0]!, values[1]!, values[2]!], xmr);
}

/** The terms a swap of `xmr` piconero gets. */
export interface Pricing {
  /** Asset base units per 1 XMR, from the size tier. */
  price: bigint;
  /** Monero confirmations required, from the depth tier. */
  depth: number;
  /** A: what the taker pays (`ceil`). B: what the maker escrows and the taker receives before the fee (`floor`). */
  amount: bigint;
  /** A: the part of `amount` that can be held. B: the take deposit the taker posts. */
  deposit: bigint;
  /**
   * Deducted from the claimer's payout on a claim: the maker's in A, the taker's in B. Computed
   * at `feeBps`: the fee in force passed in, or, when none was, the ceiling (an upper bound).
   */
  fee: bigint;
  /** The basis points `fee` was computed at. */
  feeBps: number;
  /** `false`: no fee was passed in and `fee` is the bound at the ceiling, not what a swap opened now would pay. */
  feeKnown: boolean;
}

function price(chain: ChainName, direction: number, xmr: bigint, tierXmr: readonly bigint[], tierPrice: readonly bigint[], depthXmr: readonly bigint[], depths: readonly number[], depBps: number, feeBps: number | undefined): Pricing {
  if (feeBps !== undefined && (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_FEE_BPS)) throw new SdkError('BadFee', `a protocol fee is 0 to ${MAX_FEE_BPS} basis points`);
  const bps = feeBps ?? MAX_FEE_BPS;
  const p = tierValue(tierXmr, tierPrice, xmr);
  const depth = Number(tierValue(depthXmr, depths.map(BigInt), xmr));
  const amount = direction === 0 ? payAmount(xmr, p, chain) : receiveAmount(xmr, p, chain);
  // Both contracts refuse a swap of nothing: a dust take that rounds to zero would lock XMR against no escrow.
  if (xmr === 0n || amount === 0n) throw new SdkError('AmountOutOfRange', 'a swap of zero XMR, or one whose amount rounds to zero, is refused');
  return { price: p, depth, amount, deposit: depositOf(amount, depBps), fee: feeOf(amount, bps), feeBps: bps, feeKnown: feeBps !== undefined };
}

/** With `caps`, a priced size the deployment's caps refuse throws `CapReached` (never a maker-limit error). */
function capped(p: Pricing, direction: number, caps: AssetCaps | undefined): Pricing {
  if (caps) {
    const refusal = capsRefusal(caps, direction === 0 ? 0 : 1, p.amount, p.deposit);
    if (refusal) throw new CapReached(refusal, caps);
  }
  return p;
}

/**
 * Price a size against a Solana offer. Throws `AmountOutOfRange` outside `min_xmr..max_xmr` and
 * `CapacityExceeded` above `capacity_xmr` (what the program checks at lock): the **maker's**
 * limits. With `caps` (the asset's, from `SolanaClient.getCaps`) a size over the per-swap cap or
 * the remaining open value throws `CapReached` (`SwapCapExceeded` / `OpenCapExceeded`): the
 * **deployment's** limit, which no other maker can lift.
 *
 * `feeBps` (Amendment 2) is the protocol fee in force, read from the chain (`getFee`): the fee a
 * swap opened now would be pinned to. Pass it wherever `fee` or `takerReceives` is shown.
 * Pricing does not apply the payer's limit: `planSolanaOpen` and `offerProblem` do.
 */
export function priceOffer(o: Offer, xmr: bigint, caps?: AssetCaps, feeBps?: number): Pricing {
  if (xmr < o.minXmr || xmr > o.maxXmr) throw new SdkError('AmountOutOfRange', `${xmr} piconero is outside the offer's ${o.minXmr}..${o.maxXmr}`);
  if (xmr > o.capacityXmr) throw new SdkError('CapacityExceeded', `${xmr} piconero is over the offer's capacity ${o.capacityXmr}`);
  return capped(price('solana', o.direction, xmr, o.priceAbove, o.prices, o.depthAbove, [...o.depths], o.depBps, feeBps), o.direction, caps);
}

/** Price a size against an Ethereum quote. Throws `AmountOutOfRange` outside `minXmr..maxXmr`, and `CapReached` against `caps` (`EthereumClient.capsOf(token)`). */
export function priceEthQuote(q: EthQuote, xmr: bigint, caps?: AssetCaps, feeBps?: number): Pricing {
  if (xmr < q.minXmr || xmr > q.maxXmr) throw new SdkError('AmountOutOfRange', `${xmr} piconero is outside the quote's ${q.minXmr}..${q.maxXmr}`);
  return capped(price('ethereum', q.direction, xmr, q.tierXmr, q.tierPrice, q.depthXmr, q.depth, q.depositBps, feeBps), q.direction, caps);
}

/**
 * What the taker's side receives on a completed sell (direction B), in the escrowed asset's
 * base units: `amount - fee`, with its take deposit returned on top. `p.fee` is at the fee the
 * pricing was given; for an existing swap use `swapClaimPayout`.
 */
export const takerReceives = (p: Pricing): bigint => p.amount - p.fee;

/**
 * What the claim of an existing swap pays its claimer, from the swap's **own** pinned fee
 * (`feeBps` of the record, never the fee in force): A, the maker gets `amount - fee`; B, the
 * payout address gets `amount - fee + deposit`.
 */
export function swapClaimPayout(s: { direction: number; amount: bigint; deposit: bigint; feeBps: number }): { fee: bigint; paid: bigint } {
  const fee = feeOf(s.amount, s.feeBps);
  return { fee, paid: s.direction === 0 ? s.amount - fee : s.amount - fee + s.deposit };
}
