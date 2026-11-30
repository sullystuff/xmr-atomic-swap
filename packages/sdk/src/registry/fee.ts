/**
 * The protocol fee as a client handles it (Amendment 2). The fee is configuration: read from
 * the chain (`SolanaClient.getFee`, `EthereumClient.getFee`), zero on a fresh deployment, never
 * above `MAX_FEE_BPS`, and never assumed. Three different numbers must not be confused:
 *
 *  - the fee **in force**: what a swap opened now would be charged;
 *  - a swap's **own** fee (`SwapView.feeBps`): pinned at its open; every amount of an existing
 *    swap is computed from it, whatever the configuration says later;
 *  - the payer's **limit** (`max_fee_bps`): the claimer pays the fee (the maker in direction A,
 *    the taker in B) and states the highest fee it accepts; an open while the fee in force is
 *    higher is refused with `FeeAboveMax`.
 */
import { MAX_FEE_BPS, type ProtocolFee, feeOfClaim, feePayer } from '@xmrswap/protocol';
import { SdkError } from '../util.js';

/**
 * An open the fee rule refuses: the fee in force is above what the payer accepts. Expected,
 * not a fault: the fee changed (or the maker's offer accepts less). Re-read the fee and the
 * offer, show the new figures, and plan again.
 */
export class FeeAboveMax extends SdkError {
  /** The fee in force the plan was checked against. */
  readonly feeBps: number;
  /** The payer's limit. */
  readonly maxFeeBps: number;
  readonly payer: 'maker' | 'taker';
  constructor(feeBps: number, maxFeeBps: number, payer: 'maker' | 'taker') {
    super('FeeAboveMax', `the protocol fee is ${feeBps} bps, above the ${maxFeeBps} bps the ${payer} accepts`);
    this.name = 'FeeAboveMax';
    this.feeBps = feeBps;
    this.maxFeeBps = maxFeeBps;
    this.payer = payer;
  }
}

/** Whether an error, from a plan, a simulation or a landed transaction on either chain, is the fee refusal. */
export function isFeeAboveMax(e: unknown): boolean {
  return e instanceof FeeAboveMax || (e instanceof SdkError && e.code === 'FeeAboveMax');
}

function checkBps(bps: number, what: string): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > 0xffff) throw new SdkError('BadFee', `${what} is a whole number of basis points, 0 to 65,535`);
}

/** Throw `FeeAboveMax` if an open in `direction` at `feeBps` in force would be refused for a payer accepting `maxFeeBps`. */
export function assertFeeAccepted(direction: number, feeBps: number, maxFeeBps: number): void {
  checkBps(feeBps, 'the fee');
  checkBps(maxFeeBps, 'the fee limit');
  if (feeBps > maxFeeBps) throw new FeeAboveMax(feeBps, maxFeeBps, feePayer(direction === 0 ? 0 : 1));
}

/**
 * The limit a payer puts into what it signs or publishes. Default: exactly the fee in force
 * (a raise is then refused, not absorbed). A payer that wants to keep trading through a raise
 * names a higher limit, at most the ceiling (anything above it means "any fee" on chain and is
 * clamped here so the figure shown is the real bound).
 */
export function feeLimit(fee: ProtocolFee, wanted?: number): number {
  if (wanted === undefined) return fee.feeBps;
  checkBps(wanted, 'the fee limit');
  return Math.min(wanted, fee.maxFeeBps);
}

/** What a claim of `amount` pays in fee for a swap that opened at `feeBps`. Exactly zero at 0 bps. */
export const claimFee = (amount: bigint, feeBps: number): bigint => feeOfClaim(amount, feeBps);

/** The fee as text for a UI: `"0%"`, `"0.05%"`. */
export const formatFeeBps = (bps: number): string => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;

/** A fee read that is not within the ceiling is not a fee this protocol can have: refuse the endpoint's answer. */
export function checkedFee(feeBps: number, maxFeeBps: number): ProtocolFee {
  checkBps(feeBps, 'the fee');
  if (maxFeeBps !== MAX_FEE_BPS) throw new SdkError('BadFee', `the chain reports a fee ceiling of ${maxFeeBps} bps; this release knows ${MAX_FEE_BPS}`);
  if (feeBps > maxFeeBps) throw new SdkError('BadFee', `the chain reports a fee of ${feeBps} bps, above the ceiling of ${maxFeeBps}`);
  return { feeBps, maxFeeBps };
}

/**
 * Why an open failed, for the UI: the outcomes a client expects and answers by planning again,
 * told apart from a real failure (`null`).
 */
export type OpenRefusal = 'fee-above-max' | 'cap-reached' | 'price-moved' | 'offer-changed';
export function openRefusal(e: unknown): OpenRefusal | null {
  const code = (e as { code?: unknown } | null)?.code;
  switch (code) {
    case 'FeeAboveMax':
      return 'fee-above-max';
    case 'SwapCapExceeded':
    case 'OpenCapExceeded':
      return 'cap-reached';
    case 'PriceMoved':
    case 'SlippageExceeded':
      return 'price-moved';
    case 'TermsChanged':
    case 'SeqTooOld':
    case 'OfferStale':
    case 'QuoteExpired':
    case 'Expired':
    case 'StaleEpoch':
      return 'offer-changed';
    default:
      return null;
  }
}
