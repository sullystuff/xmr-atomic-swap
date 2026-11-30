/**
 * What the real daemon's API adds to the frozen `@xmrswap/protocol` types
 * (`packages/daemon/DEVIATIONS.md`, "Console contract" A1 to A10). Every addition is optional
 * here, so the console also works against a daemon that predates it.
 */
import type { ChainName } from '@xmrswap/protocol';
import type { Alert, ApprovalsResponse, ChainFee, MarketCaps, PendingApproval, RegistrationTxResponse, ChainConnection, ConfigIssue, ConfigValidation, FeesResponse, OfferView, OffersResponse, RebalanceResponse, RefillView, RegistrationResponse, StatusResponse, SwapAction, SwapActionResponse, SwapDetail, SwapSummary, SwapsResponse, TxResult } from '@xmrswap/protocol/daemon-api';

/** A10: what became of an operator instruction. */
export type ActionOutcome = 'carried_out' | 'refused' | 'pending';
/** The daemon's documented list (its A16, with the three freeze reasons A26 adds). */
export const REFUSAL_REASONS = [
  'freeze-not-available',
  'freeze-window-closed',
  'already-frozen',
  'ready-already-set',
  'refund-window-closed',
  'abort-window-closed',
  'already-settled',
  'cannot-exit-after-funding',
  'reject-not-available',
  'hold-ended',
  'no-deposit-held',
  'not-available-in-state',
  'dry-run',
] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export interface SwapActionResult extends SwapActionResponse {
  outcome?: ActionOutcome;
  /** Present when `outcome` is `refused`. A reason this console does not know is still shown, with the daemon's `detail`. */
  refused?: RefusalReason | (string & {});
}
export interface SwapInstruction {
  action: SwapAction;
  at: number;
  status: ActionOutcome;
  reason: string | null;
  tx: string | null;
}
/** A13: every summary carries the approval mode and the operator's latest instruction. */
export interface SummaryExtras {
  mode?: number;
  /** The operator's latest instruction and what became of it. */
  instruction?: SwapInstruction | null;
}
/** A28: a payout the contract could not deliver, and the one action that moves it. */
export interface ParkedEntry {
  for: 'maker' | 'taker' | 'payout' | 'treasury';
  amount: string;
  /** The taker or the payout address; `null` for the maker's and the treasury's. */
  account: string | null;
  /** `withdraw` = the owner key signs; `deliver` = the daemon pushes it; `none` = only its owner can pull it. */
  action: 'withdraw' | 'deliver' | 'none';
}
/** A32: a transaction of the swap that is neither confirmed nor dead (what `needs_review` is about). */
export interface StuckTx {
  intent_id: string;
  call: string;
  tx: string | null;
  since: number;
  reason: string | null;
}
export type SwapSummaryX = SwapSummary & SummaryExtras & { frozen?: FrozenInfo | null; parked?: ParkedEntry[]; stuck?: StuckTx[]; fee?: SwapFeeView | null };
/** A32: a configuration issue may carry a code with its figures. */
export type ConfigIssueX = ConfigIssue & { code?: string; source?: string; needs?: string; has?: string | null; lacks?: string };
/** A27: why the daemon counts itself degraded. It keeps running in every one of these. */
export interface DegradedReason {
  code: string;
  message: string;
  chain?: ChainName;
  swap_ref?: string;
  /** A32: the figures of each code. `chain_behind`. */
  behind_secs?: number;
  bound_secs?: number;
  /** `monero_node_down`. */
  nodes?: string[];
  /** `fee_runway`: days on Solana, swaps on Ethereum. */
  days?: number;
  threshold_days?: number;
  swaps?: number;
  threshold_swaps?: number;
  /** `executor_slow`. */
  pass_ms?: number;
  bound_ms?: number;
  /** `watcher_not_watching`. */
  reachable?: boolean | null;
  error_code?: string | null;
}
/** A28: `withdraw-owed-tx` also says which address must sign, and in what role. */
export type WithdrawOwedTx = RegistrationTxResponse & { account?: string; role?: 'owner' | 'payout' | 'operator' };
export type SwapDetailX = SwapDetail & SummaryExtras & FreezeExtras & { parked?: ParkedEntry[]; stuck?: StuckTx[]; fee?: SwapFeeView | null };
export interface SwapsX extends SwapsResponse {
  swaps: SwapSummaryX[];
}

