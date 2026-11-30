/**
 * The application object: settings, wallets, the recovery vault, the swap engine, the registry
 * snapshot, large-swap orders and the inbox, wired together. React components read it through
 * `useSyncExternalStore`; nothing in here imports React, so the whole thing runs in unit tests
 * with a model-backed chain and scripted Monero nodes.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import type { Address, ChainName, Market } from '@xmrswap/protocol';
import { type DerivedKeys, ethSwapId } from '@xmrswap/core-wasm';
import { type ApprovalResponseSolana, type Message, PROGRAM_HASH, SESSION_BUDGET_LAMPORTS } from '@xmrswap/protocol';
import {
  EthereumClient,
  type KnownSwap,
  LinkMemory,
  type WalletKeyContext,
  type WatchInfo,
  unlockWalletSeed,
  walletKeySolanaRequest,
  type MakerProfile,
  type PlannedWave,
  type SignedSolApproval,
  SolanaClient,
  type SwapView,
  connectionTransport,
  contactKeys,
  fromBase64,
  hex,
  newSwapNonce,
  swapPda,
  unhex,
  keyBytes,
  legSettled,
  openFromMaker,
  sealToMaker,
  sendWithFallback,
  solApprovalFromResponse,
  solApprovalProblem,
  solanaMessageTransport,
  toBase64,
  torMessageTransport,
} from '@xmrswap/sdk';
import { capErrorText } from './caps.js';
import { type ServedRelease, fetchServedRelease } from './release.js';
import { UNAVAILABLE_TEXT, walletKeyUnavailable } from './walletkey.js';
import { type WatcherNote, registerWithWatcher, watcherEligible, watcherInfo } from './watcher.js';
import { Engine, type EngineState, type SwapNote, type Tracked } from './engine.js';
import { Guard, type GuardEnv } from './guard.js';
import { Inbox, type ReplyKey, type Thread } from './inbox.js';
import { type OfferRow, type RegistrySnapshot, type UpgradeStatus, marketOf, readRegistry } from './market.js';
import { FeeRefused, OpenRefused, type ProofResult, feeRefusal, checkFundedShare, ethereumSessionBudget, ethereumUpgradeStatus, makerHttp, openEthereum, openSolanaWave, solanaUpgradeStatus } from './open.js';
import { type Order, type OrderLeg, nextWave, orderProgress, planOrder, stalledMakers } from './orders.js';
import { type ChainPort, EthereumPort, type EthereumWallet, type MoneroPort, SolanaPort, type SolanaWallet, httpEthTransport, moneroPort, swapRefOf } from './ports.js';
import { type Safety, safetyOf } from './safety.js';
import { SealedStore } from './sealed.js';
import { type Settings, loadSettings, overriddenKeys, saveSettings, siteDefaults } from './settings.js';
import { type KV, local } from './storage.js';
import { Vault } from './vault.js';

export class Observable<T> {
  private listeners = new Set<() => void>();
  constructor(private value: T) {}
  get = (): T => this.value;
  set(v: T): void {
    this.value = v;
    for (const f of this.listeners) f();
  }
  update(f: (v: T) => T): void {
    this.set(f(this.value));
  }
  subscribe = (f: () => void): (() => void) => {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  };
}

export interface Wallets {
  solana: SolanaWallet | null;
  ethereum: EthereumWallet | null;
}

export interface RegistryState {
  snapshot: RegistrySnapshot | null;
  loading: boolean;
  error: string | null;
  /** Local time of the snapshot, ms. */
  at: number | null;
}

/** One leg to open: the offer, the size, and what Amendment 1 lets the taker name. */
export interface LegRequest {
  row: OfferRow;
  xmr: bigint;
  payout?: string;
  payoutTokenRent?: bigint;
  watcher?: string | null;
  /** The nonce reserved when the payout was written to the recovery file. */
  swapNonce?: Uint8Array;
  /** Selling: the protocol fee the user reviewed, in basis points; the take is refused on-chain above it. */
  maxFeeBps?: number;
}

/** The page's verdict on a payout address (SPEC 11.2). */
export interface PayoutVerdict {
  verdict: 'ok' | 'warn' | 'refuse';
  reason: string | null;
  /** USDC on Solana: the address has no token account yet; the claim creates it if the claiming key holds this much more. */
  tokenAccountMissing: boolean;
  tokenAccountRent: bigint;
}

/** The deployed program's executable hash against the build this page expects (SPEC 11.5). `unread` = could not be read. */
export type ProgramBuild = { status: 'match' | 'mismatch' | 'unpublished'; hash: string; published: string | null } | { status: 'unread'; hash: null; published: string | null };

export interface OpenResult {
  opened: (SwapView | null)[];
  errors: (string | null)[];
}

