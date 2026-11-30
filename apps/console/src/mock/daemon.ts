/**
 * An in-memory stand-in for the maker daemon's local API (SPEC 7.8), implementing every route
 * of `@xmrswap/protocol`'s `ROUTES` and the WebSocket channels with the frozen request and
 * response shapes. It has no network code: `handle()` takes a method, a path and a body, so the
 * tests call it through a fetch shim and `server/mock-server.ts` puts it behind loopback HTTP.
 *
 * It moves no funds and holds no keys. Transaction ids it returns are synthetic.
 */
import { CHAIN_CONSTS, MARKET_CHAIN, MAX_FEE_BPS, base58Decode, feeOfClaim, toHex, type ChainName, type Market } from '@xmrswap/protocol';
import type { BridgeProbe, OfferOffCode, OfferState, PriceWait, RedeemView } from '../api/extensions.js';
import { REBALANCE_DEFAULTS, effectiveRebalance } from '../lib/rebalance.js';
import {
  ROUTES,
  WS_CHANNELS,
  type AdvanceApprovalRecord,
  type AdvanceApprovalRequest,
  type Alert,
  type ApiError,
  type ApprovalRevokeRequest,
  type ApprovalsResponse,
  type ConfigLogEntry,
  type ConfigResponse,
  type ConfigValidation,
  type DaemonMode,
  type DepositView,
  type EncKeyView,
  type FeesResponse,
  type InboxItem,
  type InventoryResponse,
  type KeysResponse,
  type OfferView,
  type OffersResponse,
  type PendingApproval,
  type RebalanceManualRequest,
  type RebalanceResponse,
  type RebalanceRunRequest,
  type RefillView,
  type RegistrationAction,
  type RegistrationResponse,
  type RegistrationTxResponse,
  type RouteName,
  type StatsResponse,
  type StatusResponse,
  type SwapAction,
  type SwapDetail,
  type SwapSummary,
  type TxResult,
  type VenueId,
  type WsChannel,
  type WsClientMessage,
  type WsPayloads,
  type WsServerMessage,
} from '@xmrswap/protocol/daemon-api';
import { VENUES, isPool } from '../lib/config/schema.js';
import { ConfigSyntaxError, diffConfig, getPath, isTable, parseToml, revisionOf, type Toml } from '../lib/config/toml.js';
import { poolState, resolveOffers, unknownKeys, validateConfig, withDefaults, type ResolvedOffer } from '../lib/config/validate.js';
import { runwayDays } from '../lib/cost.js';
import {
  ADDR,
  DEFAULT_TOML,
  REFERENCE_USD,
  fakeHex,
  fakeSol,
  seedAlerts,
  seedApprovals,
  seedDeposits,
  seedInbox,
  seedInventory,
  seedKeys,
  seedRefills,
  seedRegistration,
  seedSwaps,
  frozenSwap,
  sol,
  xmr,
} from './fixtures.js';

export const MOCK_TOKEN = 'mock-token';

export interface MockOptions {
  /** Unix seconds; defaults to the wall clock. Tests pass a controllable clock. */
  now?: () => number;
  token?: string;
  toml?: string;
  /** Start with no swaps, messages, refills or alerts (an unused daemon). */
  empty?: boolean;
  /**
   * Keys the daemon's schema defines that this console's copy of the schema does not (dotted paths).
   * The two copies drift; tests use this to stand for a daemon that is ahead of the console.
   */
  daemonKnows?: readonly string[];
  /** `GET /release.json` of the bundle that serves the console; `null` (the default) = the file is not there. */
  release?: unknown;
  /** Seed a frozen swap as well (the dev server does; tests ask for it when they need one). */
  frozen?: boolean;
  /** Whether the registry lists a blob endpoint. */
  blobEndpoint?: boolean;
  /** `true`, `false` or `null` per chain: can the program or contract still be upgraded. */
  upgradeable?: { solana: boolean | null; ethereum: boolean | null };
}
export interface MockResponse {
  status: number;
  body: unknown;
}
export interface MockRequest {
  method: string;
  /** Path with an optional query string. */
  path: string;
  body?: unknown;
  /** The `Authorization` header. */
  authorization?: string | null;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}
const fail = (status: number, code: string, detail?: string, extra: Record<string, unknown> = {}): never => {
  throw new HttpError(status, code, detail, extra);
};

/** The daemon's words for each reason an operator instruction can be refused with (its `REFUSALS`). */
export const REFUSALS: Record<string, string> = {
  'ready-already-set': 'ready is set; the swap can no longer be backed out of until the claim window closes',
  'refund-window-closed': "the refund window is over; a refund sent now could land in the taker's claim window and leak the key share",
  'abort-window-closed': 'an abort is no longer accepted in this state',
  'already-settled': 'the swap is already settled',
  'reject-not-available': 'a pending take cannot be rejected on Solana outside window mode; it can only be left to lapse',
  'hold-ended': 'the 30-minute hold has ended; a deposit can no longer be withheld',
  'no-deposit-held': 'no deposit is held or withheld on this swap',
  'not-available-in-state': 'the swap is not in a state that accepts it',
  'dry-run': 'the daemon is in dry run and sends no transaction',
  'freeze-not-available': 'this swap names no watcher, or its offer has no freeze window',
  'freeze-window-closed': 'the time in which this swap could be paused is over',
  'already-frozen': 'the swap is already paused; it can be paused once',
};
/** The operator's transactions of one ordinary swap (the daemon's A25), at the base fee and a 40 gwei cap. */
export const SWAP_COST = {
  solana: {
    sol: { sell_xmr: { compute_units: 62_000, lamports: '10000' }, sell_xmr_window: { compute_units: 90_000, lamports: '15000' }, buy_xmr: { compute_units: 70_000, lamports: '15000' } },
    usdc_sol: { sell_xmr: { compute_units: 78_000, lamports: '10000' }, sell_xmr_window: { compute_units: 106_000, lamports: '15000' }, buy_xmr: { compute_units: 84_000, lamports: '15000' } },
  },
  ethereum: { sell_xmr_gas: 310_000, buy_xmr_gas: 290_000, freeze_gas: 60_000, push_owed_gas: 55_000, max_fee_gwei: 40, sell_xmr_wei: '12400000000000000', buy_xmr_wei: '11600000000000000' },
  taker_open_compute_units: { lock_or_take: 80_000, usdc_with_approval: 100_000 },
};
/** Compute units the daemon charges one offer update at (20,100 measured × 1.2). */
export const REFRESH_CU = 24_120;

type Params = Record<string, string>;
type Handler = (ctx: { params: Params; query: URLSearchParams; body: unknown }) => unknown;

const OPEN_STATES = new Set(['PENDING', 'ACTIVE', 'NOTICED', 'READY', 'FROZEN', 'ABORTED_FREE', 'ABORTED_HOLD', 'HOLD', 'WITHHELD']);

/**
 * The daemon's own words for why an offer is not published (`packages/daemon/src/offers`,
 * `config/load.ts`, `pricing/sources.ts`). A test reads the daemon's sources and fails when one of
 * these no longer appears there, so the mock cannot say something the daemon does not.
 */
export const DAEMON_TEXT = {
  switchedOff: 'switched off',
  paused: 'paused',
  noReference: 'no reference price',
  guardrail: 'guardrail: ',
  capsUnreadable: 'the on-chain caps could not be read',
  capsUnreadableEnd: ': nothing is published until they can',
  placeholderSources: 'none of its price sources can be read yet (placeholder addresses)',
  noBlobEndpoint: 'no blob endpoint is listed (an onion address or a contact of kind 5); Ethereum swaps need one for DLEQ proofs',
  windowFilling: 'the averaging window is not filled yet (',
  feeAbove: 'fee above your limit: the protocol fee is now ',
  feeUnreadable: 'the protocol fee could not be read',
  feeUnreadableEnd: ': nothing is published until it can',
} as const;
/** The price codes that are guardrails (the daemon's `GUARDRAIL_WAITS`). */
const GUARDRAIL_WAITS: readonly string[] = ['stale', 'disagreement', 'volatility_pause', 'price_band'];
/** The daemon's `offerState` (`offers/engine.ts`). */
export function offerState(code: OfferOffCode | null): OfferState {
  switch (code) {
    case null:
      return 'live';
    case 'price_waiting':
      return 'waiting';
    case 'price_paused':
    case 'operator_pause':
      return 'paused';
    case 'no_price':
      return 'no_price';
    case 'no_inventory':
    case 'no_paying_balance':
      return 'no_capacity';
    case 'cap_reached':
      return 'cap_reached';
    case 'caps_unreadable':
      return 'caps_unreadable';
    case 'fee_above_limit':
      return 'fee_above_limit';
    case 'fee_unreadable':
      return 'fee_unreadable';
    default:
      return 'off';
  }
}
/** One source's reason for giving no price, as the daemon codes it. */
export type SourceWait = Pick<PriceWait, 'code' | 'message' | 'filled_secs' | 'window_secs' | 'ready_at'>;

export class MockDaemon {
  readonly token: string;
  readonly startedAt: number;
  private readonly clock: () => number;
  private toml: string;
  private parsed: Toml;
  private readonly log: ConfigLogEntry[] = [];
  private registration: RegistrationResponse;
  private swaps: SwapDetail[];
  private pending: PendingApproval[];
  private advance: AdvanceApprovalRecord[];
  private deposits: DepositView[];
  private inbox: InboxItem[];
  private refills: RefillView[];
  private keys: EncKeyView[];
  private alerts: Alert[];
  private inventory: InventoryResponse;
  private paused = { owner: false, operator: false };
  private ownerPaused: Record<ChainName, boolean> = { solana: false, ethereum: false };
  private epochs: Record<ChainName, { approval_epoch: number; quote_epoch: number }> = {
    solana: { approval_epoch: 2, quote_epoch: 5 },
    ethereum: { approval_epoch: 2, quote_epoch: 3 },
  };
  private upgradeable: { solana: boolean | null; ethereum: boolean | null };
  private lastRotationAt: number;
  private seq = 100;
  private readonly registrationRequests = new Map<string, RegistrationAction>();
  private readonly sockets = new Set<{ channels: Set<WsChannel>; send: (m: WsServerMessage) => void }>();
  private readonly routes: { name: RouteName; method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];
  /** Tests set this to make the next request fail with a 500, to exercise error states. */
  failNext: string | null = null;

  constructor(opts: MockOptions = {}) {
    this.clock = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.token = opts.token ?? MOCK_TOKEN;
    this.release = opts.release ?? null;
    this.daemonKnows = opts.daemonKnows ?? [];
    const now = this.now();
    this.startedAt = now - 6 * 86_400 - 4_000;
    this.toml = opts.toml ?? DEFAULT_TOML;
    this.parsed = parseToml(this.toml);
    this.registration = seedRegistration();
    if (opts.blobEndpoint === false) {
      this.registration.blob_endpoint = false;
      this.registration.solana.contacts = this.registration.solana.contacts.filter((c) => c.kind !== 5);
    }
    this.upgradeable = opts.upgradeable ?? { solana: true, ethereum: true };
    const empty = opts.empty === true;
    this.swaps = empty ? [] : seedSwaps(now);
    if (opts.frozen) this.swaps.unshift(frozenSwap(now));
    const approvals = seedApprovals(now);
    this.pending = empty ? [] : approvals.pending;
    this.advance = empty ? [] : approvals.advance;
    this.deposits = empty ? [] : seedDeposits(now);
    this.inbox = empty ? [] : seedInbox(now);
    this.refills = empty ? [] : seedRefills(now);
    this.keys = empty ? [seedKeys(now)[0] as EncKeyView] : seedKeys(now);
    this.alerts = empty ? [] : seedAlerts(now);
    this.inventory = seedInventory();
    this.lastRotationAt = now - 30 * 3_600;
    this.log.push({
      at: this.startedAt,
      revision: revisionOf(this.toml),
      changes: [{ path: '(file)', old: null, new: 'loaded at start' }],
      source: 'file',
    });
    if (this.registration.solana.link.current) this.linkLog.push(linkEntry('solana', null, this.registration.solana.link.current, now - 200 * 86_400));
    if (this.registration.ethereum.link.current) this.linkLog.push(linkEntry('ethereum', null, this.registration.ethereum.link.current, now - 200 * 86_400 + 600));
    this.defineRoutes();
  }

  now(): number {
    return this.clock();
  }

  // ---------------------------------------------------------------- transport

