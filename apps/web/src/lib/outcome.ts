/**
 * Where the money of a finished sell-XMR swap actually is. The page never says "in your wallet"
 * from the swap's state alone: a claim pays the payout address bound at the take (which may not
 * be the taking wallet), and a payment the recipient could not accept is parked by the escrow
 * for that same address until someone delivers it.
 *
 * Which address gets what (SPEC 11.2): on a claim the proceeds and the take deposit both go to
 * the payout address; on every other exit the deposit goes back to the wallet that took the offer.
 */
import { type SwapView, endedInClaim } from '@xmrswap/sdk';
import { shorten } from './format.js';

export type Proceeds =
  /** Paid into the wallet that took the offer. */
  | { where: 'wallet' }
  /** Paid to the payout address, which is not the taking wallet. */
  | { where: 'payout'; address: string }
  /** Claimed, but held by the escrow for the payout address: not delivered yet. */
  | { where: 'parked-payout'; address: string; amount: bigint }
  /** Claimed, but held by the escrow for the taking wallet, which could not be paid. */
  | { where: 'parked-wallet'; amount: bigint };

/** For a sell-XMR swap that ended in a claim. `notePayout` is what this browser remembers when the swap account is closed. */
export function proceedsOf(s: SwapView | null, notePayout?: string): Proceeds {
  if (!s) return notePayout ? { where: 'payout', address: notePayout } : { where: 'wallet' };
  const other = s.payout === 'other' && !!s.payoutAddress;
  if (s.owedTaker > 0n) return other ? { where: 'parked-payout', address: s.payoutAddress!, amount: s.owedTaker } : { where: 'parked-wallet', amount: s.owedTaker };
  return other ? { where: 'payout', address: s.payoutAddress! } : { where: 'wallet' };
}

/** One line for lists. */
export function proceedsSummary(p: Proceeds): string {
  switch (p.where) {
    case 'wallet':
      return 'Complete. The proceeds and your deposit are in your wallet.';
    case 'payout':
      return `Complete. The proceeds and your deposit were paid to the payout address ${shorten(p.address)}, not to your wallet.`;
    case 'parked-payout':
      return `Claimed, but not delivered: the proceeds are parked for the payout address ${shorten(p.address)}. Open the swap to deliver them.`;
    case 'parked-wallet':
      return 'Claimed, but not paid out: the proceeds are parked for your wallet. Open the swap to withdraw them.';
  }
}

/** Whether a sell-XMR swap has ended in a claim (so `proceedsOf` applies). */
export const soldAndClaimed = (s: SwapView | null): boolean => !!s && s.direction === 1 && endedInClaim(s);
