/**
 * What may be done about an intent whose outcome is not known yet (after a crash, or when a
 * transaction neither confirms nor dies). ONE function decides, for every intent the journal
 * can hold; a kind or a call without a class is a programming error and a test fails on it.
 *
 * `self_resolving`: idempotent, moves no funds to a third party and reveals no secret (offer
 * refreshes, key refills, quotes, registry writes, messages, the swap calls that only move the
 * state machine). Its fate decides itself: it is kept pending and looked up until it is
 * confirmed or can no longer land, then resolved "did not land" and planned afresh by the loop
 * that owns it. Never parked for review, never an alert.
 *
 * `guarded`: funds or a secret (XMR sends, claims, refunds, funding, deposit handling, payments
 * to venues and parked payouts). The same lookup applies first: a transaction that provably
 * cannot land any more is resolved "did not land" and re-planned from the journal. Only what
 * cannot be decided is parked for the maker, and never re-sent meanwhile.
 *
 * `local`: nothing leaves the process (building a Monero transaction). An interrupted one
 * simply did not happen.
 */
import type { IntentKind } from './db.js';

export type IntentClass = 'self_resolving' | 'guarded' | 'local';

/** Every call name a `sol_tx` / `eth_tx` intent can carry (`payload.call`), with its class. */
export const CALL_CLASS = {
  // ---- the board and the registry (operator key; repeated or re-planned by their own loops)
  refresh_offers: 'self_resolving',
  set_offer: 'self_resolving',
  refill_keys: 'self_resolving',
  post_quote: 'self_resolving',
  set_eth_quote: 'self_resolving',
  rotate_enc_key: 'self_resolving',
  set_onion: 'self_resolving',
  set_contacts: 'self_resolving',
  set_inbox_policy: 'self_resolving',
  set_paused: 'self_resolving',
  set_resumed: 'self_resolving',
  bump_epochs: 'self_resolving',
  revoke_approval: 'self_resolving',
  post_message: 'self_resolving',
  create_payout_token_account: 'self_resolving',
  // ---- swap calls that move only the state machine (no funds leave the maker, no secret)
  approve: 'self_resolving',
  reject: 'self_resolving',
  post_notice: 'self_resolving',
  set_ready: 'self_resolving',
  freeze: 'self_resolving',
  abort: 'self_resolving',
  close_swap: 'self_resolving',
  cancel_pending: 'self_resolving',
  expire_pending: 'self_resolving',
  refund_unnoticed: 'self_resolving',
  expire_unnoticed: 'self_resolving',
  erc20_approve: 'self_resolving',
  // ---- funds or a secret
  fund: 'guarded',
  claim: 'guarded',
  refund: 'guarded',
  withhold: 'guarded',
  publish_evidence: 'guarded',
  release_deposit: 'guarded',
  split_deposit: 'guarded',
  withdraw_owed: 'guarded',
  deliver_owed: 'guarded',
  push_owed: 'guarded',
} as const satisfies Record<string, IntentClass>;
export type KnownCall = keyof typeof CALL_CLASS;

/** The class of each intent kind that is not a chain call (those are classified by their call). */
const KIND_CLASS: Record<Exclude<IntentKind, 'sol_tx' | 'eth_tx'>, IntentClass> = {
  xmr_prepare: 'local',
  xmr_relay: 'guarded',
  xmr_sweep: 'guarded',
  xmr_split: 'guarded',
  xmr_send: 'guarded',
  venue_transfer: 'guarded',
  watch_register: 'self_resolving',
};

export class UnclassifiedIntent extends Error {
  constructor(what: string) {
    super(`intent ${what} has no class: add it to store/classify.ts`);
    this.name = 'UnclassifiedIntent';
  }
}

/** The class of an intent. Registry updates journal several calls as `a+b`: the most cautious class of the parts. */
export function classifyIntent(intent: { kind: IntentKind; payload: Record<string, unknown> }): IntentClass {
  if (intent.kind !== 'sol_tx' && intent.kind !== 'eth_tx') {
    const c = KIND_CLASS[intent.kind];
    if (c === undefined) throw new UnclassifiedIntent(`kind ${String(intent.kind)}`);
    return c;
  }
  const call = intent.payload['call'];
  if (typeof call !== 'string' || call === '') throw new UnclassifiedIntent(`${intent.kind} without a call`);
  let out: IntentClass = 'self_resolving';
  for (const part of call.split('+')) {
    // An operator instruction marker (`instruction:<action>`) is a crash-test label, never a stored intent's call.
    const c = (CALL_CLASS as Record<string, IntentClass>)[part];
    if (c === undefined) throw new UnclassifiedIntent(`call ${part}`);
    if (c === 'guarded') out = 'guarded';
  }
  return out;
}
/** As `classifyIntent`, but an intent written by an older or newer version that this one cannot classify is treated with the most caution. */
export const classOf = (intent: { kind: IntentKind; payload: Record<string, unknown> }): IntentClass => {
  try {
    return classifyIntent(intent);
  } catch {
    return 'guarded';
  }
};