export interface AppDeps {
  kv: KV;
  /** Defaults shipped by the deployment (`config.json`). */
  deployment?: Partial<Settings>;
  guardEnv: GuardEnv;
  /** Test seams: stand-ins for the chain ports, Monero, the registry reader and the opener. */
  ports?: () => Partial<Record<ChainName, ChainPort>>;
  monero?: MoneroPort;
  readRegistry?: () => Promise<RegistrySnapshot>;
  openLegs?: (legs: LegRequest[], groups: number[][]) => Promise<OpenResult>;
  payoutCheck?: (row: OfferRow, payout: string) => Promise<PayoutVerdict>;
  watcherInfo?: (url: string) => Promise<WatchInfo>;
  registerWatcher?: (w: WatcherNote, s: SwapView, keys: DerivedKeys) => Promise<{ watching_until: number; sig: string; swap_ref: string }>;
  /** What the wallet-key message needs from the chain: the cluster's genesis hash and the wallet's swaps. */
  walletKeyChain?: (wallet: string) => Promise<{ genesisHash: string; swaps: KnownSwap[] }>;
  fetchRelease?: () => Promise<ServedRelease | null>;
  /** The host this page is served from (tests). Default: `location.hostname`. */
  host?: string;
  /** The reference a swap will have, from its taker and nonce (tests: jsdom cannot derive a Solana address). */
  swapRefFor?: (chain: ChainName, taker: string, swapNonce: Uint8Array) => Uint8Array;
  programBuild?: () => Promise<ProgramBuild>;
  upgrade?: () => Promise<{ solana: UpgradeStatus; ethereum: UpgradeStatus }>;
  makerProof?: (s: SwapView) => Promise<ProofResult>;
  proofTimeoutMs?: number;
}

export const PROGRAM_MISMATCH = 'The program deployed on-chain is not the build this page expects. The page and the chain disagree, so locking is disabled: funds sent to a program you cannot check could be lost. See the Status page.';
const UNKNOWN: UpgradeStatus = { frozen: null, authority: null };
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const ORDER_PREFIX = 'order.';
const approvalKey = (maker: string, taker: string): string => `xmrswap.approval.${maker}.${taker}`;

export class App {
  readonly settings: Observable<Settings>;
  readonly wallets = new Observable<Wallets>({ solana: null, ethereum: null });
  readonly registry = new Observable<RegistryState>({ snapshot: null, loading: false, error: null, at: null });
  readonly upgrade = new Observable<{ solana: UpgradeStatus; ethereum: UpgradeStatus }>({ solana: UNKNOWN, ethereum: UNKNOWN });
  readonly release = new Observable<{ loaded: boolean; record: ServedRelease | null }>({ loaded: false, record: null });
  readonly programBuild = new Observable<ProgramBuild | null>(null);
  readonly orders = new Observable<Order[]>([]);
  /** A wave is being opened for this order (a wallet prompt is up). */
  readonly orderBusy = new Observable<Record<string, string | null>>({});
  readonly vault: Vault;
  readonly engine: Engine;
  readonly guard: Guard;
  readonly sealed: SealedStore;
  readonly inbox: Inbox;
  readonly linkMemory: LinkMemory;

