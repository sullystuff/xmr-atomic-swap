/**
 * The read-only bridge probe. Bridge accounts here are encoded FROM THE IDL's account layouts
 * (discriminator and field order read from vendor/wxmr_bridge.json), not captured from chain:
 * the adapter has never been run against the live bridge.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import {
  BPF_UPGRADEABLE_LOADER_ID, BRIDGE_PROGRAM_ID, JupiterClient, type ProbeCheck, type RpcAccount, type SolanaRpc, TOKEN_PROGRAM_ID, USDC_MINT, WXMR_MINT, WxmrBridgeAdapter,
  associatedTokenAddress, bridgePdas, guardAdapter, idlAccount, idlEnum, parseRebalanceSettings,
} from '../src/index.js';
import { AUTHORITY, FakeChain, UPGRADE_AUTHORITY, WALLET, enc, reserveReport } from './bridge-helpers.js';
import { ALLOW, FixtureHttp, SOL_ADDR, XMR_ADDR_2, prices } from './helpers.js';

const NOW = 1_800_000_000;
const P = bridgePdas();
const PROGRAM = BRIDGE_PROGRAM_ID.toBase58();

/** Borsh-encodes an account exactly as the IDL lays it out. */
function fromIdl(name: string, values: Record<string, unknown>): RpcAccount {
  const { discriminator, fields } = idlAccount(name);
  const parts: Buffer[] = [discriminator];
  for (const f of fields) {
    const v = values[f.name];
    if (v === undefined) throw new Error(`${name}.${f.name} has no value`);
    const b = (n: number) => Buffer.alloc(n);
    switch (f.type) {
      case 'pubkey': parts.push(new PublicKey(v as string).toBuffer()); break;
      case 'u64': { const x = b(8); x.writeBigUInt64LE(v as bigint); parts.push(x); break; }
      case 'i64': { const x = b(8); x.writeBigInt64LE(BigInt(v as number)); parts.push(x); break; }
      case 'u16': { const x = b(2); x.writeUInt16LE(v as number); parts.push(x); break; }
      case 'u8': parts.push(Buffer.from([v as number])); break;
      case 'bool': parts.push(Buffer.from([v ? 1 : 0])); break;
      case 'enum': parts.push(Buffer.from([v as number])); break;
      case 'bytes32': parts.push(v as Buffer); break;
      case 'string': case 'bytes': { const data = Buffer.from(v as string | Buffer); const x = b(4); x.writeUInt32LE(data.length); parts.push(x, data); break; }
    }
  }
  return { owner: PROGRAM, data: new Uint8Array(Buffer.concat(parts)), lamports: 1_000_000n };
}

/** SPL Token mint (82 bytes). Not a bridge account, so not in the IDL; written from the token program's layout. */
function mintAccount(o: { authority: PublicKey | null; supply: bigint; decimals: number; owner?: PublicKey }): RpcAccount {
  const d = Buffer.alloc(82);
  if (o.authority) { d.writeUInt32LE(1, 0); o.authority.toBuffer().copy(d, 4); }
  d.writeBigUInt64LE(o.supply, 36);
  d[44] = o.decimals;
  d[45] = 1;
  return { owner: (o.owner ?? TOKEN_PROGRAM_ID).toBase58(), data: new Uint8Array(d), lamports: 1n };
}

const RESERVE_ID = (NOW - 6 * 3600) * 1000; // six hours old
const status = (name: string, variant: string) => idlEnum(name).indexOf(variant);