/** A11: whether the program or contract can still be changed, read from chain state. */
export type UpgradeStatus = 'upgradable' | 'immutable' | 'unknown';
export interface ChainConnectionX extends ChainConnection {
  upgrade_status?: UpgradeStatus;
  /** Why the status is unknown. */
  upgrade_reason?: string | null;
  /** Ethereum: a two-step ownership transfer that is waiting. */
  upgrade_pending_authority?: string | null;
  /** Ethereum: the implementation behind the proxy. Solana: the ProgramData account. */
  upgrade_implementation?: string | null;
  upgrade_checked_at?: number | null;
}
/** A13: which refills still need the maker. */
export interface RefillViewX extends RefillView {
  /** Held, or failed with funds possibly still at the venue. */
  needs_acknowledgement?: boolean;
  /** Failed and closed by the maker. */
  acknowledged?: boolean;
}
export interface RebalanceX extends RebalanceResponse {
  refills: RefillViewX[];
  /** A35: the limits in force (the rebalancer's defaults where the file names none). */
  limits?: { max_cost_pct: number | null; max_per_tx_usd: number | null; max_per_day_usd: number | null; test_transfer_usd: number; max_wxmr_held: number | null; redeem_immediately: boolean; require_heartbeat: boolean };
  /** The routing order in force. */
  priority?: string[];
  /** What refills may pay out to: the file's addresses, or the maker's own, supplied by the daemon. Empty = nothing can be paid out. */
  allowlist?: { xmr: string[]; sol: string[]; eth: string[] };
  /** The last probe of the bridge (A36), or `null` when it was never probed. */
  bridge_probe?: BridgeProbe | null;
  /** Redemptions of wXMR left in the wallet (A37). */
  redeems?: RedeemView[];
}
/** A36: the read-only probe of the live wXMR bridge. */
export const PROBE_STATUSES = ['ok', 'info', 'warn', 'fail'] as const;
export interface BridgeProbeCheck {
  id: string;
  /** `ok`: as expected. `info`: a fact to read. `warn`: works, but differs or needs a decision. `fail`: nothing is sent through the bridge. */
  status: (typeof PROBE_STATUSES)[number];
  expected: string | null;
  found: string;
}
export interface BridgeProbe {
  /** False when any check failed. Warnings do not clear it. */
  ok: boolean;
  checked_at: number;
  wallet: string;
  program: string;
  checks: BridgeProbeCheck[];
  /** What the probe cannot tell. */
  not_checked: string[];
  /** The ids of the checks that failed. */
  failed: string[];
}
/** A37: wXMR the maker is left holding, sent to redemption as a proposal of its own. */
export const REDEEM_STATES = ['awaiting_approval', 'redeeming', 'done', 'failed', 'cancelled'] as const;
export interface RedeemView {
  id: string;
  venue: 'wxmr_bridge';
  state: (typeof REDEEM_STATES)[number];
  /** wXMR to redeem, atomic units (12 decimals). */
  wxmr: string;
  /** What the request asked for, when a cap cut it. */
  requested_wxmr: string;
  value_usd: number;
  /** The maker's own XMR address the bridge pays out to. */
  payout_address: string;
  started_at: number;
  finished_at: number | null;
  txids: string[];
  detail: string | null;
  /** XMR received, piconero, once done. */
  received: string | null;
  /** On the answers of the three routes only. */
  outcome?: 'pending' | 'carried_out' | 'refused' | 'cancelled';
}
/** The codes a refused refill, probe or redemption answers with (409). */
export const REBALANCE_REFUSALS = ['venue_unavailable', 'alert_mode', 'nothing_held', 'over_cap', 'no_price', 'probe_failed', 'not_awaiting_approval', 'dry_run', 'no_own_address'] as const;