  handle(req: MockRequest): MockResponse {
    const [rawPath = '', rawQuery = ''] = req.path.split('?');
    // The serving bundle's own record of what it is (deploy E11); not part of the daemon API and needs no token.
    if (rawPath === '/release.json' && req.method.toUpperCase() === 'GET') return this.release === null || this.release === undefined ? { status: 404, body: { error: 'not_found' } } : { status: 200, body: this.release };
    if (!rawPath.startsWith('/api/')) return { status: 404, body: { error: 'not_found' } satisfies ApiError };
    if (req.authorization !== `Bearer ${this.token}`) {
      return { status: 401, body: { error: 'unauthorized', detail: 'Missing or wrong bearer token.' } satisfies ApiError };
    }
    if (this.failNext !== null) {
      const detail = this.failNext;
      this.failNext = null;
      return { status: 500, body: { error: 'internal', detail } satisfies ApiError };
    }
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.pattern.exec(rawPath);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== req.method.toUpperCase()) continue;
      const params: Params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1] ?? '')));
      try {
        return { status: 200, body: r.handler({ params, query: new URLSearchParams(rawQuery), body: req.body }) };
      } catch (e) {
        if (e instanceof HttpError) {
          const body: ApiError = e.detail === undefined ? { error: e.code } : { error: e.code, detail: e.detail };
          return { status: e.status, body: { ...body, ...e.extra } };
        }
        return { status: 500, body: { error: 'internal', detail: e instanceof Error ? e.message : String(e) } satisfies ApiError };
      }
    }
    return pathMatched ? { status: 405, body: { error: 'method_not_allowed' } satisfies ApiError } : { status: 404, body: { error: 'not_found' } satisfies ApiError };
  }

  /** One WebSocket connection: returns what the transport calls with each client message, and a close function. */
  connect(send: (m: WsServerMessage) => void): { receive: (m: WsClientMessage) => void; close: () => void } {
    const socket = { channels: new Set<WsChannel>(), send };
    this.sockets.add(socket);
    return {
      receive: (m) => {
        if (m.op === 'subscribe') {
          for (const c of m.channels) {
            if (!(WS_CHANNELS as readonly string[]).includes(c)) {
              send({ op: 'error', error: `unknown channel ${String(c)}` });
              continue;
            }
            socket.channels.add(c);
            send(this.message('snapshot', c));
          }
        } else if (m.op === 'unsubscribe') for (const c of m.channels) socket.channels.delete(c);
      },
      close: () => void this.sockets.delete(socket),
    };
  }
  /** Sends the 30-second ping to every connection (the transport owns the timer). */
  ping(): void {
    for (const s of this.sockets) s.send({ op: 'ping' });
  }
  get connections(): number {
    return this.sockets.size;
  }

  private snapshot<C extends WsChannel>(channel: C): WsPayloads[C] {
    const data: WsPayloads = {
      status: this.status(),
      swaps: this.swaps.map((x) => summary(this.view(x))),
      offers: this.offers().offers,
      inbox: this.inbox,
      rebalance: this.refills.map((r) => this.refillView(r)),
      alerts: this.alerts,
    };
    return data[channel];
  }
  private message(op: 'snapshot' | 'update', channel: WsChannel): WsServerMessage {
    return { op, channel, data: this.snapshot(channel) } as WsServerMessage;
  }
  private push(...channels: WsChannel[]): void {
    for (const s of this.sockets) for (const c of channels) if (s.channels.has(c)) s.send(this.message('update', c));
  }

  private route(name: RouteName, handler: Handler): void {
    const { method, path } = ROUTES[name];
    this.routeAt(name, method, path, handler);
  }
  /** A route the daemon adds to the frozen API. */
  private routeAt(name: string, method: string, path: string, handler: Handler): void {
    const keys: string[] = [];
    const pattern = new RegExp(`^${path.replace(/:([a-z_]+)/g, (_, k: string) => (keys.push(k), '([^/]+)'))}$`);
    this.routes.push({ name: name as RouteName, method, pattern, keys, handler });
  }

  // ---------------------------------------------------------------- derived state

  /** Test seam: a two-step transfer of the Ethereum proxy's ownership is waiting. */
  pendingUpgradeAuthority: string | null = null;
  /** Test seam: why a chain's upgrade status could not be read. */
  upgradeReason = 'the RPC endpoint did not answer the upgrade-authority read';
  private upgradeExtras(chain: ChainName, now: number): object {
    const u = this.upgradeable[chain];
    return {
      upgrade_status: u === true ? 'upgradable' : u === false ? 'immutable' : 'unknown',
      upgrade_reason: u === null ? this.upgradeReason : null,
      upgrade_pending_authority: chain === 'ethereum' && u === true ? this.pendingUpgradeAuthority : null,
      upgrade_implementation: u === null ? null : chain === 'solana' ? fakeSol('program-data') : `0x${fakeHex('implementation', 20)}`,
      upgrade_checked_at: now - 20,
    };
  }
  private get mode(): DaemonMode {
    return getPath(this.parsed, 'daemon.mode') === 'live' ? 'live' : 'dry_run';
  }
  private get dryRun(): boolean {
    return this.mode === 'dry_run' || getPath(this.parsed, 'guardrails.dry_run') === true;
  }
  private requireLive(what: string): void {
    if (this.dryRun) fail(409, 'dry_run', `Dry run: ${what} was not sent. Switch the daemon to live mode to send transactions.`);
  }
  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }
  private tx(chain: ChainName, label: string): TxResult {
    const id = chain === 'solana' ? fakeSol(`sig:${label}:${this.seq++}`) + fakeSol(`sig2:${label}:${this.seq}`) : `0x${fakeHex(`tx:${label}:${this.seq++}`, 32)}`;
    return { chain, id, status: 'confirmed' };
  }

  private readonly daemonKnows: readonly string[];
  /**
   * The daemon's verdict. Its schema is strict: a key it does not define is an error, reported
   * as zod does, on the parent table ("Unrecognized key"). The daemon, not the console, knows
   * which keys those are.
   */
  private validation(toml: Toml = this.parsed): ConfigValidation {
    // The mock is the judge here: what the daemon refuses about price sources is an error (the console's own run of the same checks only warns).
    const v = validateConfig(toml, { blobEndpoint: this.registration.blob_endpoint, solUsd: this.solUsd, expectedTriggeredPerDay: 310, judge: true, feeBps: this.protocolFee });
    const strange = unknownKeys(toml).filter((k) => !this.daemonKnows.some((p) => k === p || k.startsWith(`${p}.`)));
    if (strange.length === 0) return v;
    const errors = strange.map((k) => {
      const dot = k.lastIndexOf('.');
      return { path: dot < 0 ? '' : k.slice(0, dot), message: `Unrecognized key: "${k.slice(dot + 1)}"` };
    });
    return { ...v, ok: false, errors: [...errors, ...v.errors], effective: [], update_cost: null };
  }
  private configResponse(): ConfigResponse {
    return { toml: this.toml, parsed: withDefaults(this.parsed), validation: this.validation(), revision: revisionOf(this.toml) };
  }
  private parseOr400(toml: unknown): Toml {
    if (typeof toml !== 'string') fail(400, 'bad_request', 'The body needs a "toml" string.');
    try {
      return parseToml(toml as string);
    } catch (e) {
      const where = e instanceof ConfigSyntaxError && e.line !== null ? ` (line ${e.line})` : '';
      return fail(400, 'invalid_toml', `${e instanceof Error ? e.message : 'invalid TOML'}${where}`, { issues: [], warnings: [] });
    }
  }
  private applyConfig(toml: string, source: ConfigLogEntry['source']): ConfigResponse {
    const next = this.parseOr400(toml);
    const v = this.validation(next);
    if (!v.ok) {
      const first = v.errors[0];
      fail(422, 'invalid_config', first ? `${first.path}: ${first.message}` : 'The configuration has errors.', { issues: v.errors, warnings: v.warnings });
    }
    const changes = diffConfig(this.parsed, next);
    this.toml = toml;
    this.parsed = next;
    // Applied in place: nothing restarts, `started_at` is unchanged.
    if (changes.length > 0) this.log.push({ at: this.now(), revision: revisionOf(toml), changes, source });
    this.push('status', 'offers');
    return this.configResponse();
  }

  private status(): StatusResponse {
    const now = this.now();
    const guardrails: string[] = this.guardrailStop ? [this.guardrailStop.code] : [];
    return {
      version: '0.1.0-mock',
      core_version: '0.1.0',
      mode: this.mode,
      started_at: this.startedAt,
      uptime_secs: now - this.startedAt,
      maker: { solana: this.registration.solana.maker, ethereum: this.registration.ethereum.maker },
      chains: [
        {
          chain: 'solana',
          connected: this.disconnected.solana === undefined,
          ...(this.disconnected.solana !== undefined ? { last_error: this.disconnected.solana } : {}),
          endpoint: 'primary (SOLANA_RPC_URL)',
          network: fakeSol('genesis'),
          network_ok: true,
          chain_time: now - 1,
          clock_skew_secs: 1,
          contract: ADDR.program,
          upgradeable: this.upgradeable.solana,
          upgrade_authority: this.upgradeable.solana ? ADDR.upgradeAuthoritySol : null,
          ...this.upgradeExtras('solana', now),
        },
        {
          chain: 'ethereum',
          connected: this.disconnected.ethereum === undefined,
          ...(this.disconnected.ethereum !== undefined ? { last_error: this.disconnected.ethereum } : {}),
          endpoint: 'primary (ETH_RPC_URL)',
          network: '1',
          network_ok: true,
          chain_time: now - 7,
          clock_skew_secs: 7,
          finality: getPath(this.parsed, 'ethereum.finality') === 'safe' ? 'safe' : 'finalized',
          contract: ADDR.contract,
          upgradeable: this.upgradeable.ethereum,
          upgrade_authority: this.upgradeable.ethereum ? ADDR.upgradeAuthorityEth : null,
          ...this.upgradeExtras('ethereum', now),
        },
      ],
      monero: {
        nodes: [
          { label: 'node A (own)', ok: true, height: 3_412_882, top_hash: fakeHex('top', 32) },
          { label: 'node B', ok: true, height: 3_412_882, top_hash: fakeHex('top', 32) },
        ],
        agree: true,
        wallet_rpc_ok: true,
        reorg_guard_active: false,
      },
      tor: {
        enabled: getPath(this.parsed, 'tor.enabled') === true,
        // What the daemon wants listed, against what the registry shows (A12). It runs no Tor client, so `reachable` is never known.
        onion: this.desired.onion !== undefined ? this.desired.onion : this.registration.solana.onion,
        published: (this.desired.onion !== undefined ? this.desired.onion : this.registration.solana.onion) !== null && (this.desired.onion === undefined || this.desired.onion === this.registration.solana.onion),
        reachable: null,
        ...({ registry_onion: this.registration.solana.onion } as object),
      },
      // `chains` is the daemon's addition: the owner's pause is per chain, and on Ethereum the operator cannot pause.
      paused: {
        ...this.paused,
        guardrails,
        ...({ chains: (['solana', 'ethereum'] as const).map((chain) => ({ chain, owner: this.ownerPaused[chain], operator: chain === 'solana' && this.paused.operator })) } as object),
      },
      needs_review: this.swaps.filter((s) => s.needs_review).length,
      alerts: this.alerts,
      caps: this.capsList(),
      fees: this.chainFees(),
      // Untyped additions (A18): the offers a cap stops right now, and how many swaps were ever paused.
      ...({
        cap_reached: this.offers().offers.filter((o) => (o as { cap_reached?: string | null }).cap_reached).map((o) => ({ market: o.market, direction: o.direction, code: (o as { cap_reached?: string }).cap_reached, reason: o.disabled_reason })),
        freezes: this.swaps.filter((x) => x.deadlines.t_freeze !== null).length,
        degraded: this.degraded(),
      } as object),
      program_build: {
        program_id: ADDR.program,
        ...this.programBuild,
        matches: this.programBuild.expected_hash === null || this.programBuild.on_chain_hash === null ? null : this.programBuild.expected_hash === this.programBuild.on_chain_hash,
      },
      watcher: this.watcherStatus(),
    };
  }

  private offerView(o: ResolvedOffer): OfferView {
    const now = this.now();
    const decimals = { sol: 9, usdc_sol: 6, eth: 18, usdc_eth: 6 }[o.market];
    const assetUsd = o.market === 'sol' ? REFERENCE_USD.sol : o.market === 'eth' ? REFERENCE_USD.eth : 1;
    const toBase = (usdPerXmr: number): string => (BigInt(Math.round((usdPerXmr / assetUsd) * 1e6)) * 10n ** BigInt(decimals - 6)).toString();
    const sign = o.direction === 'sell_xmr' ? 1 : -1;
    const dev = typeof o.values.deviation_pct === 'number' ? o.values.deviation_pct : 2;
    const feeForPrice = o.direction === 'sell_xmr' ? (this.protocolFee[o.chain] ?? 0) : 0;
    const gross = (units: string): string => (feeForPrice <= 0 ? units : ((BigInt(units) * 10_000n + (10_000n - BigInt(feeForPrice)) - 1n) / (10_000n - BigInt(feeForPrice))).toString());
    const tiers = [{ above_xmr: '0', price: gross(toBase(REFERENCE_USD.xmr * (1 + (sign * dev) / 100))) }];
    for (const t of Array.isArray(o.values.size_tiers) ? o.values.size_tiers : []) {
      if (isTable(t) && typeof t.above_xmr === 'number' && typeof t.extra_pct === 'number')
        tiers.push({ above_xmr: xmr(t.above_xmr), price: gross(toBase(REFERENCE_USD.xmr * (1 + (sign * (dev + t.extra_pct)) / 100))) });
    }
    // Which source prices it right now: the first of the offer's sources that can be read and has a price.
    const chainOfSources = [o.source, ...o.fallbacks];
    const waitOf = (src: string): SourceWait | null => {
      const f = this.windowFilling.get(src);
      if (f) return { code: 'averaging_window', message: `${DAEMON_TEXT.windowFilling}${f.have} of ${f.of} s)`, filled_secs: f.have, window_secs: f.of, ready_at: now + (f.of - f.have) };
      const fault = this.sourceFaults.get(src);
      if (fault) return fault;
      if (isPool(src) && poolState(this.parsed, src) !== 'ready') return { code: 'missing_price', message: `[pricing.sources.${src}] has placeholder addresses` };
      return null;
    };
    const pricedBy = chainOfSources.find((src) => waitOf(src) === null) ?? null;
    // BUG-6: why there is no price, as a code; `null` when there is one (or the offer is not wanted).
    const priceWait = ((): PriceWait | null => {
      if (!o.terms.enabled) return null;
      if (pricedBy === null) {
        const tried = chainOfSources.map((src) => ({ source: src, ...(waitOf(src) as SourceWait) }));
        // The source still filling its window if there is one, else the one tried last (A30).
        const last = tried.find((t) => t.code === 'averaging_window') ?? (tried[tried.length - 1] as (typeof tried)[number]);
        return { ...last, tried: tried.map((t) => ({ source: t.source, code: t.code, message: t.message })) };
      }
      return this.guardrailStop ? { code: this.guardrailStop.code, source: pricedBy, message: this.guardrailStop.message } : null;
    })();
    const paused = this.paused.operator || this.paused.owner;
    const feeStops = this.protocolFee[o.chain] === null || (o.direction === 'sell_xmr' && (this.protocolFee[o.chain] as number) > this.publishedLimit(o, this.protocolFee[o.chain] as number));
    const on = o.terms.enabled && priceWait === null && !paused && !feeStops;
    const live = on && !this.dryRun;
    const eth = o.chain === 'ethereum';
    // The daemon's own words and order (`offers/engine.ts`, `config/load.ts`): the file, the pause, the price.
    const reason = !o.wanted
      ? DAEMON_TEXT.switchedOff
      : o.keptOffCodes.length > 0
        ? o.keptOffCodes[0] === 'no_blob_endpoint'
          ? DAEMON_TEXT.noBlobEndpoint
          : DAEMON_TEXT.placeholderSources
        : paused
          ? DAEMON_TEXT.paused
          : priceWait !== null
            ? pricedBy === null
              ? `${DAEMON_TEXT.noReference}: ${priceWait.source}: ${priceWait.message}`
              : `${DAEMON_TEXT.guardrail}${priceWait.code}`
            : this.protocolFee[o.chain] === null
              ? `${DAEMON_TEXT.feeUnreadable}${DAEMON_TEXT.feeUnreadableEnd}`
              : o.direction === 'sell_xmr' && (this.protocolFee[o.chain] as number) > this.publishedLimit(o, this.protocolFee[o.chain] as number)
                ? `${DAEMON_TEXT.feeAbove}${this.protocolFee[o.chain]} bps, this offer accepts up to ${this.publishedLimit(o, this.protocolFee[o.chain] as number)} bps`
                : undefined;
    // A31: the same as a code, decided where the reason is.
    const priceCode: OfferOffCode | null = priceWait === null ? null : priceWait.code === 'averaging_window' ? 'price_waiting' : GUARDRAIL_WAITS.includes(priceWait.code) ? 'price_paused' : 'no_price';
    // Amendment 2: the fee in force bounds the limit the offer publishes; the maker's own numeric limit is never raised.
    const feeNow = this.protocolFee[o.chain];
    const published = feeNow === null ? null : this.publishedLimit(o, feeNow);
    const feeCode: OfferOffCode | null = feeNow === null ? 'fee_unreadable' : o.direction === 'sell_xmr' && published !== null && feeNow > published ? 'fee_above_limit' : null;
    const fileCode: OfferOffCode | null = !o.wanted ? 'switched_off' : o.keptOffCodes.length > 0 ? 'config' : paused ? 'operator_pause' : (priceCode ?? feeCode);
    // Capacity: the inventory, then the maker's own daily cap, then the protocol's caps at the current price (SPEC 11.1).
    const capacity = ((): { xmr: string; limit: OfferView['capacity_limit']; stop: { code: string; reason: string } | null } => {
      let best = BigInt(o.direction === 'sell_xmr' ? this.inventory.capacity_xmr : xmr(Math.min(o.maxXmr ?? 0, 120)));
      let limit: OfferView['capacity_limit'] = 'inventory';
      if (typeof o.values.daily_cap_xmr === 'number' && BigInt(xmr(o.values.daily_cap_xmr)) < best) {
        best = BigInt(xmr(o.values.daily_cap_xmr));
        limit = 'config';
      }
      const c = this.capsOf(o.market);
      if (c && c.on) {
        const price = BigInt(tiers[0]?.price ?? '0');
        const inXmr = (base: string): bigint => (price === 0n ? 0n : (BigInt(base) * 1_000_000_000_000n) / price);
        // Whichever of the two caps binds; with both equal (a protocol that is not open yet) it is the open-value cap.
        const one = inXmr(c.max_swap);
        const head = inXmr(c.headroom);
        if (head <= one && head < best) {
          best = head;
          limit = 'max_open';
        } else if (one < best) {
          best = one;
          limit = 'max_swap';
        }
        // Below the offer's smallest swap nothing can open: the cap stops the offer.
        const smallest = BigInt(xmr(typeof o.values.min_xmr === 'number' ? o.values.min_xmr : 0.1));
        if (best < smallest && limit !== 'inventory' && limit !== 'config') {
          const code = limit === 'max_open' ? 'OpenCapExceeded' : 'SwapCapExceeded';
          const unit = o.market === 'sol' ? 'SOL' : o.market === 'eth' ? 'ETH' : 'USDC';
          const show = (v: string): string => (Number(BigInt(v) / 10n ** BigInt(decimals - 6)) / 1e6).toLocaleString('en-US');
          const reason = limit === 'max_open' ? `cap reached: ${show(c.open_value)} of ${show(c.max_open)} ${unit} is open, and the smallest swap of this offer does not fit in what is left` : `cap reached: the largest swap the protocol allows (${show(c.max_swap)} ${unit}) is below this offer's smallest swap`;
          return { xmr: '0', limit, stop: { code, reason } };
        }
      }
      return { xmr: best.toString(), limit, stop: null };
    })();
    const unreadable = this.disconnected[o.chain] !== undefined || this.caps[o.market] === null;
    const stopped = on && (capacity.stop !== null || unreadable);
    const offCode: OfferOffCode | null = fileCode ?? (on && unreadable ? 'caps_unreadable' : stopped ? 'cap_reached' : null);
    const capsNow = this.capsOf(o.market);
    const view: OfferView = {
      market: o.market,
      direction: o.direction,
      live: live && !stopped,
      enabled: on && !stopped,
      reference_price: on ? toBase(REFERENCE_USD.xmr) : null,
      price_tiers: on ? tiers : [],
      deviation_pct: dev,
      min_xmr: xmr(typeof o.values.min_xmr === 'number' ? o.values.min_xmr : 0.1),
      max_xmr: xmr(o.maxXmr ?? 0),
      capacity_xmr: on && !stopped ? capacity.xmr : '0',
      capacity_limit: capacity.limit,
      terms: o.terms,
      key_pool: !on || o.direction === 'buy_xmr' ? null : eth ? { size: 64, available: 57 } : { size: 16, available: o.market === 'sol' ? 3 : 11 },
      seq_or_quote_id: live ? (eth ? '8841' : '120394') : null,
      updated_at: live ? now - 6 : null,
      valid_until: live ? now - 6 + (typeof o.values.offer_valid_seconds === 'number' ? o.values.offer_valid_seconds : 60) : null,
    };
    if (on && unreadable) view.disabled_reason = `${DAEMON_TEXT.capsUnreadable}${DAEMON_TEXT.capsUnreadableEnd}`;
    else if (stopped && capacity.stop) view.disabled_reason = capacity.stop.reason;
    else if (reason !== undefined) view.disabled_reason = reason;
    // The daemon's additions (A17, A19): the file's choice, and what is pricing the offer right now.
    const solOnly = o.market === 'sol' && pricedBy !== null && isPool(pricedBy) && !chainOfSources.some((src) => !isPool(src));
    return { ...view, ...({ source: o.source, fallbacks: o.fallbacks, cross_check: o.crossCheck, priced_by: pricedBy, max_fee_bps: published, max_fee_setting: this.feeLimit(o) ?? 'current', fee_bps: feeNow, fee_limit: offCode === 'fee_above_limit' && feeNow !== null && published !== null ? { fee_bps: feeNow, max_fee_bps: published } : null, price_wait: offCode !== null && offCode === priceCode ? priceWait : null, state: offerState(offCode), disabled_code: offCode, cap: offCode === 'cap_reached' && capacity.stop && capsNow ? { code: capacity.stop.code, max_swap: capsNow.max_swap, max_open: capsNow.max_open, open_value: capsNow.open_value, headroom: capsNow.headroom, frozen: capsNow.frozen } : null, price_unit: solOnly ? 'asset' : 'usd', cap_reached: stopped && capacity.stop ? capacity.stop.code : null, freeze_window_secs: o.terms.freeze_window_secs } as object) };
  }

  /** Amendment 2: the protocol fee in force per chain, basis points (`null` = the chain could not be read). Zero on a fresh deployment. */
  private readonly protocolFee: Record<ChainName, number | null> = { solana: 0, ethereum: 0 };
  private readonly feeChange: Partial<Record<ChainName, { at: number; from: number }>> = {};
  /** Test seam: the admin sets the fee on one chain (never above the ceiling), or the chain cannot be read (`null`). */
  setProtocolFee(chain: ChainName, bps: number | null): void {
    if (bps !== null && (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS)) throw new Error('FeeTooHigh');
    const before = this.protocolFee[chain];
    if (bps !== null && before !== null && bps !== before) this.feeChange[chain] = { at: this.now(), from: before };
    this.protocolFee[chain] = bps;
    this.push('status');
    this.push('offers');
  }
  /** The maker's own limit for an offer, or `null` when it follows the fee in force (`"current"`, the default). */
  private feeLimit(o: ResolvedOffer): number | null {
    return typeof o.values.max_fee_bps === 'number' ? o.values.max_fee_bps : null;
  }
  /** The daemon's `Fees.limit`: what the offer publishes at this fee. */
  private publishedLimit(o: ResolvedOffer, fee: number): number {
    return Math.min(this.feeLimit(o) ?? fee, MAX_FEE_BPS);
  }
  private chainFees(): StatusResponse['fees'] {
    const offers = resolveOffers(this.parsed, { blobEndpoint: this.registration.blob_endpoint }).filter((o) => o.direction === 'sell_xmr' && o.wanted);
    // Connected chains only, as the daemon lists them.
    return (['solana', 'ethereum'] as const)
      .filter((chain) => this.disconnected[chain] === undefined)
      .map((chain) => {
        const now = this.protocolFee[chain];
        // What the daemon's own offers accept: the highest of their limits; one that follows accepts the fee in force.
        const limits = offers.filter((o) => o.chain === chain).map((o) => (now === null ? (this.feeLimit(o) ?? 0) : this.publishedLimit(o, now)));
        const change = this.feeChange[chain];
        return {
          chain,
          fee_bps: now,
          max_fee_bps: MAX_FEE_BPS,
          accepted_max_fee_bps: limits.length > 0 ? Math.max(...limits) : (now ?? 0),
          ...({ seen_changed_at: change?.at ?? null, previous_fee_bps: change?.from ?? null, ...(now === null ? { reason: 'the read failed: account not found' } : {}) } as object),
        };
      });
  }
  private readonly windowFilling = new Map<string, { have: number; of: number }>();
  private readonly sourceFaults = new Map<string, SourceWait>();
  private guardrailStop: { code: 'disagreement' | 'volatility_pause' | 'price_band'; message: string } | null = null;
  /** Test seam: a price source gives no price, for the coded reason, or does again (`null`). */
  sourceFault(source: string, fault: SourceWait | null): void {
    if (fault) this.sourceFaults.set(source, fault);
    else this.sourceFaults.delete(source);
    this.push('offers');
  }
  /** Test seam: a guardrail stops quoting on every offer, or lets go (`null`). */
  guardrail(stop: { code: 'disagreement' | 'volatility_pause' | 'price_band'; message: string } | null): void {
    this.guardrailStop = stop;
    this.push('offers');
    this.push('status');
  }
  /** Test seam: a pool's time-weighted price is not available yet (its averaging window is still filling), or is again (`null`). */
  poolWindow(source: string, filling: { have: number; of: number } | null): void {
    if (filling) this.windowFilling.set(source, filling);
    else this.windowFilling.delete(source);
    this.push('offers');
  }
  private operatorLamports = BigInt(sol(2.4));
  /** The daemon's SOL price; `null` when no source has answered. Tests may change it. */
  solUsd: number | null = REFERENCE_USD.sol;
  private offers(cfg: Toml = this.parsed): OffersResponse & { sol_usd: number | null; compute_units_per_update: number } {
    const v = this.validation(cfg);
    const offers = resolveOffers(cfg, { blobEndpoint: this.registration.blob_endpoint }).map((o) => this.offerView(o));
    const daily = v.update_cost ? BigInt(v.update_cost.daily_lamports) : 0n;
    return {
      offers,
      update_cost: v.update_cost,
      spent_24h_lamports: this.dryRun ? '0' : ((daily * 97n) / 100n).toString(),
      runway_days: runwayDays(this.operatorLamports, daily),
      occasional: [
        { kind: 'key_refill', count_24h: 3, cost: '15000', asset: 'sol' },
        { kind: 'key_rotation', count_24h: 1, cost: '5000', asset: 'sol' },
        { kind: 'quote_on_request', count_24h: 2, cost: '3200000', asset: 'sol' },
        { kind: 'eth_registry', count_24h: 1, cost: '412000000000000', asset: 'eth' },
      ],
      sol_usd: this.solUsd,
      compute_units_per_update: REFRESH_CU,
      ...({ caps: this.capsList(), swap_cost: SWAP_COST } as object),
    };
  }

  private findSwap(ref: string): SwapDetail {
    const s = this.swaps.find((x) => x.ref === ref);
    return s ?? fail(404, 'unknown_swap', `No swap ${ref}.`);
  }
  /** Manual actions the stored state allows right now (the daemon's `actionsFor`); the chain has the last word. */
  private actionsOf(s: SwapDetail): SwapAction[] {
    const now = this.now();
    const out: SwapAction[] = [];
    if (s.state === 'DONE' || s.state === 'NONE') return out;
    if (s.state === 'PENDING' && (s.deadlines.t_pending_deadline === null || now < s.deadlines.t_pending_deadline)) out.push('approve', 'reject');
    if (s.state === 'ACTIVE' || s.state === 'NOTICED' || s.state === 'FROZEN') out.push('abort');
    if (s.state === 'HOLD' && s.deadlines.t_hold !== null && now < s.deadlines.t_hold) out.push('withhold');
    if (s.state === 'HOLD' || s.state === 'WITHHELD') out.push('release');
    if (s.deadlines.t_notice !== null && !s.evidence_published && s.direction === 'A' && s.state !== 'NOTICED' && s.state !== 'READY' && s.state !== 'FROZEN') out.push('publish-evidence');
    return out;
  }
  private instructionOf(ref: string): object | null {
    const i = this.instructions.get(ref);
    return i ? { action: i.action, at: i.at, status: i.status, reason: i.reason, tx: i.tx } : null;
  }
  /** The swap as the API shows it: actions computed now, and the operator's latest instruction. */
  private view(s: SwapDetail): SwapDetail {
    const frozen = this.frozenOf(s);
    const ack = s.extras.watching_until !== null && s.extras.watcher !== null ? { watcher: s.extras.watcher, watching_until: s.extras.watching_until, sig: toBase64(new Uint8Array(64).map((_, i) => (i * 13 + s.ref.length) & 0xff)), at: s.opened_at + 30 } : null;
    return {
      ...s,
      actions: this.actionsOf(s),
      ...({
        instruction: this.instructionOf(s.ref),
        parked: this.parkedOf(s),
        // Amendment 2: what a claim of this swap pays, from the fee it opened with.
        fee: { payer: s.direction === 'A' ? 'maker' : 'taker', amount: feeOfClaim(BigInt(s.amount), s.fee_bps).toString(), claim_pays: (BigInt(s.amount) - feeOfClaim(BigInt(s.amount), s.fee_bps) + (s.direction === 'A' ? 0n : BigInt(s.deposit))).toString() },
        // A32: the transactions `needs_review` is about.
        stuck: s.intents.filter((i) => i.status === 'needs_review').map((i) => ({ intent_id: i.id, call: i.kind, tx: i.tx, since: i.at, reason: s.last_error })),
        frozen,
        freeze: frozen ? { swap_ref: s.ref, chain: s.chain, direction: s.direction, taker: s.taker, watcher: s.extras.watcher, ...frozen, at: frozen.t_freeze } : null,
        watcher_ack: ack,
      } as object),
    };
  }
  private settle(s: SwapDetail, outcome: SwapDetail['outcome']): void {
    s.state = 'DONE';
    s.phase = 'settled';
    s.outcome = outcome;
    s.next_deadline = null;
    s.deadlines.t_settled = this.now();
  }
  private release: unknown = null;
  /** The on-chain beta caps per market's asset (SPEC 11.1). `null` = the chain could not be read. */
  private caps: Record<Market, { on: boolean; max_swap: string; max_open: string; open_value: string; frozen: boolean } | null> = {
    usdc_sol: { on: true, max_swap: '250000000000', max_open: '1000000000000', open_value: '29294900000', frozen: false },
    sol: { on: true, max_swap: '1500000000000', max_open: '6000000000000', open_value: '161575000000', frozen: false },
    usdc_eth: { on: true, max_swap: '250000000000', max_open: '1000000000000', open_value: '5888360000', frozen: false },
    eth: { on: true, max_swap: '80000000000000000000', max_open: '300000000000000000000', open_value: '0', frozen: false },
  };
  /** Test seam: what the chain says the caps of a market are (the maker cannot set them). */
  setCaps(market: Market | 'all', caps: { on: boolean; max_swap: string; max_open: string; open_value: string; frozen?: boolean } | null): void {
    for (const m of market === 'all' ? (['usdc_sol', 'sol', 'usdc_eth', 'eth'] as const) : [market]) this.caps[m] = caps === null ? null : { frozen: false, ...caps };
    this.push('status', 'offers');
  }
  private capsList(): StatusResponse['caps'] {
    return (['usdc_sol', 'sol', 'usdc_eth', 'eth'] as const).map((market) => {
      const down = this.disconnected[MARKET_CHAIN[market]];
      const caps = down !== undefined ? null : this.capsOf(market);
      // A29: an unreadable market is listed with why.
      return caps === null ? ({ market, caps: null, reason: down !== undefined ? `not connected: ${down}` : this.capsReason } as StatusResponse['caps'][number]) : { market, caps };
    });
  }
  /** Test seam: the read error reported for a market whose caps were set to `null`. */
  capsReason = 'the read failed: account not found';
  /** Test seam: further reasons the daemon reports itself degraded for. */
  extraDegraded: { code: string; message: string; chain?: ChainName; swap_ref?: string }[] = [];
  /** A27: why the daemon counts itself degraded. It keeps running in every one of these. */
  private degraded(): { state: boolean; reasons: { code: string; message: string; chain?: ChainName; swap_ref?: string }[] } {
    const reasons: { code: string; message: string; chain?: ChainName; swap_ref?: string }[] = [];
    for (const chain of ['solana', 'ethereum'] as const) {
      const down = this.disconnected[chain];
      if (down !== undefined) reasons.push({ code: 'chain_unreachable', message: `${chain} is not connected: ${down}`, chain });
      else if ((chain === 'solana' ? (['usdc_sol', 'sol'] as const) : (['usdc_eth', 'eth'] as const)).some((m) => this.caps[m] === null)) reasons.push({ code: 'caps_unreadable', message: `the caps on ${chain} could not be read (${this.capsReason})`, chain });
    }
    for (const x of this.swaps) {
      if (x.direction === 'B' && (x.state === 'ACTIVE' || x.state === 'NOTICED') && x.extras.watcher !== null && x.extras.watching_until === null)
        reasons.push({ code: 'watcher_not_watching', message: `a funded buy-XMR swap names your watcher and has no acknowledgement${this.watcherState.reachable === false ? '; the watcher is unreachable' : ''}`, swap_ref: x.ref });
    }
    reasons.push(...this.extraDegraded);
    return { state: reasons.length > 0, reasons };
  }
  private watcherStatus(): StatusResponse['watcher'] {
    const url = getPath(this.parsed, 'watcher.url');
    return { url: typeof url === 'string' && url !== '' ? url : null, ...this.watcherState, ...({ reported: this.watcherState.solana || this.watcherState.ethereum ? { solana: this.watcherState.solana, ethereum: this.watcherState.ethereum } : null, last_error_code: this.watcherErrorCode ?? (this.watcherState.reachable === false ? 'unavailable' : null) } as object) };
  }
  /** Who paused each frozen swap, as the daemon infers it. Tests may set `null` (not recorded yet). */
  readonly frozenBy = new Map<string, 'taker_side' | 'maker' | 'maker_watcher' | null>();
  private frozenOf(s: SwapDetail): { t_freeze: number; t_ff: number; frozen_by: string | null } | null {
    if (s.deadlines.t_freeze === null || s.deadlines.t_ff === null) return null;
    const by = this.frozenBy.has(s.ref) ? (this.frozenBy.get(s.ref) ?? null) : s.direction === 'A' ? 'taker_side' : 'maker_watcher';
    return { t_freeze: s.deadlines.t_freeze, t_ff: s.deadlines.t_ff, frozen_by: by };
  }
  private takerFreezes(taker: string): number {
    return this.swaps.filter((x) => x.direction === 'A' && x.taker === taker && x.deadlines.t_freeze !== null).length;
  }
  private capsOf(market: Market): { on: boolean; max_swap: string; max_open: string; open_value: string; headroom: string; frozen: boolean } | null {
    const c = this.caps[market];
    if (c === null) return null;
    const head = BigInt(c.max_open) - BigInt(c.open_value);
    return { ...c, headroom: (head > 0n ? head : 0n).toString() };
  }
  /** The Solana program build the daemon expects and the one deployed (SPEC 11.5). Tests may change it. */
  programBuild: { expected_hash: string | null; on_chain_hash: string | null } = { expected_hash: null, on_chain_hash: fakeHex('program-data', 32) };
  /** The maker's own watcher as the daemon sees it. Tests may change it. */
  /** Test seam: the code of the watcher's last failure (`null` = derive it from `reachable`). */
  watcherErrorCode: string | null = null;
  watcherState: { reachable: boolean | null; solana: string | null; ethereum: string | null; watching: number; last_error?: string } = { reachable: null, solana: null, ethereum: null, watching: 0 };
  /** Test seam: one chain's connection drops, so the daemon reports itself degraded. */
  disconnected: Partial<Record<ChainName, string>> = {};
  /** Test seam: put a swap in front of the list, or change one. */
  putSwap(swap: SwapDetail): void {
    this.swaps = [swap, ...this.swaps.filter((x) => x.ref !== swap.ref)];
    this.push('swaps', 'status');
  }
  private readonly acknowledged = new Set<string>();
  /** Swaps with a payout parked on chain, and the address it is keyed to. */
  private readonly parked = new Map<string, string>();
  private readonly parkedNone = new Set<string>();
  /** Parked payouts only the owner key can withdraw (a maker payout on Solana). */
  private readonly ownerOnly = new Set<string>();
  private readonly owedRequests = new Map<string, string>();
  /** Test seam: a payout of this swap could not be delivered and is parked in the contract. */
  parkPayout(ref: string, keyedTo: string, opts: { ownerOnly?: boolean; none?: boolean } = {}): void {
    this.parked.set(ref, keyedTo);
    if (opts.ownerOnly) this.ownerOnly.add(ref);
    if (opts.none) this.parkedNone.add(ref);
    this.push('swaps');
  }
  /** A28: what is parked for a swap, for whom, and the one action that moves it. */
  private parkedOf(s: SwapDetail): { for: string; amount: string; account: string | null; action: string }[] {
    const to = this.parked.get(s.ref);
    if (to === undefined) return [];
    // A fee-sized remainder of the swap's amount, so the figure is recognisable in tests.
    const amount = (BigInt(s.amount) / 2n).toString();
    if (this.ownerOnly.has(s.ref)) return [{ for: 'maker', amount, account: null, action: 'withdraw' }];
    if (this.parkedNone.has(s.ref)) return [{ for: 'taker', amount, account: to, action: 'none' }];
    return [{ for: s.direction === 'B' ? 'payout' : 'taker', amount, account: to, action: 'deliver' }];
  }
  private desired: { contacts?: { kind: number; value: string }[]; onion?: string | null } = {};
  /** Every recorded `LinkChanged`, as 0x-hex bytes. Seeded with the two first links. */
  private linkLog: { chain: ChainName; old: string; new: string; old_hex: string; new_hex: string; effective_at: number; superseded: boolean }[] = [];
  private readonly instructions = new Map<string, { action: SwapAction; at: number; status: 'pending' | 'carried_out' | 'refused'; reason: string | null; tx: string | null; body: unknown }>();
  private readonly inFlight = new Map<string, string>();
  private readonly chainRefuses = new Map<string, string>();
  /** Test seam: a transaction of this swap is still in flight, so an instruction waits behind it. */
  holdTransaction(ref: string, waitingOn = 'the claim transaction'): void {
    this.inFlight.set(ref, waitingOn);
  }
  /** Test seam: the chain is ahead of the stored state, so the next instruction on this swap is refused with this reason. */
  chainSays(ref: string, reason: string): void {
    this.chainRefuses.set(ref, reason);
  }
  /** Test seam: the transaction in flight lands; a pending instruction is carried out or refused on this step. */
  landTransaction(ref: string): void {
    this.inFlight.delete(ref);
    const ins = this.instructions.get(ref);
    if (!ins || ins.status !== 'pending') return;
    const s = this.findSwap(ref);
    this.resolve(s, ins);
    if ((ins.status as string) === 'refused') {
      this.alerts.unshift({ id: String(this.seq++), at: this.now(), level: 'warning', kind: 'instruction_refused', message: `${ins.action} on swap ${ref} was not carried out: ${REFUSALS[ins.reason ?? ''] ?? ins.reason}`, swap_ref: ref, acknowledged: false });
      this.push('alerts');
    }
    this.push('swaps', 'status');
  }
  /** One step of the flow for an instruction: carried out with its transaction, or refused with the reason. One-shot either way. */
  private resolve(s: SwapDetail, ins: { action: SwapAction; status: 'pending' | 'carried_out' | 'refused'; reason: string | null; tx: string | null; body: unknown }): void {
    const refusal = this.chainRefuses.get(s.ref);
    if (refusal !== undefined) {
      this.chainRefuses.delete(s.ref);
      ins.status = 'refused';
      ins.reason = refusal;
      return;
    }
    const now = this.now();
    switch (ins.action) {
      case 'approve':
        s.state = 'ACTIVE';
        s.phase = 'approved';
        s.deadlines.t_active = now;
        s.deadlines.t_note_deadline = now + CHAIN_CONSTS[s.chain].minNoticeSecs + 300;
        s.next_deadline = { at: s.deadlines.t_note_deadline, label: 'Lock-notice deadline; a miss is recorded against you' };
        this.pending = this.pending.filter((p) => p.ref !== s.ref);
        break;
      case 'reject': {
        const reason = isTable(ins.body) ? (ins.body.reason ?? 0) : 0;
        this.settle(s, reason === 0 ? 'rejections' : 'rejections_no_fault');
        this.pending = this.pending.filter((p) => p.ref !== s.ref);
        break;
      }
      case 'abort':
        s.state = s.deposit !== '0' ? 'ABORTED_HOLD' : 'ABORTED_FREE';
        s.phase = 'aborted';
        s.next_deadline = { at: s.deadlines.t_final, label: 'Final deadline for the taker to collect' };
        break;
      case 'withhold': {
        s.state = 'WITHHELD';
        s.phase = 'deposit_withheld';
        s.deposit_state = 2;
        const d = this.deposits.find((x) => x.ref === s.ref);
        if (d) {
          d.state = 'withheld';
          if (d.evidence_required) s.evidence_published = true;
        }
        s.next_deadline = d ? { at: d.split_at, label: '60-day split: half to the taker, half to the treasury' } : null;
        s.deadlines.t_split = d?.split_at ?? null;
        break;
      }
      case 'release':
        s.deposit_state = 4;
        this.settle(s, 'releases');
        this.deposits = this.deposits.filter((x) => x.ref !== s.ref);
        break;
      case 'publish-evidence':
        s.evidence_published = true;
        break;
    }
    ins.status = 'carried_out';
    ins.tx = this.tx(s.chain, ins.action).id;
  }
  /**
   * An operator instruction (the daemon's A10): always answered 200 with `outcome` carried_out,
   * refused (with `refused`) or pending; it is written down before anything acts on it.
   */
  private swapAction(ref: string, action: SwapAction, body: unknown): Record<string, unknown> {
    const s = this.findSwap(ref);
    if (!this.actionsOf(s).includes(action)) fail(409, 'action_unavailable', `"${action}" is not available for this swap in state ${s.state}.`);
    this.requireLive(`the ${action} transaction`);
    if (action === 'reject') {
      const reason = isTable(body) ? (body.reason ?? 0) : 0;
      if (reason !== 0 && reason !== 1 && reason !== 2) fail(400, 'bad_request', 'reason must be 0, 1 or 2.');
    }
    const ins = { action, at: this.now(), status: 'pending' as 'pending' | 'carried_out' | 'refused', reason: null as string | null, tx: null as string | null, body };
    this.instructions.set(ref, ins);
    const waiting = this.inFlight.get(ref);
    if (waiting === undefined) this.resolve(s, ins);
    this.push('swaps', 'status');
    const { status, reason, tx: txId } = ins as { status: 'pending' | 'carried_out' | 'refused'; reason: string | null; tx: string | null };
    const tx: TxResult | null = txId ? { chain: s.chain, id: txId, status: 'confirmed' } : null;
    return {
      ok: status !== 'refused',
      tx,
      detail:
        status === 'carried_out'
          ? `${action}: carried out`
          : status === 'refused'
            ? `${action} was not carried out: ${REFUSALS[reason ?? ''] ?? reason}`
            : `${action} is recorded and will be carried out as soon as it can be (waiting on ${waiting}); it survives a restart`,
      outcome: status,
      ...(status === 'refused' ? { refused: reason } : {}),
    };
  }

  private approvals(): ApprovalsResponse {
    const now = this.now();
    return {
      pending: this.pending.filter((p) => p.deadline > now).map((p) => ({ ...p, watcher_denied: p.watcher !== null && Array.isArray(getPath(this.parsed, 'approvals.deny_watchers')) && (getPath(this.parsed, 'approvals.deny_watchers') as unknown[]).includes(p.watcher), taker_freezes: this.takerFreezes(p.taker), freeze_window_secs: this.swaps.find((x) => x.ref === p.ref)?.extras.freeze_window_secs ?? 0 })),
      advance: this.advance.map((a) => ({ ...a, active: a.active && a.expires_at > now && a.epoch === this.epochs[a.chain].approval_epoch })),
      epochs: (['solana', 'ethereum'] as const).map((chain) => ({ chain, ...this.epochs[chain] })),
    };
  }

  private rebalance(): RebalanceResponse {
    const now = this.now();
    // The rebalancer's defaults apply where the file names nothing: the bridge alone, approve, the caps.
    const eff = effectiveRebalance(this.parsed);
    const mode = eff.mode;
    const balances: Record<string, string> = {
      xmr: this.inventory.xmr.balance,
      ...Object.fromEntries(this.inventory.paying.map((p) => [p.asset, p.balance])),
    };
    const decimals = { xmr: 12, sol: 9, eth: 18, usdc_sol: 6, usdc_eth: 6 } as const;
    const level = (asset: keyof typeof decimals, key: string): string | null => {
      const v = getPath(this.parsed, `rebalance.levels.${asset}.${key}`);
      return typeof v === 'number' ? (BigInt(Math.round(v * 1e6)) * 10n ** BigInt(decimals[asset] - 6)).toString() : null;
    };
    // A failed refill keeps counting until the maker acknowledges it.
    const inTransit = this.refills.filter((r) => ['pending', 'depositing', 'processing', 'paying_out', 'held'].includes(r.state) || (r.state === 'failed' && !this.acknowledged.has(r.id)));
    const cap = getPath(this.parsed, 'rebalance.max_in_transit_usd');
    return {
      mode,
      levels: (Object.keys(decimals) as (keyof typeof decimals)[]).map((asset) => ({
        asset,
        balance: balances[asset] ?? '0',
        low: level(asset, 'low'),
        target: level(asset, 'target'),
        high: level(asset, 'high'),
      })),
      venues: VENUES.map((id) => {
        const v = getPath(this.parsed, `rebalance.venues.${id}`);
        const t = isTable(v) ? v : {};
        const enabled = eff.enabled.includes(id);
        const venueMode = t.mode === 'auto' || t.mode === 'approve' || t.mode === 'alert' ? t.mode : mode;
        const unnamed = id === 'exchange' && enabled && (typeof t.name !== 'string' || /^<.*>$/.test(t.name));
        const cooling = id === 'fixedfloat' && enabled && this.refills.some((r) => r.venue === 'fixedfloat' && r.state === 'held');
        return {
          id,
          enabled,
          mode: venueMode,
          healthy: enabled && !unnamed && !cooling,
          reason: !enabled ? null : unnamed ? 'The exchange is not named yet' : cooling ? 'An order is held in its emergency state' : null,
          cooldown_until: cooling ? now + 14 * 60 : null,
        };
      }),
      in_transit_usd: inTransit.reduce((sum, r) => sum + usdValue(r), 0) + this.redeems.filter((x) => x.state === 'awaiting_approval' || x.state === 'redeeming').reduce((sum, x) => sum + x.value_usd, 0),
      max_in_transit_usd: typeof cap === 'number' ? cap : REBALANCE_DEFAULTS.max_in_transit_usd,
      // The daemon's additions (A35): the limits in force, the routing order, the addresses refills may pay out to, the last probe, the redemptions.
      ...({
        limits: Object.fromEntries(
          (['max_cost_pct', 'routing.max_per_tx_usd', 'routing.max_per_day_usd', 'test_transfer_usd', 'venues.wxmr_bridge.max_wxmr_held', 'venues.wxmr_bridge.redeem_immediately', 'venues.wxmr_bridge.require_heartbeat'] as const).map((k) => {
            const name = k.slice(k.lastIndexOf('.') + 1) as keyof typeof REBALANCE_DEFAULTS;
            const v = getPath(this.parsed, `rebalance.${k}`);
            return [name, typeof v === typeof REBALANCE_DEFAULTS[name] ? v : REBALANCE_DEFAULTS[name]];
          }),
        ),
        priority: ((p) => (Array.isArray(p) ? p : eff.noVenueTables ? ['wxmr_bridge'] : []))(getPath(this.parsed, 'rebalance.routing.priority')),
        allowlist: this.allowlist(),
        bridge_probe: this.lastProbe,
        redeems: [...this.redeems].sort((a, b) => b.started_at - a.started_at),
      } as object),
      refills: [...this.refills].sort((a, b) => b.started_at - a.started_at).map((r) => this.refillView(r)),
    };
  }
  /** Test seam: the daemon has none of the maker's own addresses to supply (nothing registered yet). */
  noOwnAddresses = false;
  /** Test seam: wXMR left in the operator wallet, atomic units. */
  wxmrHeld = '0';
  /** Test seam: what the bridge probe finds; `null` = the built-in clean report. A string = the bridge's accounts cannot be read, for that reason. */
  bridgeProbe: { checks: BridgeProbe['checks'] } | string | null = null;
  private lastProbe: BridgeProbe | null = null;
  private probedThisBuild = false;
  private readonly redeems: RedeemView[] = [];
  /** The daemon's `probe()`: read-only, stored as the last report. */
  private probe(): BridgeProbe {
    if (!this.rebalance().venues.some((v) => v.id === 'wxmr_bridge' && v.enabled)) fail(409, 'venue_unavailable', 'the wXMR bridge venue is not available: it is off in the settings, or the daemon has no Solana connection to read it through');
    if (typeof this.bridgeProbe === 'string') fail(409, 'probe_unreadable', this.bridgeProbe);
    const checks: BridgeProbe['checks'] = (this.bridgeProbe as { checks: BridgeProbe['checks'] } | null)?.checks ?? [
      { id: 'idl', status: 'ok', expected: 'the vendored IDL is for the bridge program', found: 'the vendored IDL is for the bridge program' },
      { id: 'program', status: 'ok', expected: 'owned by the upgradeable BPF loader', found: 'owned by BPFLoaderUpgradeab1e11111111111111111111111' },
      { id: 'upgrade_authority', status: 'warn', expected: 'shown to the maker before first use', found: `${ADDR.upgradeAuthoritySol} can replace the program's code at any time` },
      { id: 'fee', status: 'ok', expected: '50 bps', found: '50 bps' },
      { id: 'fee_override', status: 'info', expected: null, found: 'none for this wallet: the config fee applies' },
      { id: 'heartbeat', status: 'ok', expected: 'younger than 600 s', found: '41 s old' },
    ];
    this.lastProbe = { ok: !checks.some((c) => c.status === 'fail'), checked_at: this.now(), wallet: ADDR.solOperator, program: fakeSol('wxmr-bridge'), checks, not_checked: ['whether a redemption is paid: only a real, small refill shows that'], failed: checks.filter((c) => c.status === 'fail').map((c) => c.id) };
    this.probedThisBuild = true;
    return this.lastProbe;
  }
  /** The daemon's `ensureBridgeProbed`: before anything goes through the bridge; a failed check refuses it, naming each failure. */
  private ensureBridgeProbed(): void {
    if (!this.probedThisBuild || !this.lastProbe?.ok || this.bridgeProbe !== null) this.probe();
    const p = this.lastProbe as BridgeProbe;
    if (!p.ok) {
      const why = p.checks.filter((c) => c.status === 'fail').map((c) => `${c.id}: expected ${c.expected ?? 'a readable account'}, found ${c.found}`).join('; ');
      this.alerts.unshift({ id: String(this.seq++), at: this.now(), level: 'critical', kind: 'bridge_probe_failed', message: `the wXMR bridge does not look as the adapter expects, so nothing is sent through it: ${why}`, acknowledged: false });
      this.push('rebalance');
      fail(409, 'probe_failed', `bridge probe failed: ${why}`);
    }
  }
  private findRedeem(id: string): RedeemView {
    return this.redeems.find((x) => x.id === id) ?? fail(404, 'unknown_refill', `unknown refill ${id}`);
  }
  /** The allow-list in effect: the file's addresses, or the maker's own. */
  private allowlist(): { xmr: string[]; sol: string[]; eth: string[] } {
    const listed = (k: string): string[] => {
      const v = getPath(this.parsed, `rebalance.allowlist.${k}`);
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    };
    const own = this.noOwnAddresses ? { xmr: [], sol: [], eth: [] } : { xmr: [ADDR.inventory], sol: [ADDR.solOperator, ADDR.solPayout], eth: [ADDR.ethOperator, ADDR.ethPayout] };
    return { xmr: listed('xmr').length ? listed('xmr') : own.xmr, sol: listed('sol').length ? listed('sol') : own.sol, eth: listed('eth').length ? listed('eth') : own.eth };
  }
  private refillView(r: RefillView): RefillView {
    const acknowledged = r.state === 'failed' && this.acknowledged.has(r.id);
    return { ...r, ...({ needs_acknowledgement: r.state === 'held' || (r.state === 'failed' && !acknowledged), acknowledged } as object) };
  }
  private findRefill(id: string): RefillView {
    return this.refills.find((r) => r.id === id) ?? fail(404, 'unknown_refill', `No refill ${id}.`);
  }

  private keysResponse(): KeysResponse {
    const interval = getPath(this.parsed, 'rotation.interval_hours');
    const grace = getPath(this.parsed, 'rotation.grace_hours');
    const hours = typeof interval === 'number' ? interval : 0;
    return {
      keys: this.keys,
      rotation_interval_hours: hours,
      grace_hours: typeof grace === 'number' ? grace : 24,
      next_rotation_at: hours > 0 ? this.lastRotationAt + hours * 3_600 : null,
    };
  }

  private stats(): StatsResponse {
    return {
      since: this.startedAt - 24 * 86_400,
      fills: 214,
      volume: [
        { market: 'usdc_sol', xmr: xmr(1_840.5), asset: '758340120000' },
        { market: 'sol', xmr: xmr(612), asset: sol(1_371.4) },
        { market: 'usdc_eth', xmr: xmr(205), asset: '84530000000' },
      ],
      spread_earned_usd: 16_482.37,
      counters: [
        { chain: 'solana', values: { locks: 231, approvals: 64, rejections: 5, approval_timeouts: 1, completed: 196, missed_notices: 1, missed_claims: 0, aborts_late: 2, withholds: 3, releases: 2, deposits_returned: 11 } },
        { chain: 'ethereum', values: { locks: 22, approvals: 21, rejections: 1, completed: 18, missed_notices: 0, missed_claims: 0, withholds: 0 } },
      ],
      rates: { approval: 0.934, mean_response_secs: 11.4, abort: 0.012, withhold: 0.014, unreleased: 0.005 },
      missed_deadlines: 1,
      uptime_pct: 99.82,
    };
  }
  private fees(): FeesResponse {
    const o = this.offers();
    const spent = BigInt(o.spent_24h_lamports) + 15_000n + 5_000n + 3_200_000n;
    const alertDays = getPath(this.parsed, 'alerts.fee_runway_days');
    return {
      estimate: o.update_cost,
      spent_24h: [
        { asset: 'sol', amount: spent.toString(), usd: this.solUsd === null ? null : (Number(spent) / 1e9) * this.solUsd },
        { asset: 'eth', amount: '412000000000000', usd: 0.000412 * REFERENCE_USD.eth },
      ],
      operator_balances: [
        { chain: 'solana', asset: 'sol', balance: this.operatorLamports.toString() },
        { chain: 'ethereum', asset: 'eth', balance: '310000000000000000' },
      ],
      runway_days: o.runway_days,
      runway_alert_days: typeof alertDays === 'number' ? alertDays : 7,
      ...({ sol_usd: this.solUsd, compute_units_per_update: REFRESH_CU, swap_cost: SWAP_COST, daily_swap_lamports: '1200000', eth_runway_swaps: 310 } as object),
    };
  }

  /** Test seam: a pending lock names a watcher. */
  nameWatcher(ref: string, watcher: string): void {
    const p = this.pending.find((x) => x.ref === ref);
    if (p) p.watcher = watcher;
    const sw = this.swaps.find((x) => x.ref === ref);
    if (sw) sw.extras = { ...sw.extras, watcher };
  }
  /** Test seam: a refill fails at its venue. */
  failRefill(id: string, detail: string): void {
    const r = this.findRefill(id);
    r.state = 'failed';
    r.finished_at = this.now();
    r.detail = detail;
    this.push('rebalance');
  }
  /** Test seam: set the fee wallet's SOL balance. */
  setOperatorLamports(v: bigint): void {
    this.operatorLamports = v;
  }
  /** Test seam: deliver a taker message, as the inbox module would. */
  receiveMessage(item: Omit<InboxItem, 'id' | 'at' | 'direction' | 'read' | 'in_reply_to'>): InboxItem {
    const msg: InboxItem = { ...item, id: this.nextId('msg'), at: this.now(), direction: 'in', read: false, in_reply_to: null };
    this.inbox.push(msg);
    const s = this.swaps.find((x) => x.ref === item.swap_ref);
    if (s) s.messages.push(msg);
    this.push('inbox');
    return msg;
  }

  private registrationTx(a: RegistrationAction): RegistrationTxResponse {
    if (!isTable(a) || (a.chain !== 'solana' && a.chain !== 'ethereum') || typeof a.action !== 'string') fail(400, 'bad_request', 'chain and action are required.');
    const reg = this.registration;
    if (a.action === 'register_maker') {
      if (a.chain === 'ethereum' && !reg.solana.registered) fail(409, 'solana_first', 'Register on Solana first: every maker registers there, including Ethereum-only makers.');
      if ((a.chain === 'solana' ? reg.solana : reg.ethereum).registered) fail(409, 'already_registered', `Already registered on ${a.chain}.`);
    } else if (!(a.chain === 'solana' ? reg.solana : reg.ethereum).registered) fail(409, 'not_registered', `Not registered on ${a.chain} yet.`);
    const request_id = this.nextId('reg');
    this.registrationRequests.set(request_id, a);
    const summary = describeAction(a);
    if (a.chain === 'solana') {
      // A legacy message whose header says one signature is required; the body is filler.
      const message = new Uint8Array(96);
      message[0] = 1;
      for (let i = 3; i < message.length; i++) message[i] = (i * 31 + request_id.length) & 0xff;
      return {
        request_id,
        unsigned: { chain: 'solana', message_b64: toBase64(message), recent_blockhash: fakeSol(`blockhash:${request_id}`), fee_payer: reg.solana.owner ?? ('owner' in a ? a.owner : ADDR.solOwner) },
        summary,
      };
    }
    return { request_id, unsigned: { chain: 'ethereum', chain_id: 1, to: ADDR.contract, data: `0x${fakeHex(`calldata:${request_id}`, 68)}`, value: '0' }, summary };
  }
  private registrationSubmit(body: unknown): TxResult {
    if (!isTable(body) || typeof body.request_id !== 'string' || typeof body.signed !== 'string') return fail(400, 'bad_request', 'request_id and signed are required.');
    const owed = this.owedRequests.get(body.request_id);
    if (owed !== undefined) {
      const sw = this.findSwap(owed);
      const good = sw.chain === 'solana' ? /^[A-Za-z0-9+/]{80,}={0,2}$/.test(body.signed) : /^0x[0-9a-fA-F]{20,}$/.test(body.signed);
      if (!good) return fail(400, 'bad_signature', sw.chain === 'solana' ? 'Expected a signed Solana transaction in base64.' : 'Expected a signed raw Ethereum transaction as 0x-hex.');
      this.owedRequests.delete(body.request_id);
      this.parked.delete(owed);
      return this.tx(sw.chain, 'withdraw_owed');
    }
    const a = this.registrationRequests.get(body.request_id);
    if (!a) return fail(404, 'unknown_request', 'No unsigned transaction with that request id; build it again.');
    const okShape = a.chain === 'solana' ? /^[A-Za-z0-9+/]{80,}={0,2}$/.test(body.signed) : /^0x[0-9a-fA-F]{20,}$/.test(body.signed);
    if (!okShape) return fail(400, 'bad_signature', a.chain === 'solana' ? 'Expected a signed Solana transaction in base64.' : 'Expected a signed raw Ethereum transaction as 0x-hex.');
    this.registrationRequests.delete(body.request_id);
    const now = this.now();
    const reg = this.registration;
    const delay = CHAIN_CONSTS[a.chain].linkDelaySecs;
    const setLink = (side: 'solana' | 'ethereum', target: string): void => {
      const link = reg[side].link;
      const next = target === '' ? null : target;
      if (next !== link.current) {
        // A change made while another is still pending replaces it: that one never takes effect.
        for (const e of this.linkLog) if (e.chain === side && e.effective_at > now) e.superseded = true;
        this.linkLog.unshift(linkEntry(side, link.current, next, link.current === null && link.pending === null ? now : now + delay));
      }
      if (link.current === null && link.pending === null) link.current = next; // the first link is immediate
      else if (next === link.current) {
        link.pending = null;
        link.pending_effective_at = null;
      } else {
        // A change or removal is a recorded event with a delay.
        link.pending = next ?? '';
        link.pending_effective_at = now + delay;
      }
    };
    switch (a.action) {
      case 'register_maker':
        if (a.chain === 'solana') Object.assign(reg.solana, { registered: true, maker: ADDR.solMaker, owner: a.owner, operator: a.operator, payout: a.payout, payout_usdc_account: true, enc_key_version: 1, inbox_policy: 'open' });
        else {
          Object.assign(reg.ethereum, { registered: true, maker: a.owner, operator: a.operator, payout: a.payout, quote_epoch: 0, approval_epoch: 0 });
          reg.ethereum.link.current = a.solana_owner;
        }
        break;
      case 'set_operator':
        reg[a.chain].operator = a.operator;
        break;
      case 'set_payout':
        reg[a.chain].payout = a.payout;
        break;
      case 'set_eth_link':
        setLink('solana', a.eth_address);
        break;
      case 'set_solana_link':
        setLink('ethereum', a.solana_owner);
        break;
      case 'set_paused':
        this.ownerPaused[a.chain] = a.paused;
        this.paused.owner = this.ownerPaused.solana || this.ownerPaused.ethereum;
        break;
    }
    this.refreshMutual();
    this.push('status', 'offers');
    return this.tx(a.chain, a.action);
  }
  private refreshMutual(): void {
    const { solana: s, ethereum: e } = this.registration;
    const mutual = s.registered && e.registered && s.link.current !== null && s.link.current === e.maker && e.link.current !== null && e.link.current === s.owner;
    s.link.mutual = mutual;
    e.link.mutual = mutual;
  }
  /** Test seam: let a pending link change take effect, as the chain would after the delay. */
  settleLinks(): void {
    const now = this.now();
    for (const side of ['solana', 'ethereum'] as const) {
      const link = this.registration[side].link;
      if (link.pending !== null && link.pending_effective_at !== null && link.pending_effective_at <= now) {
        link.current = link.pending === '' ? null : link.pending;
        link.pending = null;
        link.pending_effective_at = null;
      }
    }
    this.refreshMutual();
  }
  /** Test seam: replace the registration record. */
  setRegistration(mutate: (r: RegistrationResponse) => void): void {
    mutate(this.registration);
    this.refreshMutual();
  }

  // ---------------------------------------------------------------- routes

  private defineRoutes(): void {
    this.route('status', () => this.status());

    this.route('configGet', () => this.configResponse());
    this.route('configPut', ({ body }) => {
      if (!isTable(body) || typeof body.toml !== 'string' || typeof body.base_revision !== 'string') return fail(400, 'bad_request', 'toml and base_revision are required.');
      if (body.base_revision !== revisionOf(this.toml)) return fail(409, 'revision_conflict', 'The configuration changed since you loaded it. Reload, then apply your edit again.');
      return this.applyConfig(body.toml, 'api');
    });
    this.route('configValidate', ({ body }) => ({ ...this.validation(this.parseOr400(isTable(body) ? body.toml : undefined)), sol_usd: this.solUsd, compute_units_per_update: REFRESH_CU, swap_cost: SWAP_COST }));
    this.route('configLog', () => ({ entries: [...this.log].reverse() }));
    this.route('configExport', () => ({ toml: this.toml, exported_at: this.now() }));
    this.route('configImport', ({ body }) => {
      if (!isTable(body) || typeof body.toml !== 'string') return fail(400, 'bad_request', 'toml is required.');
      return this.applyConfig(body.toml, 'import');
    });

    this.route('registration', () => {
      this.settleLinks();
      return this.registration;
    });
    this.route('registrationTx', ({ body }) => this.registrationTx(body as RegistrationAction));
    this.route('registrationSubmit', ({ body }) => this.registrationSubmit(body));

    // Additions to the frozen API (the daemon's "Console contract" A5).
    this.routeAt('registrationPublished', 'PUT', '/api/registration/published', ({ body }) => {
      const b = isTable(body) ? body : {};
      // Refused in dry run before anything is stored (A13).
      this.requireLive('the registry update');
      if (b.contacts !== undefined) {
        const c = b.contacts;
        const ok = Array.isArray(c) && c.length <= 6 && c.every((x) => isTable(x) && Number.isInteger(x.kind) && (x.kind as number) >= 0 && (x.kind as number) <= 255 && typeof x.value === 'string' && new TextEncoder().encode(x.value).length <= 96);
        if (!ok) return fail(400, 'bad_request', 'contacts: at most 6 entries of { kind, value }, each value at most 96 bytes.');
        this.desired.contacts = (c as { kind: number; value: string }[]).map((x) => ({ kind: x.kind, value: x.value }));
      }
      if (b.onion !== undefined) {
        const o = b.onion;
        if (o !== null && (typeof o !== 'string' || !/^[a-z2-7]{56}\.onion$/.test(o))) return fail(400, 'bad_request', 'onion: a v3 onion host (56 base32 characters + .onion), or null to follow the Tor hostname file.');
        this.desired.onion = o as string | null;
      }
      const reg = this.registration.solana;
      const changed = JSON.stringify(reg.contacts) !== JSON.stringify(this.desired.contacts ?? reg.contacts) || (this.desired.onion !== undefined && this.desired.onion !== reg.onion);
      if (this.desired.contacts) reg.contacts = this.desired.contacts;
      if (this.desired.onion !== undefined) reg.onion = this.desired.onion;
      this.registration.blob_endpoint = reg.onion !== null || reg.contacts.some((c) => c.kind === 5);
      this.push('status', 'offers');
      return { tx: changed ? { ...this.tx('solana', 'set_contacts'), status: 'sent' } : null, registration: this.registration };
    });
    this.routeAt('registrationLinks', 'GET', '/api/registration/links', () => ({ entries: [...this.linkLog].sort((x, y) => y.effective_at - x.effective_at) }));
    this.routeAt('alertAck', 'POST', '/api/alerts/:id/ack', ({ params }) => {
      const a = this.alerts.find((x) => x.id === params.id) ?? fail(404, 'unknown_alert', 'No such alert.');
      a.acknowledged = true;
      this.push('alerts', 'status');
      return a;
    });
    this.routeAt('rebalanceAck', 'POST', '/api/rebalance/ack/:id', ({ params, body }) => {
      const r = this.findRefill(params.id ?? '');
      const choice = isTable(body) && (body.choice === 'continue' || body.choice === 'refund') ? body.choice : undefined;
      if (r.state === 'held' && choice) {
        r.state = choice === 'continue' ? 'processing' : 'refunded';
        r.detail = choice === 'continue' ? 'Continued at the venue’s new rate.' : 'Refunded by the venue, minus its network fee.';
        if (choice === 'refund') r.finished_at = this.now();
      } else if (r.state === 'held') {
        r.state = 'failed';
        r.finished_at = this.now();
        r.detail = `${r.detail ? `${r.detail}; ` : ''}closed by the maker`;
        this.acknowledged.add(r.id);
      } else if (r.state === 'failed') this.acknowledged.add(r.id);
      else return fail(409, 'refill_refused', `refill ${r.id} is neither held nor failed`);
      this.push('rebalance');
      return this.refillView(r);
    });

    this.route('offers', () => this.offers());
    this.route('offersPreview', ({ body }) => {
      const cfg = this.parseOr400(isTable(body) ? body.toml : undefined);
      const pv = this.validation(cfg);
      if (!pv.ok) return fail(422, 'invalid_config', pv.errors[0] ? `${pv.errors[0].path}: ${pv.errors[0].message}` : 'The configuration has errors.', { issues: pv.errors, warnings: pv.warnings });
      const out = this.offers(cfg);
      // A preview is never live.
      return { ...out, offers: out.offers.map((o) => ({ ...o, live: false, seq_or_quote_id: null, updated_at: null, valid_until: null })) };
    });

    this.route('swaps', ({ query }) => {
      let list = [...this.swaps].sort((a, b) => b.opened_at - a.opened_at);
      const state = query.get('state');
      const chain = query.get('chain');
      const open = query.get('open');
      const before = query.get('before');
      if (state) list = list.filter((s) => s.state === state);
      if (chain) list = list.filter((s) => s.chain === chain);
      if (open !== null) list = list.filter((s) => OPEN_STATES.has(s.state) === (open === 'true'));
      if (before) list = list.filter((s) => s.opened_at < Number(before));
      const limit = Math.max(1, Math.min(500, Number(query.get('limit') ?? 100) || 100));
      const page = list.slice(0, limit);
      const last = page[page.length - 1];
      return { swaps: page.map((x) => summary(this.view(x))), next_before: list.length > limit && last ? last.opened_at : null };
    });
    this.route('swap', ({ params }) => this.view(this.findSwap(params.ref ?? '')));
    // A26: the operator delivers a parked payout itself, with no owner signature.
    this.routeAt('deliverOwed', 'POST', '/api/swaps/:ref/deliver-owed', ({ params }) => {
      const sw = this.findSwap(params.ref ?? '');
      if (!this.parked.has(sw.ref)) return fail(409, 'nothing_owed', 'Nothing is parked for this swap.');
      this.requireLive('the delivery');
      if (this.ownerOnly.has(sw.ref)) return fail(409, 'delivery_refused', 'This payout is parked for the maker on Solana: only the owner key can withdraw it.');
      this.parked.delete(sw.ref);
      return { txs: [this.tx(sw.chain, sw.chain === 'ethereum' ? 'pushOwed' : 'withdraw_owed')] };
    });
    // A23, A24: freezes, the watcher and the caps, each read afresh.
    this.routeAt('freezes', 'GET', '/api/freezes', () => {
      const frozen = this.swaps.filter((x) => x.deadlines.t_freeze !== null);
      const byTaker = new Map<string, number>();
      for (const x of frozen) if (x.direction === 'A') byTaker.set(x.taker, (byTaker.get(x.taker) ?? 0) + 1);
      const deny = getPath(this.parsed, 'approvals.deny_watchers');
      const max = getPath(this.parsed, 'approvals.max_taker_freezes');
      return {
        freezes: frozen.map((x) => ({ ref: x.ref, chain: x.chain, direction: x.direction, taker: x.taker, watcher: x.extras.watcher, ...(this.frozenOf(x) as object), state: x.state })),
        by_taker: [...byTaker].map(([taker, count]) => ({ taker, count })).sort((a, b) => b.count - a.count),
        counters: (['solana', 'ethereum'] as const).map((chain) => ({ chain, freezes: frozen.filter((x) => x.chain === chain).length, refunds_after_freeze: frozen.filter((x) => x.chain === chain && x.outcome === 'refunds_after_freeze').length, backouts_after_freeze: 0, claims_after_freeze: frozen.filter((x) => x.chain === chain && x.outcome === 'claims_after_freeze').length })),
        settings: { refuse_watchers: getPath(this.parsed, 'approvals.refuse_watchers') === true, deny_watchers: Array.isArray(deny) ? deny : [], max_taker_freezes: typeof max === 'number' ? max : null },
      };
    });
    this.routeAt('watcher', 'GET', '/api/watcher', () => ({
      status: this.watcherStatus(),
      acks: this.swaps
        .filter((x) => x.extras.watching_until !== null && x.extras.watcher !== null)
        .map((x) => {
          const v = this.view(x) as SwapDetail & { watcher_ack: { watcher: string; watching_until: number; sig: string; at: number } };
          return { ref: x.ref, chain: x.chain, ...v.watcher_ack, open: x.state !== 'DONE' };
        }),
    }));
    this.routeAt('caps', 'GET', '/api/caps', () => ({
      caps: this.capsList(),
      offers: this.offers().offers.map((o) => ({ market: o.market, direction: o.direction, enabled: o.enabled, capacity_xmr: o.capacity_xmr, capacity_limit: o.capacity_limit, cap_reached: (o as { cap_reached?: string | null }).cap_reached ?? null, reason: o.disabled_reason ?? null })),
      refused_quotes: 0,
    }));
    // A14: the unsigned transaction that withdraws a payout parked for this swap.
    this.routeAt('withdrawOwedTx', 'POST', '/api/swaps/:ref/withdraw-owed-tx', ({ params }) => {
      const sw = this.findSwap(params.ref ?? '');
      const who = this.parked.get(sw.ref);
      if (who === undefined) return fail(409, 'nothing_owed', 'Nothing is parked for this swap.');
      const signer = sw.chain === 'solana' ? { account: this.registration.solana.owner ?? ADDR.solOwner, role: 'owner' } : { account: who, role: 'payout' };
      const request_id = this.nextId('owed');
      this.owedRequests.set(request_id, sw.ref);
      const summaryText = `Withdraw the payout parked for this swap to ${who}. It was parked because the payout address could not receive it when the swap settled.`;
      if (sw.chain === 'solana') {
        const message = new Uint8Array(96);
        message[0] = 1;
        for (let i = 3; i < message.length; i++) message[i] = (i * 17 + request_id.length) & 0xff;
        return { request_id, unsigned: { chain: 'solana', message_b64: toBase64(message), recent_blockhash: fakeSol(`blockhash:${request_id}`), fee_payer: this.registration.solana.owner ?? ADDR.solOwner }, summary: summaryText, ...signer };
      }
      return { request_id, unsigned: { chain: 'ethereum', chain_id: 1, to: ADDR.contract, data: `0x${fakeHex(`calldata:${request_id}`, 36)}`, value: '0' }, summary: summaryText, ...signer };
    });
    const action = (name: RouteName, a: SwapAction): void => this.route(name, ({ params, body }) => this.swapAction(params.ref ?? '', a, body));
    action('swapApprove', 'approve');
    action('swapReject', 'reject');
    action('swapAbort', 'abort');
    action('swapWithhold', 'withhold');
    action('swapRelease', 'release');
    action('swapPublishEvidence', 'publish-evidence');

    this.route('inventory', () => this.inventory);
    this.route('inventorySplit', ({ body }) => {
      this.requireLive('the split');
      const ladder = isTable(body) && Array.isArray(body.ladder) ? body.ladder : null;
      let created = 0;
      if (ladder) {
        for (const row of ladder) {
          if (!isTable(row) || typeof row.size_xmr !== 'string' || typeof row.count !== 'number' || !/^\d+$/.test(row.size_xmr)) return fail(400, 'bad_request', 'ladder rows need size_xmr (piconero string) and count.');
          created += row.count;
        }
      } else created = this.inventory.ladder.reduce((n, l) => n + Math.max(0, l.target_count - l.unlocked_count - l.locked_count), 0);
      if (created === 0) return { txids: [], created: 0 };
      if (created > 15) created = 15; // at most 15 ladder outputs per transaction
      const first = this.inventory.ladder[0];
      if (first) first.locked_count += created;
      return { txids: [fakeHex(`split:${this.seq++}`, 32)], created };
    });

    this.route('approvals', () => this.approvals());
    this.route('approvalsAdvance', ({ body }) => {
      const b = body as AdvanceApprovalRequest;
      if (!isTable(body) || (b.chain !== 'solana' && b.chain !== 'ethereum') || typeof b.taker !== 'string' || b.taker === '' || typeof b.max_xmr !== 'string' || !/^\d+$/.test(b.max_xmr) || typeof b.days !== 'number' || !(b.days > 0))
        return fail(400, 'bad_request', 'chain, taker, max_xmr (piconero) and days are required.');
      if (b.max_xmr === '0') return fail(400, 'bad_request', 'The size limit must be more than 0.');
      const now = this.now();
      const record: AdvanceApprovalRecord = {
        chain: b.chain,
        id: b.chain === 'solana' ? String(this.seq++) : `0x${fakeHex(`approval:${this.seq++}`, 32)}`,
        taker: b.taker,
        market: b.market ?? null,
        direction: b.direction ?? null,
        max_xmr: b.max_xmr,
        not_before: now,
        expires_at: now + Math.round(b.days * 86_400),
        epoch: this.epochs[b.chain].approval_epoch,
        active: true,
      };
      this.advance.unshift(record);
      return { record, sig: toBase64(new Uint8Array(64).map((_, i) => (i * 7 + this.seq) & 0xff)) };
    });
    this.route('approvalsRevoke', ({ body }) => {
      const b = body as ApprovalRevokeRequest;
      if (!isTable(body) || (b.chain !== 'solana' && b.chain !== 'ethereum')) return fail(400, 'bad_request', 'chain is required.');
      this.requireLive('the revocation');
      if ('all' in b && b.all === true) {
        this.epochs[b.chain].approval_epoch += 1;
        return { txs: [this.tx(b.chain, 'bump_epoch')] };
      }
      if (b.chain !== 'ethereum' || !('id' in b)) return fail(400, 'bad_request', 'A single approval can be revoked only on Ethereum; on Solana bump the epoch.');
      const rec = this.advance.find((a) => a.chain === 'ethereum' && a.id === b.id);
      if (!rec) return fail(404, 'unknown_approval', 'No such approval.');
      rec.active = false;
      return { txs: [this.tx('ethereum', 'revoke')] };
    });

    this.route('deposits', () => ({ deposits: this.deposits }));

    this.route('inbox', () => ({ items: [...this.inbox].sort((a, b) => b.at - a.at), unread: this.inbox.filter((m) => m.direction === 'in' && !m.read).length }));
    this.route('inboxReply', ({ params, body }) => {
      const to = this.inbox.find((m) => m.id === params.id) ?? fail(404, 'unknown_message', 'No such message.');
      const text = isTable(body) && typeof body.text === 'string' ? body.text.trim() : '';
      if (text === '') return fail(400, 'bad_request', 'The reply is empty.');
      if (text.length > 2_000) return fail(400, 'too_long', 'A message holds at most 2,000 characters.');
      const reply: InboxItem = { id: this.nextId('msg'), at: this.now(), direction: 'out', transport: to.transport, type: 'inbox_reply', swap_ref: to.swap_ref, peer: to.peer, text, action: null, read: true, in_reply_to: to.id };
      this.inbox.push(reply);
      to.read = true;
      const s = this.swaps.find((x) => x.ref === to.swap_ref);
      if (s) s.messages.push(reply);
      this.push('inbox');
      return reply;
    });
    this.route('inboxRead', ({ params }) => {
      const m = this.inbox.find((x) => x.id === params.id) ?? fail(404, 'unknown_message', 'No such message.');
      m.read = true;
      this.push('inbox');
      return m;
    });

    this.route('rebalance', () => this.rebalance());
    // A36: the bridge probe. Read-only, so it also runs in dry run. Each line is expected against found.
    this.routeAt('bridgeProbe', 'POST', '/api/rebalance/venues/wxmr_bridge/probe', () => {
      const p = this.probe();
      this.push('rebalance');
      return p;
    });
    // A37: wXMR the wallet is left holding goes to redemption as a proposal, under the same mode, caps and allow-list as a refill.
    const outcomeOf = (v: RedeemView): RedeemView => ({ ...v, outcome: v.state === 'awaiting_approval' ? 'pending' : v.state === 'failed' ? 'refused' : v.state === 'cancelled' ? 'cancelled' : 'carried_out' });
    const send = (v: RedeemView): void => {
      this.requireLive('the redemption');
      this.ensureBridgeProbed();
      v.state = 'redeeming';
      v.txids = [this.tx('solana', 'request_withdrawal').id];
      this.wxmrHeld = (BigInt(this.wxmrHeld) - BigInt(v.wxmr)).toString();
    };
    this.routeAt('redeemHeld', 'POST', '/api/rebalance/redeem-held', ({ body }) => {
      const amount = isTable(body) ? body.amount : undefined;
      if (amount !== undefined && (typeof amount !== 'string' || !/^\d+$/.test(amount))) return fail(400, 'bad_request', 'amount is atomic wXMR as a decimal string (12 decimals), or absent for everything held.');
      const state = this.rebalance();
      const bridge = state.venues.find((v) => v.id === 'wxmr_bridge');
      if (!bridge?.enabled) return fail(409, 'venue_unavailable', 'the wXMR bridge venue is not available: it is off in the settings, or the daemon has no Solana connection to read it through');
      if (bridge.mode === 'alert') return fail(409, 'alert_mode', 'the bridge is in alert mode: nothing is moved; set its mode to approve or auto to redeem');
      const held = BigInt(this.wxmrHeld) - this.redeems.filter((x) => x.state === 'awaiting_approval').reduce((n, x) => n + BigInt(x.wxmr), 0n);
      const wanted = amount === undefined ? held : BigInt(amount);
      if (wanted <= 0n || held <= 0n) return fail(409, 'nothing_held', 'the wallet holds no wXMR');
      if (wanted > held) return fail(409, 'nothing_held', `the wallet holds ${held} atomic wXMR, less than the ${wanted} asked for`);
      const limits = (state as { limits?: { max_per_tx_usd: number | null } }).limits;
      const usdOf = (n: bigint): number => (Number(n / 1_000_000n) / 1e6) * REFERENCE_USD.xmr;
      // The per-refill cap cuts the amount; what is cut off is not sent later by itself.
      let wxmr = wanted;
      const perTx = limits?.max_per_tx_usd ?? null;
      if (perTx !== null && usdOf(wxmr) > perTx) wxmr = BigInt(Math.floor((perTx / REFERENCE_USD.xmr) * 1e6)) * 1_000_000n;
      if (state.max_in_transit_usd !== null && state.in_transit_usd + usdOf(wxmr) > state.max_in_transit_usd) return fail(409, 'over_cap', `over the in-transit cap: ${state.in_transit_usd.toFixed(0)} USD is already with third parties or waiting, the cap is ${state.max_in_transit_usd} USD`);
      const payout = this.allowlist().xmr[0];
      if (!payout) return fail(409, 'no_own_address', 'no own XMR address is known for the payout');
      const v: RedeemView = { id: `redeem-${this.now()}-${this.redeems.length}`, venue: 'wxmr_bridge', state: 'awaiting_approval', wxmr: wxmr.toString(), requested_wxmr: wanted.toString(), value_usd: usdOf(wxmr), payout_address: payout, started_at: this.now(), finished_at: null, txids: [], detail: wxmr < wanted ? 'cut to the per-refill cap; the rest is not sent by itself' : null, received: null };
      if (bridge.mode === 'auto') send(v);
      else if (this.dryRun) return fail(409, 'dry_run', 'Dry run: the redemption was not proposed. Switch the daemon to live mode to send transactions.');
      this.redeems.push(v);
      this.push('rebalance');
      return outcomeOf(v);
    });
    this.routeAt('redeemApprove', 'POST', '/api/rebalance/redeem-held/:id/approve', ({ params }) => {
      const v = this.findRedeem(params.id ?? '');
      if (v.state !== 'awaiting_approval') return fail(409, 'not_awaiting_approval', `redemption ${v.id} is not awaiting approval (${v.state})`);
      send(v);
      this.push('rebalance');
      return outcomeOf(v);
    });
    this.routeAt('redeemCancel', 'POST', '/api/rebalance/redeem-held/:id/cancel', ({ params }) => {
      const v = this.findRedeem(params.id ?? '');
      if (v.state !== 'awaiting_approval') return fail(409, 'not_awaiting_approval', `redemption ${v.id} is not awaiting approval (${v.state})`);
      v.state = 'cancelled';
      v.finished_at = this.now();
      this.push('rebalance');
      return outcomeOf(v);
    });
    this.route('rebalanceRun', ({ body }) => {
      const b = body as RebalanceRunRequest;
      if (!isTable(body) || typeof b.from !== 'string' || typeof b.to !== 'string' || b.from === b.to) return fail(400, 'bad_request', 'from and to must be two different assets.');
      if ((b.amount_in === undefined) === (b.amount_out === undefined)) return fail(400, 'bad_request', 'Give exactly one of amount_in and amount_out.');
      const state = this.rebalance();
      const venues = state.venues.filter((v) => v.enabled && v.healthy);
      const venue = b.venue ? venues.find((v) => v.id === b.venue) : venues[0];
      if (!venue) return fail(409, 'refill_refused', b.venue ? `${b.venue} is not enabled or not healthy.` : 'No enabled venue can take this refill.');
      const refill: RefillView = {
        id: this.nextId('refill'),
        venue: venue.id as VenueId,
        from: b.from,
        to: b.to,
        amount_in: b.amount_in ?? '0',
        amount_out: b.amount_out ?? null,
        cost_pct: 0.9,
        fees_usd: null,
        state: venue.mode === 'auto' ? 'pending' : 'awaiting_approval',
        started_at: this.now(),
        finished_at: null,
        venue_order_id: null,
        txids: [],
        detail: venue.mode === 'alert' ? 'Manual run in alert-only mode: waits for your approval.' : 'Manual run.',
      };
      if (refill.state === 'pending') this.checkTransitCap(refill, state);
      this.refills.push(refill);
      this.push('rebalance');
      return this.refillView(refill);
    });
    this.route('rebalanceApprove', ({ params }) => {
      const r = this.findRefill(params.id ?? '');
      if (r.state !== 'awaiting_approval') return fail(409, 'refill_refused', `refill ${r.id} is not awaiting approval (${r.state})`);
      this.requireLive('the refill');
      this.checkTransitCap(r, this.rebalance());
      // A36: the bridge is probed before anything goes through it.
      if (r.venue === 'wxmr_bridge') this.ensureBridgeProbed();
      r.state = 'pending';
      this.push('rebalance');
      return this.refillView(r);
    });
    this.route('rebalanceCancel', ({ params }) => {
      const r = this.findRefill(params.id ?? '');
      if (r.state !== 'awaiting_approval' && r.state !== 'pending') return fail(409, 'refill_refused', `refill ${r.id} is ${r.state} and can no longer be cancelled`);
      r.state = 'cancelled';
      r.finished_at = this.now();
      this.push('rebalance');
      return this.refillView(r);
    });
    this.route('rebalanceManual', ({ body }) => {
      const b = body as RebalanceManualRequest;
      const amt = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v) && v !== '0';
      if (!isTable(body) || typeof b.from !== 'string' || typeof b.to !== 'string' || b.from === b.to || !amt(b.amount_in) || !amt(b.amount_out)) return fail(400, 'bad_request', 'from, to, amount_in and amount_out are required.');
      const now = this.now();
      const r: RefillView = { id: this.nextId('refill'), venue: 'manual', from: b.from, to: b.to, amount_in: b.amount_in, amount_out: b.amount_out, cost_pct: null, fees_usd: null, state: 'done', started_at: now, finished_at: now, venue_order_id: null, txids: [], detail: b.note ?? null };
      this.refills.push(r);
      this.push('rebalance');
      return this.refillView(r);
    });

    this.route('keys', () => this.keysResponse());
    this.route('keysRotate', () => {
      this.requireLive('the key rotation');
      const now = this.now();
      const grace = this.keysResponse().grace_hours;
      const current = this.keys.find((k) => k.current);
      const version = (current?.version ?? 0) + 1;
      if (current) {
        current.current = false;
        current.expires_at = now + Math.round(grace * 3_600);
      }
      this.keys.unshift({ version, public_key: fakeHex(`enc-${version}`, 32), current: true, expires_at: null, open_swaps: 0, deleted_at: null });
      this.registration.solana.enc_key_version = version;
      this.lastRotationAt = now;
      return { version, tx: this.tx('solana', 'rotate_enc_key') };
    });

    this.route('stats', () => this.stats());
    this.route('fees', () => this.fees());

    this.route('pause', ({ body }) => {
      this.paused.operator = true;
      const txs = this.dryRun ? [] : [this.tx('solana', 'set_paused'), this.tx('ethereum', 'set_paused')];
      if (isTable(body) && body.bump_epochs === true && !this.dryRun) {
        for (const chain of ['solana', 'ethereum'] as const) {
          this.epochs[chain].approval_epoch += 1;
          this.epochs[chain].quote_epoch += 1;
          txs.push(this.tx(chain, 'bump_epochs'));
        }
      }
      this.push('status', 'offers');
      return { paused: true, txs };
    });
    this.route('resume', () => {
      this.paused.operator = false;
      const txs = this.dryRun ? [] : [this.tx('solana', 'set_paused'), this.tx('ethereum', 'set_paused')];
      this.push('status', 'offers');
      return { paused: this.paused.owner, txs };
    });
  }

  private checkTransitCap(r: RefillView, state: RebalanceResponse): void {
    if (state.max_in_transit_usd === null) return;
    const after = state.in_transit_usd + usdValue(r);
    if (after > state.max_in_transit_usd)
      fail(409, 'refill_refused', `This refill would put $${Math.round(after).toLocaleString('en-US')} in transit, above the cap of $${state.max_in_transit_usd.toLocaleString('en-US')}.`);
  }
}