/** A bridge in the state the adapter expects, every bridge account encoded from the IDL. */
function healthyChain() {
  const chain = new FakeChain();
  chain.accounts.clear();
  const set = (k: PublicKey | string, a: RpcAccount) => chain.accounts.set(typeof k === 'string' ? k : k.toBase58(), a);
  set(BRIDGE_PROGRAM_ID, { owner: BPF_UPGRADEABLE_LOADER_ID.toBase58(), data: new Uint8Array(36), lamports: 1n });
  set(P.programData(), enc.programData(UPGRADE_AUTHORITY));
  set(P.config(), fromIdl('BridgeConfig', { authority: AUTHORITY.toBase58(), wxmr_mint: WXMR_MINT.toBase58(), total_deposits: 5_000_000_000_000_000n, total_withdrawals: 4_200_000_000_000_000n, bump: 254, fee_bps: 10 }));
  set(WXMR_MINT, mintAccount({ authority: P.config(), supply: 800_000_000_000_000n, decimals: 12 }));
  set(P.feeTreasury(), enc.token(WXMR_MINT, P.config(), 3_000_000_000_000n));

  const payload = { format: 'wxmr-heartbeat-v1', observedAt: NOW - 95, moneroHeight: 3_500_000, balanceAtomic: '900000000000000', unlockedAtomic: '850000000000000', targetAtomic: '0', unlocks: [], deposits: [], latestReserve: { account: P.audit(BigInt(RESERVE_ID)).toBase58(), id: RESERVE_ID } };
  const gz = gzipSync(Buffer.from(JSON.stringify(payload)));
  set(P.heartbeat(), fromIdl('Heartbeat', { generation: 12n, updated_at: NOW - 80, page_count: 1, digest: createHash('sha256').update(gz).digest() }));
  set(P.heartbeatPage(12n, 0), fromIdl('HeartbeatPage', { generation: 12n, index: 0, data: gz }));
  set(P.audit(BigInt(RESERVE_ID)), fromIdl('AuditRecord', { epoch: BigInt(RESERVE_ID), timestamp: NOW - 6 * 3600, circulating_supply: 800_000_000_000_000n, spendable_balance: 900_000_000_000_000n, unconfirmed_balance: 0n, data: reserveReport(RESERVE_ID), bump: 250 }));
  return { chain, set };
}

function adapter(chain: SolanaRpc, over: Record<string, unknown> = {}) {
  const settings = parseRebalanceSettings({ venues: { wxmr_bridge: { enabled: true, ...over } } }).settings.venues.wxmr_bridge;
  // Jupiter is never asked: the fixture client has no routes and records every request.
  const http = new FixtureHttp([]);
  return { http, a: new WxmrBridgeAdapter({ rpc: chain, jupiter: new JupiterClient({ http }), prices: prices(), wallet: SOL_ADDR, settings, now: () => NOW, allowlist: ALLOW }) };
}
const byId = (checks: ProbeCheck[]) => Object.fromEntries(checks.map((c) => [c.id, c]));

describe('fixtures', () => {
  it('accounts encoded from the IDL layout are byte-identical to the hand-written encodings the other bridge tests use', () => {
    expect(Buffer.from(fromIdl('BridgeConfig', { authority: AUTHORITY.toBase58(), wxmr_mint: WXMR_MINT.toBase58(), total_deposits: 123n, total_withdrawals: 45n, bump: 254, fee_bps: 10 }).data)).toEqual(Buffer.from(enc.config().data));
    expect(Buffer.from(fromIdl('UserWithdrawalState', { user: SOL_ADDR, last_nonce: 77n, bump: 250 }).data)).toEqual(Buffer.from(enc.withdrawalState(WALLET, 77n).data));
    expect(Buffer.from(fromIdl('DepositRecord', { owner: SOL_ADDR, xmr_deposit_address: XMR_ADDR_2, total_deposited: 5n, status: 1, bump: 252, created_at: 1_790_000_000 }).data))
      .toEqual(Buffer.from(enc.deposit({ owner: WALLET, address: XMR_ADDR_2, total: 5n, status: 1 }).data));
    expect(Buffer.from(fromIdl('WithdrawalRecord', { user: SOL_ADDR, nonce: 9n, amount: 995n, xmr_address: XMR_ADDR_2, exact_out: false, status: 1, bump: 251, created_at: NOW, fee: 1n }).data))
      .toEqual(Buffer.from(enc.withdrawal({ user: WALLET, nonce: 9n, amount: 995n, address: XMR_ADDR_2, status: 1, createdAt: NOW, fee: 1n }).data));
    expect(Buffer.from(fromIdl('FeeOverride', { user: SOL_ADDR, fee_bps: 3, bump: 253 }).data)).toEqual(Buffer.from(enc.feeOverride(WALLET, 3).data));
  });
});

