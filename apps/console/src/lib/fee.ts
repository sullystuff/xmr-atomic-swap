/**
 * The protocol fee (Amendment 2): an admin-set value read from each chain, zero on a fresh
 * deployment, never above the ceiling, pinned into a swap when it opens. The claimer pays it:
 * the maker when a taker buys XMR from it (`sell_xmr`, direction A), the taker when it sells.
 * Nothing here knows a fee: every figure comes from the daemon's `status.fees`, an offer view or
 * a swap's own `fee_bps`.
 */
import { MARKET_CHAIN, type ChainName } from '@xmrswap/protocol';
import type { ChainFee } from '@xmrswap/protocol/daemon-api';
import type { OfferViewX } from '../api/extensions.js';

/** Basis points as a percentage: 3 → "0.03%". */
export const bpsPct = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

/** `floor(amount × bps / 10^4)`, the protocol's own rounding. Exactly zero at 0 bps. */
export const feeOfAmount = (amount: string | bigint, bps: number): bigint => (BigInt(amount) * BigInt(bps)) / 10_000n;

export const feeOfChain = (fees: readonly ChainFee[] | undefined, chain: ChainName): ChainFee | undefined => fees?.find((f) => f.chain === chain);

export interface OfferFee {
  /** The maker pays the fee on this offer (it sells XMR); otherwise the taker does and states its own limit. */
  makerPays: boolean;
  /** The fee in force on the offer's chain; `null` when unknown. */
  feeBps: number | null;
  ceilingBps: number | null;
  /** The maker's own limit; `null` = the offer follows the fee in force; `undefined` = not known. */
  limitBps: number | null | undefined;
  /** The fee in force is above the offer's limit: the offer takes no new swaps until the limit is raised. */
  above: boolean;
}
/**
 * The fee as it bears on one offer, from the daemon's fields: `fee_bps` and `max_fee_setting` on
 * the offer view and its `fee_above_limit` state. A daemon that sends none of them leaves the
 * frozen `status.fees` (the fee in force and the highest limit its offers accept on that chain).
 */
export function offerFee(o: OfferViewX, fees: readonly ChainFee[] | undefined): OfferFee {
  const f = feeOfChain(fees, MARKET_CHAIN[o.market]);
  const makerPays = o.direction === 'sell_xmr';
  const feeBps = o.fee_limit?.fee_bps ?? (o.fee_bps !== undefined ? o.fee_bps : (f?.fee_bps ?? null));
  const limitBps = !makerPays ? undefined : o.max_fee_setting !== undefined ? (o.max_fee_setting === 'current' ? null : o.max_fee_setting) : o.fee_limit ? o.fee_limit.max_fee_bps : f ? f.accepted_max_fee_bps : undefined;
  const above = makerPays && (o.state !== undefined ? o.state === 'fee_above_limit' : o.terms.enabled && feeBps !== null && typeof limitBps === 'number' && feeBps > limitBps);
  return { makerPays, feeBps, ceilingBps: f?.max_fee_bps ?? null, limitBps: above && o.fee_limit ? o.fee_limit.max_fee_bps : limitBps, above };
}

/**
 * What the maker keeps per XMR on a sell-XMR offer once the fee in force is paid, and how far
 * that is over the reference: from the published price itself, so it holds however the daemon
 * priced the fee in. `null` when there is no price or no reference.
 */
export function makerNet(o: OfferViewX, feeBps: number): { net: bigint; overReferencePct: number } | null {
  const price = o.price_tiers[0]?.price;
  if (price === undefined || o.reference_price === null || BigInt(o.reference_price) === 0n) return null;
  const net = BigInt(price) - feeOfAmount(price, feeBps);
  // Six significant decimals of the ratio are plenty for a percentage shown to three places.
  const ratio = Number((net * 100_000_000n) / BigInt(o.reference_price)) / 100_000_000;
  return { net, overReferencePct: (ratio - 1) * 100 };
}