/** A6: the owner's pause is per chain. */
export interface ChainPause {
  chain: ChainName;
  owner: boolean;
  operator: boolean;
}
export interface StatusX extends StatusResponse {
  chains: ChainConnectionX[];
  paused: StatusResponse['paused'] & { chains?: ChainPause[] };
  /** A18: offers a cap stops right now, and how many swaps were ever paused. */
  cap_reached?: { market: string; direction: string; code: CapCode; reason: string }[];
  freezes?: number;
  /** A27. */
  degraded?: { state: boolean; reasons: DegradedReason[] };
  /** A29: an unreadable market carries the reason. */
  caps: (MarketCaps & { reason?: string })[];
  fees: ChainFeeX[];
  /** A32: `last_error_code` is the SDK's code (`unavailable`, `WatcherRefused`, `WatchAckInvalid`, `WatcherMalformed`) or `key_mismatch`. */
  watcher: StatusResponse['watcher'] & { reported?: { solana: string | null; ethereum: string | null } | null; last_error_code?: string | null };
  /** A12: `registry_onion` is what the registry shows; `reachable` stays `null` (the daemon runs no Tor client). */
  tor: StatusResponse['tor'] & { registry_onion?: string | null };
}
/** A6: the daemon's own SOL price and the compute units it charges an offer update at. */
export interface CostExtras {
  sol_usd?: number | null;
  compute_units_per_update?: number;
}
export type FeesX = FeesResponse & CostExtras & { swap_cost?: SwapCost; daily_swap_lamports?: string | number; eth_runway_swaps?: number | null };
/** A17: the file's choice of sources, and what is pricing the offer right now. */
export interface OfferSourceExtras {
  source?: string;
  fallbacks?: string[];
  /** `null` = none. */
  cross_check?: string | null;
  /** The source pricing it right now: the primary, or a fallback while the primary is unavailable; `null` while there is no price. */
  priced_by?: string | null;
  /** `"asset"` when a SOL-quoted pool prices the SOL market with no USD figure. */
  price_unit?: 'usd' | 'asset';
}
/** BUG-6: why an offer has no price, as a code. Absent or `null` when it has one. */
export const PRICE_WAIT_CODES = ['averaging_window', 'stale', 'unavailable', 'below_min_liquidity', 'disagreement', 'volatility_pause', 'price_band', 'missing_price', 'other'] as const;
export type PriceWaitCode = (typeof PRICE_WAIT_CODES)[number];
export interface PriceWait {
  code: PriceWaitCode;
  /** The source tried last, for example `wxmr_pool`. */
  source: string;
  /** Plain words. */
  message: string;
  /** `averaging_window` only. */
  filled_secs?: number;
  window_secs?: number;
  /** Unix seconds when quoting is expected to start, when knowable. */
  ready_at?: number;
  /** The primary, then the fallbacks. */
  tried?: { source: string; code: string; message: string }[];
}
/** A31: the state of an offer, and why it is not published, as codes. */
export const OFFER_STATES = ['live', 'waiting', 'paused', 'no_price', 'no_capacity', 'cap_reached', 'caps_unreadable', 'fee_above_limit', 'fee_unreadable', 'off'] as const;
export type OfferState = (typeof OFFER_STATES)[number];
export const OFFER_OFF_CODES = ['switched_off', 'config', 'operator_pause', 'price_waiting', 'price_paused', 'no_price', 'no_inventory', 'no_paying_balance', 'cap_reached', 'caps_unreadable', 'fee_above_limit', 'fee_unreadable'] as const;
export type OfferOffCode = (typeof OFFER_OFF_CODES)[number];
/** A31: the cap that stops an offer, with its figures. */
export interface OfferCap {
  code: CapCode;
  max_swap: string;
  max_open: string;
  open_value: string;
  headroom: string;
  frozen: boolean;
}
export type OfferViewX = OfferView &
  OfferSourceExtras & {
    cap_reached?: CapCode | null;
    freeze_window_secs?: number;
    price_wait?: PriceWait | null;
    /** `live` = enabled (published, or what dry run would publish); `waiting` = quoting starts by itself. */
    state?: OfferState;
    /** `null` when published. */
    disabled_code?: OfferOffCode | null;
    cap?: OfferCap | null;
    /** Amendment 2: the fee limit this offer publishes, basis points; `null` = the fee could not be read. */
    max_fee_bps?: number | null;
    /** The setting behind it: `"current"` follows the fee in force; a number is the maker's own limit, never raised by the daemon. */
    max_fee_setting?: 'current' | number;
    /** The fee in force on the offer's chain; `null` = not read. */
    fee_bps?: number | null;
    /** Both figures while the fee is above the limit (`state: 'fee_above_limit'`), else `null`. */
    fee_limit?: { fee_bps: number; max_fee_bps: number } | null;
  };