describe('probe: a bridge in the expected state, a wallet that has never used it', () => {
  it('reports every check against what the adapter expects, and reads only', async () => {
    const { chain } = healthyChain();
    const { a, http } = adapter(chain);
    const r = await a.probe();
    expect(r.ok).toBe(true);
    expect(r).toMatchObject({ checkedAt: NOW, wallet: SOL_ADDR, program: PROGRAM });
    expect(r.checks.map((c) => [c.id, c.status])).toEqual([
      ['idl', 'ok'], ['program', 'ok'], ['upgrade_authority', 'warn'], ['config', 'ok'], ['config_mint', 'ok'], ['config_authority', 'ok'], ['fee', 'ok'], ['fee_override', 'info'],
      ['mint_decimals', 'ok'], ['mint_authority', 'ok'], ['mint_supply', 'info'], ['fee_treasury', 'ok'], ['minimums', 'ok'], ['heartbeat', 'ok'], ['payout_capacity', 'info'],
      ['reserve_pointer', 'ok'], ['wallet_wxmr', 'info'], ['deposit_account', 'info'], ['withdrawal_state', 'info'],
    ]);
    const c = byId(r.checks);
    expect(c['fee']).toEqual({ id: 'fee', status: 'ok', expected: '10 bps', found: '10 bps' });
    expect(c['config_mint']!.found).toBe(WXMR_MINT.toBase58());
    expect(c['config']!.found).toBe('found; lifetime totals 5000 XMR deposited, 4200 XMR withdrawn');
    expect(c['upgrade_authority']!.found).toBe(`${UPGRADE_AUTHORITY.toBase58()} can replace the program's code at any time`);
    expect(c['heartbeat']!.found).toBe('generation 12; on-chain update 80 s ago, relayer observation 95 s ago');
    expect(c['payout_capacity']!.found).toBe('the bridge reports 850 XMR payable now of 900 XMR held, at Monero height 3500000');
    expect(c['reserve_pointer']!.found).toBe(`record ${RESERVE_ID} (6.0 h old) claims 900 XMR against a supply of 800 XMR; structure only, the proof itself was NOT verified here`);
    expect(c['minimums']!.found).toContain('Withdrawal amount too small (minimum 0.1 XMR)');
    expect(c['mint_supply']!.found).toBe('800 XMR of wXMR in circulation');
    expect(c['deposit_account']!.found).toMatch(/^none: created on the first/);
    expect(r.notChecked.some((n) => n.includes('no instruction was sent'))).toBe(true);

    // Read-only: account reads, nothing else. No signature lookups, no transaction fetches, no HTTP.
    expect(http.requests).toEqual([]);
    expect(chain.reads.length).toBeGreaterThan(8);
    expect(chain.txs.size).toBe(0);
  });

  it('exposes no way to send: the RPC it is given has read methods only, and it works on one that throws on anything else', async () => {
    const { chain } = healthyChain();
    const readsOnly: SolanaRpc = {
      getAccount: (x) => chain.getAccount(x), getAccounts: (x) => chain.getAccounts(x),
      getSignatures: async () => { throw new Error('the probe must not walk signature history'); },
      getTransaction: async () => { throw new Error('the probe must not fetch transactions'); },
    };
    expect((await adapter(readsOnly).a.probe()).ok).toBe(true);
    expect(WxmrBridgeAdapter.prototype.probe.length).toBe(0); // takes no ExecContext
  });

  it('is reachable through the allow-list guard the daemon\'s adapters are wrapped in', async () => {
    const { chain } = healthyChain();
    const guarded = guardAdapter(adapter(chain).a, ALLOW);
    expect((await guarded.probe()).ok).toBe(true);
  });
});

