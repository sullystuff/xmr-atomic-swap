/**
 * ON-CHAIN ORDER of swaps: the one rule that decides between swaps wanting the same single-use
 * or limited resource (a pool leaf, exposure limits, an inventory output). The swap that was
 * opened first on its chain wins; never the order the daemon happens to discover or walk them.
 *
 * Within a chain: Ethereum by block number, then log index (logs are numbered across the whole
 * block, so the transaction's position is in it); Solana by the slot of the opening
 * transaction. A chain's clock never runs backwards with its blocks, so sorting by the swap's
 * own on-chain open time first never contradicts that, and gives one order across both chains
 * for the limits they share. A tie (same second on different chains, or the same Solana slot:
 * the position inside a slot is not read) falls back to the swap reference, so the result is
 * deterministic.
 */
import type { SwapRow } from '../store/db.js';

export type OpenOrder = [block: number, index: number];
type Ordered = Pick<SwapRow, 'ref' | 'chain' | 'opened_at'> & { facts: { openOrder?: OpenOrder } };

const UNKNOWN = Number.MAX_SAFE_INTEGER;
export function chainOrder(a: Ordered, b: Ordered): number {
  if (a.opened_at !== b.opened_at) return a.opened_at - b.opened_at;
  if (a.chain === b.chain) {
    const [ab, ai] = a.facts.openOrder ?? [UNKNOWN, UNKNOWN];
    const [bb, bi] = b.facts.openOrder ?? [UNKNOWN, UNKNOWN];
    if (ab !== bb) return ab - bb;
    if (ai !== bi) return ai - bi;
  }
  return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
}
/** Oldest first. */
export const inChainOrder = <T extends Ordered>(rows: T[]): T[] => [...rows].sort(chainOrder);
/** Whether `a` was opened before `b` on chain. */
export const opensBefore = (a: Ordered, b: Ordered): boolean => chainOrder(a, b) < 0;
