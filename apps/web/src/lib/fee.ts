/**
 * The protocol fee in words (Amendment 2). The fee is the admin's setting, read from the chain:
 * nothing here assumes a value. A swap pins the fee in force when it opens; the claimer pays it
 * out of what it receives: the maker when the taker buys XMR, the taker when it sells XMR.
 */
import type { Market, ProtocolFee } from '@xmrswap/protocol';
import { type SwapView, formatFeeBps, swapClaimPayout } from '@xmrswap/sdk';
import { ASSET_LABEL, formatAsset } from './format.js';

export const FEE_UNREADABLE = 'The protocol fee could not be read from the chain, so what you would receive is not known. Nothing can be taken until it is read.';

/** The rule, with the ceiling as the chain reports it. */
export const feeRule = (fee: ProtocolFee): string => `The protocol's admin can set up to ${formatFeeBps(fee.maxFeeBps)}; a swap keeps the fee it opened with.`;

/** The headline where the user decides: "none during the beta", or the rate. `null` fee = not read. */
export function feeHeadline(fee: ProtocolFee | null): string {
  if (!fee) return 'Protocol fee: not read from the chain';
  return fee.feeBps === 0 ? 'Protocol fee: none during the beta' : `Protocol fee: ${formatFeeBps(fee.feeBps)}`;
}

/** Who pays a non-zero fee in this direction and how much; empty at zero. */
export function feePayerText(fee: ProtocolFee | null, direction: number, amount: bigint | null, market: Market): string {
  if (!fee || fee.feeBps === 0) return '';
  const sum = amount === null ? '' : `${formatAsset(amount, market, 6)} ${ASSET_LABEL[market]}`;
  return direction === 0
    ? `The maker pays it out of what it receives${sum ? ` (${sum})` : ''}; it does not change what you pay or what you get.`
    : `You pay it when selling XMR: ${sum ? `${sum} is` : 'it is'} taken out of what you receive.`;
}

/** The whole statement for a review screen or the status page. */
export function feeStatement(fee: ProtocolFee | null, direction: number, amount: bigint | null, market: Market): string {
  if (!fee) return `${feeHeadline(fee)}.`;
  return [`${feeHeadline(fee)}.`, feePayerText(fee, direction, amount, market), feeRule(fee)].filter(Boolean).join(' ');
}

/** What a claimed sale paid, from the swap's own pinned fee (never the fee in force now). */
export function soldSum(s: Pick<SwapView, 'direction' | 'amount' | 'deposit' | 'feeBps'>, market: Market): { text: string; fee: bigint; paid: bigint } {
  const { fee, paid } = swapClaimPayout(s);
  const asset = ASSET_LABEL[market];
  const text =
    s.feeBps === 0 || fee === 0n
      ? `${formatAsset(s.amount, market)} ${asset} and your deposit`
      : `${formatAsset(s.amount, market)} ${asset}, less the ${formatFeeBps(s.feeBps)} protocol fee this swap opened with (${formatAsset(fee, market, 6)} ${asset}), and your deposit`;
  return { text, fee, paid };
}