describe('probe: the maker\'s own accounts', () => {
  it('reports an existing deposit record, nonce watermark, held wXMR and fee override', async () => {
    const { chain, set } = healthyChain();
    set(P.deposit(WALLET), fromIdl('DepositRecord', { owner: SOL_ADDR, xmr_deposit_address: XMR_ADDR_2, total_deposited: 12_500_000_000_000n, status: status('DepositStatus', 'Active'), bump: 252, created_at: NOW - 86_400 }));
    set(P.withdrawalState(WALLET), fromIdl('UserWithdrawalState', { user: SOL_ADDR, last_nonce: 1_799_999_000_000n, bump: 250 }));
    set(associatedTokenAddress(WALLET, WXMR_MINT), enc.token(WXMR_MINT, WALLET, 1_250_000_000_000n));
    set(P.feeOverride(WALLET), fromIdl('FeeOverride', { user: SOL_ADDR, fee_bps: 0, bump: 253 }));
    const r = await adapter(chain).a.probe();
    const c = byId(r.checks);
    expect(r.ok).toBe(true);
    expect(c['deposit_account']).toMatchObject({ status: 'ok', found: `Active, deposit address ${XMR_ADDR_2}; 12.5 XMR deposited in total` });
    expect(c['withdrawal_state']).toMatchObject({ status: 'ok', found: 'last nonce 1799999000000' });
    expect(c['wallet_wxmr']).toMatchObject({ status: 'info', expected: 'at most 5 wXMR held (max_wxmr_held)', found: '1.25 wXMR held' });
    expect(c['fee_override']).toMatchObject({ status: 'info', found: 'this wallet pays 0 bps instead of 10 bps' });
  });

  it('flags a deposit record awaiting its address, a closed one, wXMR above the held cap, and a nonce ahead of the clock', async () => {
    const { chain, set } = healthyChain();
    set(P.deposit(WALLET), fromIdl('DepositRecord', { owner: SOL_ADDR, xmr_deposit_address: '', total_deposited: 0n, status: status('DepositStatus', 'Pending'), bump: 252, created_at: NOW }));
    set(P.withdrawalState(WALLET), fromIdl('UserWithdrawalState', { user: SOL_ADDR, last_nonce: 1_900_000_000_000n, bump: 250 }));
    set(associatedTokenAddress(WALLET, WXMR_MINT), enc.token(WXMR_MINT, WALLET, 7_000_000_000_000n));
    let c = byId((await adapter(chain).a.probe()).checks);
    expect(c['deposit_account']).toMatchObject({ status: 'ok', found: 'Pending, no address yet; 0 XMR deposited in total' });
    expect(c['withdrawal_state']).toMatchObject({ status: 'warn', found: expect.stringContaining('ahead of the clock') });
    expect(c['wallet_wxmr']).toMatchObject({ status: 'warn', found: expect.stringContaining('above the cap') });
    set(P.deposit(WALLET), fromIdl('DepositRecord', { owner: SOL_ADDR, xmr_deposit_address: XMR_ADDR_2, total_deposited: 0n, status: status('DepositStatus', 'Closed'), bump: 252, created_at: NOW }));
    c = byId((await adapter(chain).a.probe()).checks);
    expect(c['deposit_account']!.status).toBe('warn');
  });

  it('fails on records that belong to another wallet', async () => {
    const { chain, set } = healthyChain();
    set(P.deposit(WALLET), fromIdl('DepositRecord', { owner: AUTHORITY.toBase58(), xmr_deposit_address: XMR_ADDR_2, total_deposited: 0n, status: 1, bump: 252, created_at: NOW }));
    set(P.withdrawalState(WALLET), fromIdl('UserWithdrawalState', { user: AUTHORITY.toBase58(), last_nonce: 1n, bump: 250 }));
    set(associatedTokenAddress(WALLET, WXMR_MINT), enc.token(USDC_MINT, WALLET, 1n));
    const r = await adapter(chain).a.probe();
    const c = byId(r.checks);
    expect(r.ok).toBe(false);
    expect([c['deposit_account']!.status, c['withdrawal_state']!.status, c['wallet_wxmr']!.status]).toEqual(['fail', 'fail', 'fail']);
  });
});