/** Amendment 2: what the daemon adds to a chain's fee: when it saw the fee change and from what, and why it is unreadable. */
export type ChainFeeX = ChainFee & { seen_changed_at?: number | null; previous_fee_bps?: number | null; reason?: string };
/** Amendment 2: what a claim of one swap pays in protocol fee, from the fee it opened with. */
export interface SwapFeeView {
  payer: 'maker' | 'taker';
  amount: string;
  /** What the claimer receives. */
  claim_pays: string;
}
export type OffersX = Omit<OffersResponse, 'offers'> & CostExtras & { offers: OfferViewX[]; caps?: StatusResponse['caps']; swap_cost?: SwapCost };
export type PendingApprovalX = PendingApproval & { taker_freezes?: number; freeze_window_secs?: number };

/** A5: `PUT /api/registration/published`. */
export interface PublishedRequest {
  contacts?: { kind: number; value: string }[];
  /** A v3 onion host, or `null` to follow the Tor hostname file again. */
  onion?: string | null;
}
export interface PublishedResponse {
  tx: TxResult | null;
  registration: RegistrationResponse;
}
/**
 * A5 and A13: `GET /api/registration/links`, one entry per recorded `LinkChanged`, newest first.
 * `old` / `new` are display addresses (an Ethereum address for the Solana record, a base58 Solana
 * key for the Ethereum record, empty = no link); the raw bytes are beside them.
 */
export interface LinkEntry {
  chain: ChainName;
  old: string;
  new: string;
  old_hex?: string;
  new_hex?: string;
  effective_at: number;
  /** Replaced by a later change before it took effect. */
  superseded?: boolean;
}
export type RefillChoice = 'continue' | 'refund';

/**
 * `GET /release.json` of the bundle that serves the console (deploy/DEVIATIONS.md E11): the
 * server describing which build its files are. `release` is `null` when no record has the served
 * tree's hash.
 */
export interface ReleaseRecord {
  format: string;
  ui: { tree_hash: string; files: number; bytes: number };
  recorded: boolean;
  release: {
    version: string;
    status: 'development-snapshot' | 'release';
    commit: string;
    commit_time?: string;
    program_id: string;
    contract?: string | null;
    chain_id?: number | null;
    program_executable_hash?: string | null;
    program_hash_source?: 'docker' | 'local';
    onchain_deployed?: boolean;
  } | null;
}
/**
 * Who paused a swap, as the daemon INFERS it: the chain stores the time of a freeze, not the
 * caller. `taker_side` = the taker, its session key or the watcher it named.
 */
