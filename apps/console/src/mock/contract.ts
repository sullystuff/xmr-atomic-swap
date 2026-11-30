/**
 * The offer, status and swap shapes of the daemon's API as values that can be checked at run time,
 * tied to the types at compile time.
 *
 * Two locks, so the mock cannot answer with something the daemon's contract does not allow:
 *
 * 1. `tsc` (part of `pnpm test` and `pnpm build`) fails when a shape here stops being the same
 *    type as `@xmrswap/protocol/daemon-api` plus the daemon's documented additions
 *    (`src/api/extensions.ts`): a field added, removed, retyped, or an enumerated value changed.
 *    Those are the types the daemon's `test/api-contract.test.ts` drives through this console's
 *    client.
 * 2. `test/mock-contract.test.ts` runs every answer of the mock through these shapes: an unknown
 *    key, a missing one, a wrong type or a value outside an enumeration fails the suite.
 */
import { COUNTER_NAMES, MARKETS, SWAP_STATE_NAMES } from '@xmrswap/protocol';
import type { ChainConnection, ChainFee, EffectiveOfferTerms, InboxItem, MarketCaps, SwapDeadlines, SwapExtras } from '@xmrswap/protocol/daemon-api';
import { OFFER_OFF_CODES, OFFER_STATES, PRICE_WAIT_CODES, PROBE_STATUSES, REDEEM_STATES, type BridgeProbe, type RebalanceX, type RedeemView, type ChainFeeX, type ChainConnectionX, type OfferViewX, type ParkedEntry, type PriceWait, type StatusX, type SwapDetailX, type SwapSummaryX } from '../api/extensions.js';

// ------------------------------------------------------------------ a small schema kit

export interface Schema<T> {
  readonly check: (v: unknown, path: string, out: string[]) => void;
  /** Type carrier only. */
  readonly _t?: T;
}
type Optional<T> = Schema<T> & { readonly optional: true };
export type Infer<S> = S extends Schema<infer T> ? T : never;
type Shape = Record<string, Schema<unknown>>;
type OptKeys<S> = { [K in keyof S]: S[K] extends { optional: true } ? K : never }[keyof S];
type Flat<T> = { [K in keyof T]: T[K] };
type ObjOf<S extends Shape> = Flat<{ [K in Exclude<keyof S, OptKeys<S>>]: Infer<S[K]> } & { [K in OptKeys<S>]?: Infer<S[K]> }>;

const show = (v: unknown): string => (v === undefined ? 'undefined' : JSON.stringify(v));
const prim = <T>(name: string): Schema<T> => ({
  check: (v, path, out) => {
    if (typeof v !== name) out.push(`${path}: expected a ${name}, got ${show(v)}`);
  },
});
export const str = prim<string>('string');
export const num = prim<number>('number');
export const bool = prim<boolean>('boolean');
/** One of the listed values. */
export const oneOf = <const T extends string | number | boolean>(values: readonly T[]): Schema<T> => ({
  check: (v, path, out) => {
    if (!(values as readonly unknown[]).includes(v)) out.push(`${path}: ${show(v)} is not one of ${values.map(show).join(', ')}`);
  },
});
export const nullable = <T>(s: Schema<T>): Schema<T | null> => ({
  check: (v, path, out) => {
    if (v !== null) s.check(v, path, out);
  },
});
export const arr = <T>(s: Schema<T>): Schema<T[]> => ({
  check: (v, path, out) => {
    if (!Array.isArray(v)) out.push(`${path}: expected an array, got ${show(v)}`);
    else v.forEach((x, i) => s.check(x, `${path}[${i}]`, out));
  },
});
export const either = <A, B>(a: Schema<A>, b: Schema<B>): Schema<A | B> => ({
  check: (v, path, out) => {
    const first: string[] = [];
    a.check(v, path, first);
    if (first.length === 0) return;
    const second: string[] = [];
    b.check(v, path, second);
    if (second.length > 0) out.push(...first);
  },
});
/** A key that may be absent. Present, it must match (and is not `undefined`). */
export const opt = <T>(s: Schema<T>): Optional<T> => ({ check: s.check, optional: true });
/** An object with exactly these keys: an unknown key is a finding. */
export const obj = <S extends Shape>(shape: S): Schema<ObjOf<S>> => ({
  check: (v, path, out) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      out.push(`${path}: expected an object, got ${show(v)}`);
      return;
    }
    const rec = v as Record<string, unknown>;
    for (const [k, s] of Object.entries(shape)) {
      if (!(k in rec) || rec[k] === undefined) {
        if (!(s as { optional?: boolean }).optional || k in rec) out.push(`${path}.${k}: ${k in rec ? 'is undefined' : 'is missing'}`);
      } else s.check(rec[k], `${path}.${k}`, out);
    }
    for (const k of Object.keys(rec)) if (!(k in shape)) out.push(`${path}.${k}: not in the contract`);
  },
});
/** Every finding of a value against a shape; empty when it conforms. */
export function findings<T>(schema: Schema<T>, value: unknown, name: string): string[] {
  const out: string[] = [];
  schema.check(value, name, out);
  return out;
}