describe('probe: a bridge that is not what the adapter expects', () => {
  const probeWith = async (mutate: (h: ReturnType<typeof healthyChain>) => void, over: Record<string, unknown> = {}) => {
    const h = healthyChain();
    mutate(h);
    const r = await adapter(h.chain, over).a.probe();
    return { r, c: byId(r.checks) };
  };
  const config = (over: Record<string, unknown>) => fromIdl('BridgeConfig', { authority: AUTHORITY.toBase58(), wxmr_mint: WXMR_MINT.toBase58(), total_deposits: 1n, total_withdrawals: 1n, bump: 254, fee_bps: 10, ...over });

  it('a changed fee is a warning; a 100% fee is a failure', async () => {
    let { r, c } = await probeWith(({ set }) => set(P.config(), config({ fee_bps: 35 })));
    expect(r.ok).toBe(true);
    expect(c['fee']).toEqual({ id: 'fee', status: 'warn', expected: '10 bps', found: '35 bps' });
    ({ r, c } = await probeWith(({ set }) => set(P.config(), config({ fee_bps: 10_000 }))));
    expect(r.ok).toBe(false);
    expect(c['fee']!.status).toBe('fail');
  });

  it('a config naming another mint fails; another authority warns', async () => {
    const { r, c } = await probeWith(({ set }) => set(P.config(), config({ wxmr_mint: USDC_MINT.toBase58(), authority: UPGRADE_AUTHORITY.toBase58() })));
    expect(r.ok).toBe(false);
    expect(c['config_mint']).toMatchObject({ status: 'fail', expected: WXMR_MINT.toBase58(), found: USDC_MINT.toBase58() });
    expect(c['config_authority']).toMatchObject({ status: 'warn', found: UPGRADE_AUTHORITY.toBase58() });
  });

  it('a missing config, program or fee treasury fails that check and the rest still run', async () => {
    const { r, c } = await probeWith(({ chain }) => { chain.accounts.delete(P.config().toBase58()); chain.accounts.delete(PROGRAM); chain.accounts.delete(P.feeTreasury().toBase58()); });
    expect(r.ok).toBe(false);
    expect(c['config']).toMatchObject({ status: 'fail', found: 'no account' });
    expect(c['program']!.found).toMatch(/wrong network/);
    expect(c['fee_treasury']!.status).toBe('fail');
    expect(c['heartbeat']!.status).toBe('ok');
    expect(c['mint_decimals']!.status).toBe('ok');
  });

  it('an account at the config address that is not a BridgeConfig fails with the reason', async () => {
    const { c } = await probeWith(({ set }) => set(P.config(), fromIdl('FeeOverride', { user: SOL_ADDR, fee_bps: 1, bump: 1 })));
    expect(c['config']).toMatchObject({ status: 'fail', found: 'could not be read: BridgeConfig: wrong account discriminator' });
  });

  it('checks the mint: decimals, token program and mint authority', async () => {
    let { r, c } = await probeWith(({ set }) => set(WXMR_MINT, mintAccount({ authority: P.config(), supply: 1n, decimals: 9 })));
    expect(r.ok).toBe(false);
    expect(c['mint_decimals']).toEqual({ id: 'mint_decimals', status: 'fail', expected: '12', found: '9' });
    ({ r, c } = await probeWith(({ set }) => set(WXMR_MINT, mintAccount({ authority: AUTHORITY, supply: 1n, decimals: 12 }))));
    expect(r.ok).toBe(true);
    expect(c['mint_authority']).toMatchObject({ status: 'warn', found: AUTHORITY.toBase58() });
    ({ r, c } = await probeWith(({ set }) => set(WXMR_MINT, mintAccount({ authority: P.config(), supply: 1n, decimals: 12, owner: new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') }))));
    expect(c['mint']).toMatchObject({ status: 'fail', expected: 'owned by the classic SPL Token program' });
  });

  it('a stale or missing heartbeat fails when require_heartbeat is on, and only warns when it is off', async () => {
    const stale = ({ set }: ReturnType<typeof healthyChain>) => {
      const gz = gzipSync(Buffer.from(JSON.stringify({ format: 'wxmr-heartbeat-v1', observedAt: NOW - 900, moneroHeight: 1, balanceAtomic: '5', unlockedAtomic: '5', targetAtomic: '0', unlocks: [], deposits: [], latestReserve: null })));
      set(P.heartbeat(), fromIdl('Heartbeat', { generation: 12n, updated_at: NOW - 700, page_count: 1, digest: createHash('sha256').update(gz).digest() }));
      set(P.heartbeatPage(12n, 0), fromIdl('HeartbeatPage', { generation: 12n, index: 0, data: gz }));
    };
    let { r, c } = await probeWith(stale);
    expect(r.ok).toBe(false);
    expect(c['heartbeat']).toMatchObject({ status: 'fail', found: 'generation 12; on-chain update 700 s ago, relayer observation 900 s ago: the bridge counts as offline' });
    expect(c['reserve_pointer']).toMatchObject({ status: 'warn', found: 'the heartbeat names none' });
    expect(c['payout_capacity']!.status).toBe('warn'); // 5 piconero payable: below one minimum redemption
    ({ r, c } = await probeWith(stale, { require_heartbeat: false }));
    expect(r.ok).toBe(true);
    expect(c['heartbeat']!.status).toBe('warn');

    ({ r, c } = await probeWith(({ chain }) => { chain.accounts.delete(P.heartbeat().toBase58()); }));
    expect(c['heartbeat']).toMatchObject({ status: 'fail', found: 'the bridge has published no heartbeat' });
    // A page that does not match the root's digest is a failed read, not a crash.
    ({ r, c } = await probeWith(({ set }) => set(P.heartbeatPage(12n, 0), fromIdl('HeartbeatPage', { generation: 12n, index: 0, data: Buffer.from('tampered') }))));
    expect(c['heartbeat']).toMatchObject({ status: 'fail', found: 'could not be read: heartbeat: digest mismatch' });
  });

  it('a missing reserve pointer fails only when the reserve-proof check is configured; an old or missing record is reported', async () => {
    const noPointer = ({ set }: ReturnType<typeof healthyChain>) => {
      const gz = gzipSync(Buffer.from(JSON.stringify({ format: 'wxmr-heartbeat-v1', observedAt: NOW - 10, moneroHeight: 1, balanceAtomic: '900000000000000', unlockedAtomic: '900000000000000', targetAtomic: '0', unlocks: [], deposits: [], latestReserve: null })));
      set(P.heartbeat(), fromIdl('Heartbeat', { generation: 12n, updated_at: NOW - 10, page_count: 1, digest: createHash('sha256').update(gz).digest() }));
      set(P.heartbeatPage(12n, 0), fromIdl('HeartbeatPage', { generation: 12n, index: 0, data: gz }));
    };
    expect((await probeWith(noPointer)).r.ok).toBe(true);
    const strict = await probeWith(noPointer, { reserve_proof_check_above_xmr: 50 });
    expect(strict.r.ok).toBe(false);
    expect(strict.c['reserve_pointer']!.status).toBe('fail');

    const gone = await probeWith(({ chain }) => { chain.accounts.delete(P.audit(BigInt(RESERVE_ID)).toBase58()); });
    expect(gone.c['reserve_pointer']).toMatchObject({ status: 'fail', found: 'no account' });

    const oldId = (NOW - 5 * 86_400) * 1000;
    const old = await probeWith(({ set }) => {
      const gz = gzipSync(Buffer.from(JSON.stringify({ format: 'wxmr-heartbeat-v1', observedAt: NOW - 10, moneroHeight: 1, balanceAtomic: '900000000000000', unlockedAtomic: '900000000000000', targetAtomic: '0', unlocks: [], deposits: [], latestReserve: { account: P.audit(BigInt(oldId)).toBase58(), id: oldId } })));
      set(P.heartbeat(), fromIdl('Heartbeat', { generation: 12n, updated_at: NOW - 10, page_count: 1, digest: createHash('sha256').update(gz).digest() }));
      set(P.heartbeatPage(12n, 0), fromIdl('HeartbeatPage', { generation: 12n, index: 0, data: gz }));
      set(P.audit(BigInt(oldId)), fromIdl('AuditRecord', { epoch: BigInt(oldId), timestamp: NOW, circulating_supply: 1n, spendable_balance: 1n, unconfirmed_balance: 0n, data: reserveReport(oldId), bump: 1 }));
    });
    expect(old.c['reserve_pointer']).toMatchObject({ status: 'warn', found: expect.stringContaining('120.0 h old') });
  });

  it('an immutable program is reported as such', async () => {
    const { c } = await probeWith(({ set }) => set(P.programData(), enc.programData(null)));
    expect(c['upgrade_authority']).toMatchObject({ status: 'ok', found: 'none: the program can no longer be upgraded' });
  });

  it('an RPC that errors turns into failed checks, not an exception', async () => {
    const broken: SolanaRpc = { getAccount: async () => { throw new Error('429 Too Many Requests'); }, getAccounts: async () => { throw new Error('429 Too Many Requests'); }, getSignatures: async () => [], getTransaction: async () => null };
    const r = await adapter(broken).a.probe();
    expect(r.ok).toBe(false);
    expect(r.checks.filter((c) => c.status === 'fail').length).toBeGreaterThanOrEqual(8);
    expect(byId(r.checks)['config']!.found).toBe('could not be read: 429 Too Many Requests');
    expect(byId(r.checks)['minimums']!.status).toBe('ok'); // from the IDL, no RPC needed
  });
});