  private solanaClient: SolanaClient | null = null;
  private solanaClientFor = '';
  private ethereumClient: EthereumClient | null = null;
  private ethereumClientFor = '';
  private solPort: SolanaPort | null = null;
  private ethPort: EthereumPort | null = null;
  private unsub: (() => void)[] = [];
  private ticker: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: AppDeps) {
    this.settings = new Observable(loadSettings(deps.deployment));
    this.vault = new Vault(deps.kv, () => ({ programId: this.settings.get().programId, contract: this.settings.get().contract }));
    this.sealed = new SealedStore(deps.kv, () => (this.vault.hasSeed ? this.vault.requireSeed() : null));
    this.inbox = new Inbox(this.sealed);
    this.linkMemory = LinkMemory.from(local.get<string[]>('xmrswap.links', []));
    this.engine = new Engine({
      ports: () => this.ports(),
      monero: deps.monero ?? moneroPort(() => ({ nodes: this.settings.get().moneroNodes, ownNode: this.settings.get().ownNode, network: this.settings.get().moneroNetwork })),
      seed: () => (this.vault.hasSeed ? this.vault.requireSeed() : null),
      takers: () => this.takers(),
      network: () => this.settings.get().moneroNetwork,
      sweepMaxFee: () => (/^\d+$/.test(this.settings.get().sweepMaxFee) ? BigInt(this.settings.get().sweepMaxFee) : null),
      registerWatcher: (w, sw, keys, now) => (deps.registerWatcher ? deps.registerWatcher(w, sw, keys) : registerWithWatcher(w, sw, keys, sw.chain === 'solana' ? { programId: this.settings.get().programId } : { chainId: this.settings.get().ethereumChainId, contract: this.settings.get().contract }, now)),
      makerProof: (s) => (deps.makerProof ? deps.makerProof(s) : this.makerProof(s)),
      ...(deps.proofTimeoutMs !== undefined ? { proofTimeoutMs: deps.proofTimeoutMs } : {}),
    });
    this.guard = new Guard(deps.guardEnv);
  }

  // ------------------------------------------------------------------ lifecycle

  /** Restore what a reload keeps (the tab's seed, orders) and start following the chain at once (SPEC 8.5 item 9). */
  async start(): Promise<void> {
    await this.vault.init();
    await this.loadOrders();
    this.unsub.push(this.engine.subscribe(() => this.onEngine()));
    this.unsub.push(
      this.vault.subscribe(() => {
        this.noteWallets();
        void this.loadOrders();
        void this.engine.poll();
      }),
    );
    this.engine.start(this.settings.get().pollMs);
    this.ticker = setInterval(() => this.guard.update(this.engine.getState(), this.safety()), 1000);
    void this.refreshRegistry();
    void this.refreshUpgrade();
  }

  stop(): void {
    this.engine.stop();
    if (this.ticker) clearInterval(this.ticker);
    for (const u of this.unsub) u();
    this.unsub = [];
    this.guard.dispose();
  }

  private onEngine(): void {
    this.guard.update(this.engine.getState(), this.safety());
    void this.runOrders();
  }

  safety(): Safety {
    return safetyOf(this.engine.getState(), this.vault.getState().backedUp);
  }

  // ------------------------------------------------------------------ settings, clients, ports

  /** The site's own values (built-in defaults plus the served `config.json`): what a key falls back to when not overridden here. */
  siteSettings(): Settings {
    return siteDefaults(this.deps.deployment);
  }
  /** The settings this browser overrides locally. */
  overridden(): (keyof Settings)[] {
    return overriddenKeys(this.settings.get(), this.siteSettings());
  }

  setSettings(patch: Partial<Settings>): void {
    this.applySettings({ ...this.settings.get(), ...patch });
  }
  /** Drop local overrides (all of them, or the named keys) so the site's values apply again. */
  resetSettings(keys?: (keyof Settings)[]): void {
    const base = this.siteSettings();
    const next = { ...this.settings.get() } as Record<string, unknown>;
    for (const k of keys ?? (Object.keys(base) as (keyof Settings)[])) next[k] = base[k];
    this.applySettings(next as unknown as Settings);
  }
  private applySettings(next: Settings): void {
    // Only what differs from the site's values is stored, so an updated bundle config still reaches this browser.
    saveSettings(next, this.siteSettings());
    this.settings.set(next);
    this.engine.start(next.pollMs);
    void this.refreshRegistry();
    void this.refreshUpgrade();
  }

  solana(): SolanaClient | null {
    const s = this.settings.get();
    if (!s.solanaRpc || !s.programId) return null;
    const key = `${s.solanaRpc}|${s.programId}`;
    if (this.solanaClientFor !== key) {
      // Polling only: it is also the catch-up path, and it works on endpoints without WebSocket.
      const transport = connectionTransport(new Connection(s.solanaRpc, 'confirmed'), { subscriptions: false });
      this.solanaClient = new SolanaClient({ transport, programId: s.programId, subscriptions: false });
      this.solanaClientFor = key;
      this.solPort = null;
      const made = this.solanaClient;
      // USDC instructions need the mint the program was initialised with.
      void Promise.resolve()
        .then(() => made.getConfig())
        .then((c) => {
          if (c && this.solanaClient === made) {
            this.solanaClient = made.withUsdcMint(c.usdcMint);
            this.solPort = null;
          }
        })
        .catch(() => undefined);
    }
    return this.solanaClient;
  }

  ethereum(): EthereumClient | null {
    const s = this.settings.get();
    if (!s.ethereumRpc || !/^0x[0-9a-fA-F]{40}$/.test(s.contract)) return null;
    const key = `${s.ethereumRpc}|${s.contract}|${s.ethereumChainId}`;
    if (this.ethereumClientFor !== key) {
      // The chain id is pinned from the served config (the release's deployment), never taken from the endpoint:
      // the SDK signs session-key transactions only for it, with its per-call gas caps and its fee cap.
      this.ethereumClient = new EthereumClient({ transport: httpEthTransport(s.ethereumRpc), contract: s.contract as Address, chainId: s.ethereumChainId });
      this.ethereumClientFor = key;
      this.ethPort = null;
    }
    return this.ethereumClient;
  }

  solanaPort(): SolanaPort | null {
    const c = this.solana();
    if (!c) return null;
    if (!this.solPort || this.solPort.client !== c) this.solPort = new SolanaPort(c, () => this.wallets.get().solana, Math.min(1000, this.settings.get().pollMs));
    return this.solPort;
  }
  ethereumPort(): EthereumPort | null {
    const c = this.ethereum();
    if (!c) return null;
    this.ethPort ??= new EthereumPort(c, () => this.wallets.get().ethereum);
    return this.ethPort;
  }

  private ports(): Partial<Record<ChainName, ChainPort>> {
    if (this.deps.ports) return this.deps.ports();
    const out: Partial<Record<ChainName, ChainPort>> = {};
    const sol = this.solanaPort();
    const eth = this.ethereumPort();
    if (sol) out.solana = sol;
    if (eth) out.ethereum = eth;
    return out;
  }

  /** Addresses whose swaps to follow: the connected wallets and every wallet this recovery file has opened swaps with. */
  private takers(): Partial<Record<ChainName, string[]>> {
    const w = this.wallets.get();
    const known = this.vault.wallets();
    return {
      solana: [...new Set([...(w.solana ? [w.solana.address] : []), ...known.solana])],
      ethereum: [...new Set([...(w.ethereum ? [w.ethereum.address] : []), ...known.ethereum])],
    };
  }

  setWallet(chain: 'solana', w: SolanaWallet | null): void;
  setWallet(chain: 'ethereum', w: EthereumWallet | null): void;
  setWallet(chain: ChainName, w: SolanaWallet | EthereumWallet | null): void {
    const cur = this.wallets.get();
    const sameFeatures = chain !== 'solana' || typeof (cur.solana as SolanaWallet | null)?.signMessage === typeof (w as SolanaWallet | null)?.signMessage;
    if (sameFeatures && (cur[chain]?.address ?? null) === (w?.address ?? null) && (cur[chain] === null) === (w === null)) {
      // Same account: keep the newest signer object without waking every subscriber.
      (cur as unknown as Record<string, unknown>)[chain] = w;
      return;
    }
    this.wallets.set({ ...cur, [chain]: w });
    this.noteWallets();
    void this.engine.poll();
  }

  /**
   * Record the connected wallets in the recovery file's wallet list, so a file downloaded now
   * tells a restored browser which addresses to look up before any wallet is connected.
   */
  private noteWallets(): void {
    const w = this.wallets.get();
    if (w.solana) this.vault.noteWallet('solana', w.solana.address);
    if (w.ethereum) this.vault.noteWallet('ethereum', w.ethereum.address);
  }

  // ------------------------------------------------------------------ registry and upgrade status

  async refreshRegistry(): Promise<void> {
    const sol = this.deps.readRegistry ? null : this.solana();
    if (!this.deps.readRegistry && !sol) {
      this.registry.set({ snapshot: null, loading: false, error: null, at: null });
      return;
    }
    this.registry.update((r) => ({ ...r, loading: true }));
    try {
      const snapshot = this.deps.readRegistry ? await this.deps.readRegistry() : await readRegistry(sol!, this.ethereum(), this.settings.get(), this.linkMemory);
      local.set('xmrswap.links', this.linkMemory.toJSON());
      this.registry.set({ snapshot, loading: false, error: null, at: Date.now() });
    } catch (e) {
      this.registry.update((r) => ({ ...r, loading: false, error: message(e) }));
    }
  }

  /** The served release record and the deployed program's hash against the expected build. */
  async refreshRelease(): Promise<void> {
    const record = await (this.deps.fetchRelease ? this.deps.fetchRelease() : fetchServedRelease()).catch(() => null);
    this.release.set({ loaded: true, record });
    try {
      if (this.deps.programBuild) this.programBuild.set(await this.deps.programBuild());
      else {
        const sol = this.solana();
        this.programBuild.set(sol ? await sol.programBuild() : null);
      }
    } catch {
      this.programBuild.set({ status: 'unread', hash: null, published: PROGRAM_HASH });
    }
  }

  async refreshUpgrade(): Promise<void> {
    void this.refreshRelease();
    if (this.deps.upgrade) {
      this.upgrade.set(await this.deps.upgrade());
      return;
    }
    const sol = this.solana();
    const eth = this.ethereum();
    this.upgrade.set({ solana: sol ? await solanaUpgradeStatus(sol) : UNKNOWN, ethereum: eth ? await ethereumUpgradeStatus(eth) : UNKNOWN });
  }

  // ------------------------------------------------------------------ opening swaps

  /** The one gate every lock passes: the backup exists and the user ticked the confirmation (SPEC 8.5 items 1 and 2). */
  private assertMayLock(acknowledged: boolean): Uint8Array {
    if (!this.vault.getState().backedUp) throw new OpenRefused('Save your recovery file first. Without it a closed tab or a lost browser means your funds cannot be refunded or collected.');
    if (!acknowledged) throw new OpenRefused('Tick the box to confirm you will keep this tab open. If you close it before it says Safe to close you can lose your funds.');
    return this.vault.requireSeed();
  }

  private async openLegs(legs: LegRequest[], groups: number[][], slippageBps: number): Promise<OpenResult> {
    if (this.deps.openLegs) return this.deps.openLegs(legs, groups);
    const seed = this.vault.requireSeed();
    const w = this.wallets.get();
    if (legs.every((l) => l.row.chain === 'solana')) {
      const port = this.solanaPort();
      if (!port || !w.solana) throw new OpenRefused('Connect your Solana wallet to lock.');
      return openSolanaWave(port, w.solana.address, seed, legs, groups, slippageBps, (maker) => this.approvalFor(maker, w.solana!.address));
    }
    // Ethereum: one transaction per leg.
    const port = this.ethereumPort();
    if (!port || !w.ethereum) throw new OpenRefused('Connect your Ethereum wallet to lock.');
    const opened: (SwapView | null)[] = [];
    const errors: (string | null)[] = [];
    for (const leg of legs) {
      try {
        opened.push(await openEthereum(port, w.ethereum.address, seed, leg.row, leg.xmr, slippageBps, this.settings.get(), { ...(leg.payout ? { payout: leg.payout } : {}), ...(leg.watcher ? { watcher: leg.watcher } : {}), ...(leg.swapNonce ? { swapNonce: leg.swapNonce } : {}), ...(leg.maxFeeBps !== undefined ? { maxFeeBps: leg.maxFeeBps } : {}) }));
        errors.push(null);
      } catch (e) {
        // A single swap refused for the fee: the caller shows the new fee and asks again.
        if (legs.length === 1 && e instanceof FeeRefused) throw e;
        opened.push(null);
        errors.push(message(e));
      }
    }
    return { opened, errors };
  }

  /** The host name this page is served from, as the address bar shows it. */
  get host(): string {
    return this.deps.host ?? (typeof location !== 'undefined' ? location.hostname : '');
  }

  private reservation: { key: string; nonce: Uint8Array; ref: Uint8Array } | null = null;
  /**
   * Selling XMR to a fresh payout address: fix the swap's nonce now, so its reference is known,
   * and write the payout into the recovery file before the take. The file is then out of date
   * until it is downloaded and confirmed again, which keeps the take disabled like any other
   * unsaved backup. `null` (or the taking wallet itself) withdraws a note made for a swap that
   * was not opened.
   */
  reservePayout(row: OfferRow, payout: string | null): void {
    const taker = this.wallets.get()[row.chain]?.address ?? null;
    const same = (x: string, y: string): boolean => (row.chain === 'ethereum' ? x.toLowerCase() === y.toLowerCase() : x === y);
    if (!payout || !taker || !this.vault.hasSeed || row.direction !== 1 || same(payout, taker)) {
      if (this.reservation) this.vault.dropPayout(this.reservation.ref);
      this.reservation = null;
      return;
    }
    const key = `${row.id}|${taker}`;
    if (this.reservation?.key !== key) {
      if (this.reservation) this.vault.dropPayout(this.reservation.ref);
      const nonce = newSwapNonce();
      const ref = this.deps.swapRefFor ? this.deps.swapRefFor(row.chain, taker, nonce) : row.chain === 'solana' ? Uint8Array.from(swapPda(this.settings.get().programId, taker, nonce).toBytes()) : ethSwapId(unhex(taker), nonce);
      this.reservation = { key, nonce, ref };
    }
    this.vault.notePayout(row.chain, this.reservation.ref, payout, taker);
  }

  /**
   * Open one swap. `acknowledged` is the checkbox of the confirmation screen. Selling XMR, `payout`
   * names where the proceeds go (default: the taking wallet); buying, `watcher` names a watcher the
   * user chose. Returns the swap's reference.
   */
  async openSwap(a: { row: OfferRow; xmr: bigint; destination: string; acknowledged: boolean; slippageBps?: number; payout?: string; payoutTokenRent?: bigint; watcher?: WatcherNote; maxFeeBps?: number }): Promise<string> {
    // The payout is in the recovery file before the take: a note made only now leaves the file unsaved, and the gate below refuses.
    if (a.row.direction === 1) this.reservePayout(a.row, a.payout ?? null);
    this.assertMayLock(a.acknowledged);
    if (this.programBuild.get()?.status === 'mismatch') throw new OpenRefused(PROGRAM_MISMATCH);
    if (a.watcher && a.row.freezeWindow === 0) throw new OpenRefused('This offer accepts no watcher. Nothing was locked.');
    const leg: LegRequest = { row: a.row, xmr: a.xmr, ...(a.row.direction === 1 && a.payout ? { payout: a.payout } : {}), ...(a.payoutTokenRent ? { payoutTokenRent: a.payoutTokenRent } : {}), ...(a.row.direction === 0 && a.watcher ? { watcher: a.watcher.address } : {}), ...(a.row.direction === 1 && this.reservation ? { swapNonce: this.reservation.nonce } : {}), ...(a.row.direction === 1 && a.maxFeeBps !== undefined ? { maxFeeBps: a.maxFeeBps } : {}) };
    // Selling, the taker pays the protocol fee: the fee reviewed is its limit, and a take without one is never built.
    if (a.row.direction === 1 && a.maxFeeBps === undefined) throw new OpenRefused('The protocol fee could not be read from the chain, so what you would receive is not known. Nothing was sent.');
    let r: OpenResult;
    try {
      r = await this.openLegs([leg], [[0]], a.slippageBps ?? 0);
    } catch (e) {
      // The fee moved: never retried silently. The offers and the fee are read again so the page can show the new figures.
      const fee = feeRefusal(e, a.row.direction, { maxFeeBps: a.maxFeeBps ?? null });
      if (fee) {
        await this.refreshRegistry();
        throw fee;
      }
      const cap = capErrorText(e, this.registry.get().snapshot?.caps[a.row.market], a.row.market, a.row.direction);
      throw cap ? new OpenRefused(cap) : e;
    }
    const view = r.opened[0];
    if (!view) throw new OpenRefused(r.errors[0] ?? 'The swap did not open. Nothing was locked.');
    this.adopt(view, { market: a.row.market, destination: a.destination, ...(view.payoutAddress && view.payoutAddress !== view.taker ? { payout: view.payoutAddress } : {}), ...(a.watcher && view.watcherAddress ? { watcher: { url: a.watcher.url, solana: a.watcher.solana, address: a.watcher.address } } : {}) });
    // The nonce is spent: the note stays in the file with the swap.
    this.reservation = null;
    void this.refreshRegistry();
    return swapRefOf(view);
  }

  /** Check a payout address before a take: refuse what would strand the proceeds, warn where they would follow another program's rules. */
  async checkPayout(row: OfferRow, payout: string): Promise<PayoutVerdict> {
    if (this.deps.payoutCheck) return this.deps.payoutCheck(row, payout);
    if (row.chain === 'solana') {
      const sol = this.solana();
      if (!sol || !('offer' in row.source)) throw new Error('The Solana RPC is not configured.');
      try {
        new PublicKey(payout);
      } catch {
        return { verdict: 'refuse', reason: 'invalid-address', tokenAccountMissing: false, tokenAccountRent: 0n };
      }
      const c = await sol.payoutProblem(payout, row.source.offer.asset);
      return { verdict: c.verdict, reason: c.reason, tokenAccountMissing: c.tokenAccountMissing, tokenAccountRent: c.tokenAccountRent };
    }
    const eth = this.ethereum();
    if (!eth) throw new Error('The Ethereum RPC is not configured.');
    if (!/^0x[0-9a-fA-F]{40}$/.test(payout)) return { verdict: 'refuse', reason: 'invalid-address', tokenAccountMissing: false, tokenAccountRent: 0n };
    const c = await eth.payoutProblem(payout as Address);
    return { verdict: c.verdict, reason: c.reason ?? null, tokenAccountMissing: false, tokenAccountRent: 0n };
  }

  /** Ask a watcher who it is. With a pinned key in Settings, a watcher that answers with another key is refused. */
  async watcherFor(url: string): Promise<WatchInfo> {
    const info = await (this.deps.watcherInfo ? this.deps.watcherInfo(url) : watcherInfo(url));
    const s = this.settings.get();
    if (url === s.watcherUrl && s.watcherKey && info.solana !== s.watcherKey) throw new Error(`This watcher answers with the key ${info.solana}, not the one you pinned in Settings (${s.watcherKey}). It was not used.`);
    return info;
  }

  /**
   * Unlock the wallet-derived key (SPEC 11.3): the connected Solana wallet signs the fixed
   * message (twice for a wallet with no swaps, to prove it signs deterministically; once for a
   * returning wallet, proved against the swaps it has on-chain). The signature goes to the core
   * and is dropped. Throws with the SDK's code when the wallet cannot be used this way.
   */
  async unlockWalletKey(): Promise<{ provedBy: 'two-signatures' | 'swap-commitments'; swapsChecked: number }> {
    const s = this.settings.get();
    const w = this.wallets.get().solana;
    const why = walletKeyUnavailable(s.walletKeySite, w);
    if (why) throw new Error(UNAVAILABLE_TEXT[why]);
    const wallet = w!;
    let chain: { genesisHash: string; swaps: KnownSwap[] };
    if (this.deps.walletKeyChain) chain = await this.deps.walletKeyChain(wallet.address);
    else {
      const sol = this.solana();
      if (!sol) throw new Error('Set a Solana RPC first: the message names the cluster and the program.');
      chain = { genesisHash: await sol.transport.getGenesisHash(), swaps: (await sol.listSwapsByTaker(wallet.address)).map((v) => ({ swapNonce: v.swapNonce, takerSpendPub: v.takerSpendPub })) };
    }
    const context: WalletKeyContext = { chain: 'solana', wallet: wallet.address, genesisHash: chain.genesisHash, programId: s.programId, site: s.walletKeySite };
    const u = await unlockWalletSeed(context, () => wallet.signMessage!(walletKeySolanaRequest(context).bytes), chain.swaps);
    this.vault.adoptWalletSeed(u.seed, context);
    return { provedBy: u.provedBy, swapsChecked: u.swapsChecked };
  }

  /**
   * What the lock sends along to fund the session key, and the network fee of the lock itself, in
   * the chain's native unit. Shown before locking; whatever the session key does not spend is
   * swept back to the taker.
   */
  async sessionFunding(chain: ChainName, approval = false, payoutTokenRent = 0n): Promise<{ budget: bigint; fee: bigint | null } | null> {
    try {
      if (chain === 'solana') {
        const sol = this.solana();
        if (!sol) return null;
        return { budget: (await sol.transport.getMinimumBalanceForRentExemption(0)) + SESSION_BUDGET_LAMPORTS + payoutTokenRent, fee: approval ? 10_000n : 5_000n };
      }
      const eth = this.ethereum();
      return eth ? { budget: await ethereumSessionBudget(eth), fee: null } : null;
    } catch {
      return null;
    }
  }

  private adopt(view: SwapView, note: SwapNote): void {
    this.vault.noteWallet(view.chain, view.taker);
    this.engine.adopt(view, note);
  }

  // ------------------------------------------------------------------ advance approvals (SPEC 3.8, 6.1)

  approvalFor(makerPda: string, taker: string): SignedSolApproval | undefined {
    const j = local.get<{ message: string; signature: string; operatorPub: string } | null>(approvalKey(makerPda, taker), null);
    return j ? { message: fromBase64(j.message), signature: fromBase64(j.signature), operatorPub: fromBase64(j.operatorPub) } : undefined;
  }

  /** Whether a stored advance approval would be accepted for this lock right now. */
  async approvalUsable(row: OfferRow, xmr: bigint): Promise<boolean> {
    const sol = this.solana();
    const w = this.wallets.get().solana;
    if (!sol || !w || !('offer' in row.source)) return false;
    const a = this.approvalFor(row.maker.pda, w.address);
    if (!a) return false;
    const cfg = await sol.getConfig();
    if (!cfg) return false;
    const bind = { clusterTag: cfg.clusterTag, programId: keyBytes(sol.programId), maker: keyBytes(row.maker.pda), taker: keyBytes(w.address), operator: keyBytes(row.maker.solana.operator) };
    return solApprovalProblem(a, bind, { asset: row.source.offer.asset, direction: row.direction, xmr, now: await sol.chainTime(), approvalEpoch: row.maker.solana.approvalEpoch }) === null;
  }

  /** Ask a maker for an advance approval. Over Tor the answer is immediate; on-chain it arrives later (`collectApproval`). */
  async requestApproval(maker: MakerProfile, note?: string): Promise<'granted' | 'refused' | 'sent'> {
    const sol = this.solana();
    const port = this.solanaPort();
    const w = this.wallets.get().solana;
    if (!sol || !port || !w) throw new Error('Connect your Solana wallet first: the approval is issued for its address.');
    const own = contactKeys(this.vault.requireSeed(), maker.pda);
    const request: Message = { t: 'approval_request', chain: 'solana', taker: w.address, reply_to: w.address, ...(note ? { note } : {}) };
    const http = makerHttp(maker, this.settings.get());
    const transports = [...(http ? [torMessageTransport(http)] : []), solanaMessageTransport((env) => port.sendWithWallet([sol.program.postMessage(w.address, maker.pda, env, null)]))];
    const sent = await sendWithFallback(transports, (t) => sealToMaker({ message: request, ownEncSecret: own.encSecret, maker: maker.solana, transport: t.kind }));
    if (!sent.reply) return 'sent';
    return (await this.acceptApproval(maker, sent.reply, w.address)) ? 'granted' : 'refused';
  }

  private async acceptApproval(maker: MakerProfile, envelope: Uint8Array, taker: string): Promise<boolean> {
    const sol = this.solana()!;
    const own = contactKeys(this.vault.requireSeed(), maker.pda);
    const now = await sol.chainTime();
    const m = openFromMaker({ envelope, ownEncSecret: own.encSecret, maker: maker.solana, operatorPub: keyBytes(maker.solana.operator), now }).message;
    if (m.t !== 'approval_response' || !('ok' in m) || !m.ok) return false;
    const cfg = await sol.getConfig();
    if (!cfg) return false;
    const a = solApprovalFromResponse(m as ApprovalResponseSolana, { clusterTag: cfg.clusterTag, programId: keyBytes(sol.programId), maker: keyBytes(maker.pda), taker: keyBytes(taker), operator: keyBytes(maker.solana.operator) });
    local.set(approvalKey(maker.pda, taker), { message: toBase64(a.message), signature: toBase64(a.signature), operatorPub: toBase64(a.operatorPub) });
    return true;
  }

  /** Look for an approval response that was posted on-chain to the taker's address. */
  async collectApproval(maker: MakerProfile): Promise<boolean> {
    const sol = this.solana();
    const w = this.wallets.get().solana;
    if (!sol || !w) return false;
    for (const msg of (await sol.listMessages(w.address)).reverse()) {
      try {
        if (await this.acceptApproval(maker, msg.payload, w.address)) return true;
      } catch {
        // Not for this key, or not from this maker.
      }
    }
    return false;
  }

  // ------------------------------------------------------------------ inbox

  private replyKeys(maker: MakerProfile): ReplyKey[] {
    const keys: ReplyKey[] = [];
    if (this.vault.hasSeed) keys.push(contactKeys(this.vault.requireSeed(), maker.pda));
    for (const t of this.engine.getState().swaps) if (t.view && t.keys && t.view.maker === maker.pda) keys.push({ encSecret: t.keys.encSecret, encPub: t.keys.encPub, swapRef: t.view.swapRef, swap: t.ref });
    return keys;
  }

  async sendMessage(maker: MakerProfile, text: string, about?: Tracked, action?: 'release_deposit'): Promise<{ via: string; thread: Thread }> {
    const sol = this.solana();
    const port = this.solanaPort();
    const w = this.wallets.get().solana;
    return this.inbox.send({
      makerPda: maker.pda,
      maker: maker.solana,
      text,
      ...(w ? { replyTo: w.address } : {}),
      ...(action ? { action } : {}),
      ...(about?.view && about.keys ? { swap: { ref: about.ref, swapRef: about.view.swapRef, encSecret: about.keys.encSecret } } : {}),
      http: makerHttp(maker, this.settings.get()),
      postOnChain: sol && port && w ? (env) => port.sendWithWallet([sol.program.postMessage(w.address, maker.pda, env, about?.view && about.chain === 'solana' ? about.ref : null)]) : null,
      seed: this.vault.requireSeed(),
      now: sol ? await sol.chainTime() : 0n,
    });
  }

  async refreshThread(maker: MakerProfile): Promise<Thread> {
    const sol = this.solana();
    return this.inbox.refresh({ makerPda: maker.pda, maker: maker.solana, keys: this.replyKeys(maker), http: makerHttp(maker, this.settings.get()), solana: sol, taker: this.wallets.get().solana?.address ?? null, now: sol ? await sol.chainTime() : 0n });
  }

  private async makerProof(s: SwapView): Promise<ProofResult> {
    const find = () => this.registry.get().snapshot?.makers.find((m) => m.ethereum?.address.toLowerCase() === s.maker.toLowerCase());
    let maker = find();
    if (!maker) {
      // The snapshot may predate this maker's Ethereum record (or an Ethereum RPC hiccup hid it): read the registry again.
      await this.refreshRegistry();
      maker = find();
    }
    if (!maker) return { retry: 'This maker\'s registry record could not be read, so its proof endpoint is unknown' };
    return checkFundedShare(s, makerHttp(maker, this.settings.get()));
  }

  // ------------------------------------------------------------------ large-swap orders

  private async loadOrders(): Promise<void> {
    if (!this.vault.hasSeed) return;
    const out: Order[] = [];
    for (const name of await this.sealed.names(ORDER_PREFIX)) {
      const o = await this.sealed.get<Order>(name);
      if (o) out.push(o);
    }
    this.orders.set(out.sort((a, b) => b.createdAt - a.createdAt));
  }

  private async saveOrder(o: Order): Promise<void> {
    this.orders.update((list) => [o, ...list.filter((x) => x.id !== o.id)].sort((a, b) => b.createdAt - a.createdAt));
    await this.sealed.put(ORDER_PREFIX + o.id, o);
  }

  order(id: string): Order | undefined {
    return this.orders.get().find((o) => o.id === id);
  }

  private legStateOf = (ref: string) => this.engine.get(ref)?.leg;

  /** Start an order: the user approved the plan and ticked the confirmation. Opens the first wave. */
  async startOrder(o: Order, wave: PlannedWave, acknowledged: boolean): Promise<void> {
    this.assertMayLock(acknowledged);
    await this.saveOrder(o);
    await this.openWave(o.id, wave);
  }

  async stopOrder(id: string): Promise<void> {
    const o = this.order(id);
    if (o) await this.saveOrder({ ...o, stopped: true });
  }

  /** Open one wave of an order: batched lock transactions, one wallet prompt each. */
  async openWave(id: string, wave: PlannedWave): Promise<void> {
    const o = this.order(id);
    const rows = this.registry.get().snapshot?.rows ?? [];
    if (!o || this.orderBusy.get()[id]) return;
    this.orderBusy.update((b) => ({ ...b, [id]: 'Approve the lock in your wallet' }));
    try {
      // A leg names the order's watcher under the same rule as a single swap: the offer allows a pause and a pause adds time.
      const legs: LegRequest[] = wave.legs.map((l) => {
        const row = rows.find((r) => r.id === l.offerId)!;
        return { row, xmr: l.xmr, ...(o.watcher && row && watcherEligible(row, l.depth) ? { watcher: o.watcher.address } : {}) };
      });
      if (legs.some((l) => !l.row)) throw new OpenRefused('An offer in this wave is gone. The plan was refreshed; nothing was locked.');
      const waveNo = o.legs.reduce((m, l) => Math.max(m, l.wave), 0) + 1;
      const r = await this.openLegs(legs, wave.transactions, 0);
      const added: OrderLeg[] = wave.legs.map((l, i) => ({ offerId: l.offerId, makerPda: l.makerId, xmr: l.xmr.toString(), pay: l.pay.toString(), price: l.price.toString(), depth: l.depth, wave: waveNo, ref: r.opened[i] ? swapRefOf(r.opened[i]!) : null, ...(r.errors[i] ? { error: r.errors[i]! } : {}) }));
      r.opened.forEach((v) => v && this.adopt(v, { market: o.market, destination: o.destination, orderId: o.id, ...(o.watcher && v.watcherAddress ? { watcher: { url: o.watcher.url, solana: o.watcher.solana, address: o.watcher.address } } : {}) }));
      await this.saveOrder({ ...this.order(id)!, legs: [...this.order(id)!.legs, ...added] });
      this.orderBusy.update((b) => ({ ...b, [id]: null }));
    } catch (e) {
      this.orderBusy.update((b) => ({ ...b, [id]: null }));
      throw e;
    }
  }

  /** The wave that would open next for an order, against the current registry snapshot. */
  nextWaveOf(o: Order): PlannedWave | null {
    const rows = this.registry.get().snapshot?.rows ?? [];
    const now = this.engine.getState().clock[rows.find((r) => r.market === o.market)?.chain ?? 'solana']?.chain;
    return now === undefined ? null : nextWave(o, rows, this.legStateOf, now, this.registry.get().snapshot?.caps[o.market]);
  }

  /** Whether what keeps an order's remainder from being placed is the protocol's beta cap rather than the makers. */
  capLimited(o: Order): boolean {
    const snap = this.registry.get().snapshot;
    const caps = snap?.caps[o.market];
    if (!snap || !caps) return false;
    const p = orderProgress(o, this.legStateOf, 0n, null);
    if (p.remainder <= 0n) return false;
    return planOrder(o, snap.rows, p.remainder, p.room > 0n ? p.room : p.remainder, new Set(), caps).capReached;
  }

  private orderPass = false;
  private lastRegistryForOrders = 0;
  /**
   * Keep orders moving: a maker whose leg ended in a refund is left out, and when legs settle the
   * remainder is re-planned and the next wave opened within the in-flight cap.
   */
  async runOrders(): Promise<void> {
    if (this.orderPass || !this.vault.hasSeed) return;
    this.orderPass = true;
    try {
      for (const o0 of this.orders.get()) {
        let o = o0;
        const stalled = stalledMakers(o, this.legStateOf).filter((m) => !o.excluded.includes(m));
        if (stalled.length > 0) {
          o = { ...o, excluded: [...o.excluded, ...stalled] };
          await this.saveOrder(o);
        }
        if (o.stopped || this.orderBusy.get()[o.id]) continue;
        const live = o.legs.filter((l) => l.ref !== null);
        const settledNow = live.filter((l) => legSettled(this.legStateOf(l.ref!) ?? 'locked')).length;
        // Only act on a change: a leg settled since the last wave was opened.
        const mark = `${settledNow}/${o.legs.length}/${o.excluded.length}`;
        if (local.get<string>(`xmrswap.ordermark.${o.id}`, '') === mark || live.length === 0) continue;
        if (Date.now() - this.lastRegistryForOrders > 5000) {
          this.lastRegistryForOrders = Date.now();
          await this.refreshRegistry();
        }
        const wave = this.nextWaveOf(o);
        local.set(`xmrswap.ordermark.${o.id}`, mark);
        if (!wave) continue;
        try {
          await this.openWave(o.id, wave);
        } catch {
          // The wallet refused or the offers moved: the board shows "Open next wave" for a manual retry.
        }
      }
    } finally {
      this.orderPass = false;
    }
  }
}

export type { EngineState, Market };
export { hex };