// ------------------------------------------------------------------ the shapes

const chain = oneOf(['solana', 'ethereum']);
const market = oneOf<'sol' | 'usdc_sol' | 'eth' | 'usdc_eth'>(MARKETS);
const marketDirection = oneOf(['sell_xmr', 'buy_xmr']);
const capCode = oneOf(['SwapCapExceeded', 'OpenCapExceeded']);
const frozenBy = nullable(oneOf(['taker_side', 'maker', 'maker_watcher']));

export const offerTerms = obj({
  market,
  direction: marketDirection,
  enabled: bool,
  approval_mode: oneOf(['auto', 'window', 'advance']),
  approval_window_secs: num,
  notice_secs: num,
  claim_delay_secs: num,
  claim_window_secs: num,
  final_secs: num,
  deposit_bps: num,
  depth_tiers: arr(obj({ above_xmr: str, depth: num })),
  min_claim_delay_secs: num,
  freeze_window_secs: num,
});
export const priceWait = obj({
  code: oneOf(PRICE_WAIT_CODES),
  source: str,
  message: str,
  filled_secs: opt(num),
  window_secs: opt(num),
  ready_at: opt(num),
  tried: opt(arr(obj({ source: str, code: str, message: str }))),
});
export const offerView = obj({
  market,
  direction: marketDirection,
  live: bool,
  enabled: bool,
  disabled_reason: opt(str),
  reference_price: nullable(str),
  price_tiers: arr(obj({ above_xmr: str, price: str })),
  deviation_pct: num,
  min_xmr: str,
  max_xmr: str,
  capacity_xmr: str,
  capacity_limit: oneOf(['inventory', 'max_swap', 'max_open', 'config']),
  terms: offerTerms,
  key_pool: nullable(obj({ size: num, available: num })),
  seq_or_quote_id: nullable(str),
  updated_at: nullable(num),
  valid_until: nullable(num),
  // The daemon's additions.
  source: opt(str),
  fallbacks: opt(arr(str)),
  cross_check: opt(nullable(str)),
  priced_by: opt(nullable(str)),
  price_unit: opt(oneOf(['usd', 'asset'])),
  cap_reached: opt(nullable(capCode)),
  freeze_window_secs: opt(num),
  price_wait: opt(nullable(priceWait)),
  state: opt(oneOf(OFFER_STATES)),
  disabled_code: opt(nullable(oneOf(OFFER_OFF_CODES))),
  max_fee_bps: opt(nullable(num)),
  max_fee_setting: opt(either(oneOf(['current']), num)),
  fee_bps: opt(nullable(num)),
  fee_limit: opt(nullable(obj({ fee_bps: num, max_fee_bps: num }))),
  cap: opt(nullable(obj({ code: capCode, max_swap: str, max_open: str, open_value: str, headroom: str, frozen: bool }))),
});