function linkEntry(chain: ChainName, old: string | null, next: string | null, effective_at: number): { chain: ChainName; old: string; new: string; old_hex: string; new_hex: string; effective_at: number; superseded: boolean } {
  const hex = (v: string | null): string => (v === null || v === '' ? `0x${'00'.repeat(chain === 'solana' ? 20 : 32)}` : linkBytesHex(v));
  return { chain, old: old ?? '', new: next ?? '', old_hex: hex(old), new_hex: hex(next), effective_at, superseded: false };
}

/** A link target as the chain stores it: 20 bytes for an Ethereum address, 32 for a Solana key. */
function linkBytesHex(v: string): string {
  if (/^0x[0-9a-fA-F]+$/.test(v)) return v.toLowerCase();
  try {
    return `0x${toHex(base58Decode(v))}`;
  } catch {
    return `0x${[...new TextEncoder().encode(v)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
}

function usdValue(r: RefillView): number {
  const d = { xmr: 12, sol: 9, eth: 18, usdc_sol: 6, usdc_eth: 6 }[r.from];
  const price = r.from === 'xmr' ? REFERENCE_USD.xmr : r.from === 'sol' ? REFERENCE_USD.sol : r.from === 'eth' ? REFERENCE_USD.eth : 1;
  return (Number(BigInt(r.amount_in) / 10n ** BigInt(d - 6)) / 1e6) * price;
}

function summary(s: SwapDetail): SwapSummary {
  const x = s as SwapDetail & { instruction?: unknown; frozen?: unknown; parked?: unknown };
  return {
    chain: s.chain,
    ref: s.ref,
    market: s.market,
    fee_bps: s.fee_bps,
    direction: s.direction,
    state: s.state,
    phase: s.phase,
    taker: s.taker,
    xmr: s.xmr,
    amount: s.amount,
    deposit: s.deposit,
    depth: s.depth,
    opened_at: s.opened_at,
    next_deadline: s.next_deadline,
    outcome: s.outcome,
    needs_review: s.needs_review,
    actions: s.actions,
    extras: s.extras,
    // The daemon's additions (A13).
    ...({ mode: s.mode, instruction: x.instruction ?? null, frozen: x.frozen ?? null, parked: x.parked ?? [] } as object),
  };
}

function describeAction(a: RegistrationAction): string {
  const chain = a.chain === 'solana' ? 'Solana' : 'Ethereum';
  switch (a.action) {
    case 'register_maker':
      return `Register this maker on ${chain} with operator ${a.operator} and payout ${a.payout}.`;
    case 'set_operator':
      return `Replace the operator key on ${chain} with ${a.operator}.`;
    case 'set_payout':
      return `Send future ${chain} payouts to ${a.payout}.`;
    case 'set_eth_link':
      return a.eth_address === '' ? 'Remove the link from the Solana record to Ethereum. It takes effect after 7 days and stays on record.' : `Point the Solana record at the Ethereum address ${a.eth_address}. A change takes effect after 7 days and stays on record.`;
    case 'set_solana_link':
      return a.solana_owner === '' ? 'Remove the link from the Ethereum record to Solana. It takes effect after 7 days and stays on record.' : `Point the Ethereum record at the Solana key ${a.solana_owner}. A change takes effect after 7 days and stays on record.`;
    case 'set_paused':
      return `${a.paused ? 'Pause' : 'Resume'} this maker on ${chain} with the owner key.`;
  }
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
export function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const marketChain = (m: Market): ChainName => MARKET_CHAIN[m];