export type FrozenBy = 'taker_side' | 'maker' | 'maker_watcher';
/** A20: on every swap summary; `null` unless the swap was frozen. */
export interface FrozenInfo {
  t_freeze: number;
  t_ff: number;
  frozen_by: FrozenBy | null;
}
/** A21: additions on the swap detail. */
export interface FreezeExtras {
  frozen?: FrozenInfo | null;
  freeze?: { swap_ref: string; chain: ChainName; direction: 'A' | 'B'; taker: string; watcher: string | null; frozen_by: FrozenBy | null; t_freeze: number; t_ff: number; at: number } | null;
  /** The maker watcher's signed promise to follow this swap: `sig` is base64 Ed25519 by its Solana key. */
  watcher_ack?: { watcher: string; watching_until: number; sig: string; at: number } | null;
}
export type CapCode = 'SwapCapExceeded' | 'OpenCapExceeded';
/** A25: the operator's transactions of one ordinary swap, at the configured priority fee and gas cap. */
export interface SwapCost {
  solana: Record<'sol' | 'usdc_sol', Record<'sell_xmr' | 'sell_xmr_window' | 'buy_xmr', { compute_units: number; lamports: string | number }>>;
  ethereum: { sell_xmr_gas: number; buy_xmr_gas: number; freeze_gas: number; push_owed_gas: number; max_fee_gwei: number | null; sell_xmr_wei: string | null; buy_xmr_wei: string | null };
  taker_open_compute_units: { lock_or_take: number; usdc_with_approval: number };
}
/** A23: `GET /api/freezes`. */
export interface FreezesResponse {
  freezes: { ref: string; chain: ChainName; direction: 'A' | 'B'; taker: string; watcher: string | null; frozen_by: FrozenBy | null; t_freeze: number; t_ff: number; state: string }[];
  /** Direction A only, most first. */
  by_taker: { taker: string; count: number }[];
  counters: { chain: ChainName; freezes: number; refunds_after_freeze: number; backouts_after_freeze: number; claims_after_freeze: number }[];
  settings: { refuse_watchers: boolean; deny_watchers: string[]; max_taker_freezes: number | null };
}
/** A24: `GET /api/watcher`. */
export interface WatcherResponse {
  status: StatusX['watcher'];
  acks: { ref: string; chain: ChainName; watcher: string; watching_until: number; sig: string; at: number; open: boolean }[];
}
/** A24: `GET /api/caps`. */
export interface CapsResponse {
  caps: StatusResponse['caps'];
  offers: { market: string; direction: string; enabled: boolean; capacity_xmr: string; capacity_limit: string; cap_reached: CapCode | null; reason: string | null }[];
  refused_quotes: number;
}

/** A3: a refused configuration carries every issue. */
export interface ErrorExtras {
  issues?: ConfigIssue[];
  warnings?: ConfigIssue[];
}

/** Routes whose responses carry additions. */
export interface ExtendedResponses {
  status: StatusX;
  fees: FeesX;
  offers: OffersX;
  offersPreview: OffersX;
  swap: SwapDetailX;
  swaps: SwapsX;
  approvals: Omit<ApprovalsResponse, 'pending'> & { pending: PendingApprovalX[] };
  rebalance: RebalanceX;
  rebalanceRun: RefillViewX;
  rebalanceApprove: RefillViewX;
  rebalanceCancel: RefillViewX;
  rebalanceManual: RefillViewX;
  configValidate: ConfigValidation & CostExtras;
  swapApprove: SwapActionResult;
  swapReject: SwapActionResult;
  swapAbort: SwapActionResult;
  swapWithhold: SwapActionResult;
  swapRelease: SwapActionResult;
  swapPublishEvidence: SwapActionResult;
}
export type { Alert, RefillView };

/** The outcome of an answer, also for a daemon that does not send `outcome`. */
export const outcomeOf = (r: SwapActionResult): ActionOutcome => r.outcome ?? (r.ok ? 'carried_out' : 'refused');