export const chainConnection = obj({
  chain,
  connected: bool,
  endpoint: str,
  network: str,
  network_ok: bool,
  chain_time: nullable(num),
  clock_skew_secs: nullable(num),
  finality: opt(oneOf(['finalized', 'safe'])),
  contract: str,
  upgradeable: nullable(bool),
  upgrade_authority: nullable(str),
  last_error: opt(str),
  upgrade_status: opt(oneOf(['upgradable', 'immutable', 'unknown'])),
  upgrade_reason: opt(nullable(str)),
  upgrade_pending_authority: opt(nullable(str)),
  upgrade_implementation: opt(nullable(str)),
  upgrade_checked_at: opt(nullable(num)),
});
export const marketCaps = obj({
  market,
  caps: nullable(obj({ on: bool, max_swap: str, max_open: str, open_value: str, headroom: str, frozen: bool })),
  reason: opt(str),
});
export const chainFee = obj({ chain, fee_bps: nullable(num), max_fee_bps: num, accepted_max_fee_bps: num, seen_changed_at: opt(nullable(num)), previous_fee_bps: opt(nullable(num)), reason: opt(str) });
const alert = obj({ id: str, at: num, level: oneOf(['info', 'warning', 'critical']), kind: str, message: str, swap_ref: opt(str), acknowledged: bool });
export const statusView = obj({
  version: str,
  core_version: str,
  mode: oneOf(['dry_run', 'live']),
  started_at: num,
  uptime_secs: num,
  maker: obj({ solana: nullable(str), ethereum: nullable(str) }),
  chains: arr(chainConnection),
  monero: obj({ nodes: arr(obj({ label: str, ok: bool, height: nullable(num), top_hash: nullable(str) })), agree: bool, wallet_rpc_ok: bool, reorg_guard_active: bool }),
  tor: obj({ enabled: bool, onion: nullable(str), published: bool, reachable: nullable(bool), registry_onion: opt(nullable(str)) }),
  paused: obj({ owner: bool, operator: bool, guardrails: arr(str), chains: opt(arr(obj({ chain, owner: bool, operator: bool }))) }),
  needs_review: num,
  alerts: arr(alert),
  caps: arr(marketCaps),
  fees: arr(chainFee),
  program_build: obj({ program_id: str, expected_hash: nullable(str), on_chain_hash: nullable(str), matches: nullable(bool) }),
  watcher: obj({
    url: nullable(str),
    reachable: nullable(bool),
    solana: nullable(str),
    ethereum: nullable(str),
    watching: num,
    last_error: opt(str),
    reported: opt(nullable(obj({ solana: nullable(str), ethereum: nullable(str) }))),
    last_error_code: opt(nullable(str)),
  }),
  cap_reached: opt(arr(obj({ market: str, direction: str, code: capCode, reason: str }))),
  freezes: opt(num),
  degraded: opt(obj({ state: bool, reasons: arr(
        obj({
          code: str,
          message: str,
          chain: opt(chain),
          swap_ref: opt(str),
          behind_secs: opt(num),
          bound_secs: opt(num),
          nodes: opt(arr(str)),
          days: opt(num),
          threshold_days: opt(num),
          swaps: opt(num),
          threshold_swaps: opt(num),
          pass_ms: opt(num),
          bound_ms: opt(num),
          reachable: opt(nullable(bool)),
          error_code: opt(nullable(str)),
        }),
      ),
    }),
  ),
});

const swapAction = oneOf(['approve', 'reject', 'abort', 'withhold', 'release', 'publish-evidence']);
export const swapExtras = obj({ payout: nullable(str), watcher: nullable(str), freeze_window_secs: num, watching_until: nullable(num) });
export const parkedEntry = obj({ for: oneOf(['maker', 'taker', 'payout', 'treasury']), amount: str, account: nullable(str), action: oneOf(['withdraw', 'deliver', 'none']) });
const frozenInfo = obj({ t_freeze: num, t_ff: num, frozen_by: frozenBy });
const instruction = obj({ action: swapAction, at: num, status: oneOf(['carried_out', 'refused', 'pending']), reason: nullable(str), tx: nullable(str) });
const summaryShape = {
  chain,
  ref: str,
  market,
  direction: oneOf(['A', 'B']),
  state: oneOf(SWAP_STATE_NAMES),
  phase: str,
  taker: str,
  xmr: str,
  amount: str,
  deposit: str,
  depth: num,
  opened_at: num,
  next_deadline: nullable(obj({ at: num, label: str })),
  outcome: nullable(oneOf(COUNTER_NAMES)),
  needs_review: bool,
  actions: arr(swapAction),
  extras: swapExtras,
  fee_bps: num,
  // The daemon's additions.
  instruction: opt(nullable(instruction)),
  frozen: opt(nullable(frozenInfo)),
  parked: opt(arr(parkedEntry)),
  stuck: opt(arr(obj({ intent_id: str, call: str, tx: nullable(str), since: num, reason: nullable(str) }))),
  fee: opt(nullable(obj({ payer: oneOf(['maker', 'taker']), amount: str, claim_pays: str }))),
};
export const swapSummary = obj({ ...summaryShape, mode: opt(num) });
export const swapDeadlines = obj({
  t_lock: num,
  t_pending_deadline: nullable(num),
  t_active: nullable(num),
  t_note_deadline: nullable(num),
  t_notice: nullable(num),
  t_cut: nullable(num),
  t_claim_open: nullable(num),
  t_freeze: nullable(num),
  t_ff: nullable(num),
  t_ready: nullable(num),
  t_claim_deadline: nullable(num),
  t_final: num,
  t_exp: num,
  t_refund: nullable(num),
  t_hold: nullable(num),
  t_split: nullable(num),
  t_settled: nullable(num),
});
export const inboxItem = obj({
  id: str,
  at: num,
  direction: oneOf(['in', 'out']),
  transport: oneOf(['solana', 'tor', 'ethereum']),
  type: str,
  swap_ref: nullable(str),
  peer: str,
  text: nullable(str),
  action: nullable(oneOf(['release_deposit'])),
  read: bool,
  in_reply_to: nullable(str),
});
export const swapDetail = obj({
  ...summaryShape,
  mode: num,
  flags: num,
  deposit_state: num,
  deadlines: swapDeadlines,
  joint_address: nullable(str),
  lock_txid: nullable(str),
  lock_confirmations: nullable(num),
  lock_state: nullable(oneOf(['not-found', 'invalid', 'pending', 'confirming', 'confirmed'])),
  sweep_txid: nullable(str),
  evidence_published: bool,
  intents: arr(obj({ id: str, kind: str, status: oneOf(['planned', 'sent', 'confirmed', 'failed', 'needs_review']), tx: nullable(str), at: num })),
  messages: arr(inboxItem),
  last_error: nullable(str),
  freeze: opt(nullable(obj({ swap_ref: str, chain, direction: oneOf(['A', 'B']), taker: str, watcher: nullable(str), frozen_by: frozenBy, t_freeze: num, t_ff: num, at: num }))),
  watcher_ack: opt(nullable(obj({ watcher: str, watching_until: num, sig: str, at: num }))),
});

export const bridgeProbe = obj({
  ok: bool,
  checked_at: num,
  wallet: str,
  program: str,
  checks: arr(obj({ id: str, status: oneOf(PROBE_STATUSES), expected: nullable(str), found: str })),
  not_checked: arr(str),
  failed: arr(str),
});
export const redeemView = obj({
  id: str,
  venue: oneOf(['wxmr_bridge']),
  state: oneOf(REDEEM_STATES),
  wxmr: str,
  requested_wxmr: str,
  value_usd: num,
  payout_address: str,
  started_at: num,
  finished_at: nullable(num),
  txids: arr(str),
  detail: nullable(str),
  received: nullable(str),
  outcome: opt(oneOf(['pending', 'carried_out', 'refused', 'cancelled'])),
});
/** What `GET /api/rebalance` adds to the frozen response (the daemon's A35). */
export const rebalanceAdditions = obj({
  limits: obj({ max_cost_pct: nullable(num), max_per_tx_usd: nullable(num), max_per_day_usd: nullable(num), test_transfer_usd: num, max_wxmr_held: nullable(num), redeem_immediately: bool, require_heartbeat: bool }),
  priority: arr(str),
  allowlist: obj({ xmr: arr(str), sol: arr(str), eth: arr(str) }),
  bridge_probe: nullable(bridgeProbe),
  redeems: arr(redeemView),
});

// ------------------------------------------------------------------ the compile-time lock

/** The same type, in both directions, with the same keys. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? ([keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : false) : false) : false) : false;
type Holds<T extends true> = T;
/** Does not compile when a shape above and the protocol's type (with the daemon's additions) differ. */
export type ContractMatchesProtocol = [
  Holds<Same<Infer<typeof offerView>, OfferViewX>>,
  Holds<Same<Infer<typeof offerTerms>, EffectiveOfferTerms>>,
  Holds<Same<Infer<typeof priceWait>, PriceWait>>,
  Holds<Same<Infer<typeof statusView>, StatusX>>,
  Holds<Same<Infer<typeof chainConnection>, ChainConnectionX>>,
  Holds<Same<Omit<Infer<typeof chainConnection>, `upgrade_${'status' | 'reason' | 'pending_authority' | 'implementation' | 'checked_at'}`>, ChainConnection>>,
  Holds<Same<Infer<typeof marketCaps>, MarketCaps & { reason?: string }>>,
  Holds<Same<Infer<typeof chainFee>, ChainFeeX>>,
  Holds<Same<Omit<Infer<typeof chainFee>, 'seen_changed_at' | 'previous_fee_bps' | 'reason'>, ChainFee>>,
  Holds<Same<Infer<typeof swapSummary>, SwapSummaryX>>,
  Holds<Same<Infer<typeof swapDetail>, SwapDetailX>>,
  Holds<Same<Infer<typeof swapExtras>, SwapExtras>>,
  Holds<Same<Infer<typeof swapDeadlines>, SwapDeadlines>>,
  Holds<Same<Infer<typeof inboxItem>, InboxItem>>,
  Holds<Same<Infer<typeof parkedEntry>, ParkedEntry>>,
  Holds<Same<Infer<typeof bridgeProbe>, BridgeProbe>>,
  Holds<Same<Infer<typeof redeemView>, RedeemView>>,
  Holds<Same<Infer<typeof rebalanceAdditions>, Required<Pick<RebalanceX, 'limits' | 'priority' | 'allowlist' | 'bridge_probe' | 'redeems'>>>>,
];
