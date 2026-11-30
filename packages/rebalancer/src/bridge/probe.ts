/**
 * A READ-ONLY probe of the live bridge, for a maker to run before enabling real refills.
 *
 * It only reads accounts through the injected `SolanaRpc`: no transaction is built, nothing is
 * signed, and no `ExecContext` is involved. Each line compares what is on chain with what the
 * adapter was built to expect. The adapter has never been run against the live bridge, so a
 * clean probe is the first evidence that the deployed program, its accounts and this code agree;
 * it does not prove that a redemption will be paid.
 */
import { PublicKey } from '@solana/web3.js';
import { toFloat } from '../assets.js';
import type { BridgeVenueSettings } from '../settings.js';
import { heartbeatOnline, parseReserveReport, readHeartbeat } from './heartbeat.js';
import { BRIDGE_IDL_ADDRESS, idlError } from './idl.js';
import {
  BPF_UPGRADEABLE_LOADER_ID, BRIDGE_AUTHORITY, BRIDGE_MIN_ATOMIC, DEFAULT_WITHDRAW_FEE_BPS, HEARTBEAT_MAX_AGE_SECONDS, TOKEN_PROGRAM_ID, WXMR_DECIMALS, WXMR_MINT,
  associatedTokenAddress, bridgePdas, decodeAuditRecord, decodeBridgeConfig, decodeDepositRecord, decodeFeeOverride, decodeMint, decodeTokenAmount,
  decodeUpgradeAuthority, decodeWithdrawalState,
} from './program.js';
import type { SolanaRpc } from './rpc.js';

/** `ok`: as expected. `info`: a fact to read, nothing to compare. `warn`: works, but differs from what was expected or needs a decision. `fail`: do not enable refills. */
export type ProbeStatus = 'ok' | 'info' | 'warn' | 'fail';
export interface ProbeCheck { id: string; status: ProbeStatus; expected: string | null; found: string }
export interface BridgeProbeReport {
  /** True when no check failed. Warnings do not clear it, but each needs reading. */
  ok: boolean;
  /** Unix seconds. */
  checkedAt: number;
  wallet: string;
  program: string;
  checks: ProbeCheck[];
  /** What this probe cannot tell. */
  notChecked: string[];
}

export interface ProbeDeps { rpc: SolanaRpc; wallet: PublicKey; program: PublicKey; settings: BridgeVenueSettings; now: number }

export async function probeBridge(d: ProbeDeps): Promise<BridgeProbeReport> {
  const checks: ProbeCheck[] = [];
  const add = (id: string, status: ProbeStatus, expected: string | null, found: string) => { checks.push({ id, status, expected, found }); };
  /** A check that cannot read what it needs is a failure of that check, not of the probe. */
  const guard = async (id: string, expected: string | null, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { add(id, 'fail', expected, `could not be read: ${(e as Error).message}`); }
  };
  const p = bridgePdas(d.program);
  const program = d.program.toBase58();
  const xmr = (a: bigint) => `${toFloat('xmr', a)} XMR`;

  add('idl', BRIDGE_IDL_ADDRESS === program ? 'ok' : 'fail', `the vendored IDL is for ${program}`, `the vendored IDL is for ${BRIDGE_IDL_ADDRESS}`);

  await guard('program', 'an upgradeable program at the bridge address', async () => {
    const a = await d.rpc.getAccount(program);
    if (!a) return add('program', 'fail', 'an upgradeable program at the bridge address', 'no account at the program address (wrong network?)');
    add('program', a.owner === BPF_UPGRADEABLE_LOADER_ID.toBase58() ? 'ok' : 'fail', 'owned by the upgradeable BPF loader', `owned by ${a.owner}`);
  });

  await guard('upgrade_authority', null, async () => {
    const a = await d.rpc.getAccount(p.programData().toBase58());
    if (!a) return add('upgrade_authority', 'fail', 'a ProgramData account', 'none found');
    const auth = decodeUpgradeAuthority(a);
    // Not a failure: DESIGN records that who can upgrade the bridge is not documented. The maker should see it.
    add('upgrade_authority', auth === null ? 'ok' : 'warn', 'shown to the maker before first use', auth === null ? 'none: the program can no longer be upgraded' : `${auth} can replace the program's code at any time`);
  });

  let feeBps: number | null = null;
  await guard('config', 'the config account decodes with the IDL layout', async () => {
    const a = await d.rpc.getAccount(p.config().toBase58());
    if (!a) return add('config', 'fail', 'a BridgeConfig account at the "config" PDA', 'no account');
    const c = decodeBridgeConfig(a, d.program);
    add('config', 'ok', 'a BridgeConfig account at the "config" PDA', `found; lifetime totals ${xmr(c.totalDeposits)} deposited, ${xmr(c.totalWithdrawals)} withdrawn`);
    add('config_mint', c.wxmrMint === WXMR_MINT.toBase58() ? 'ok' : 'fail', WXMR_MINT.toBase58(), c.wxmrMint);
    add('config_authority', c.authority === BRIDGE_AUTHORITY.toBase58() ? 'ok' : 'warn', `${BRIDGE_AUTHORITY.toBase58()} (it can change the fee and reverse pending redemptions)`, c.authority);
    feeBps = c.feeBps;
    add('fee', c.feeBps === DEFAULT_WITHDRAW_FEE_BPS ? 'ok' : c.feeBps >= 10_000 ? 'fail' : 'warn', `${DEFAULT_WITHDRAW_FEE_BPS} bps`, `${c.feeBps} bps`);
  });

  await guard('fee_override', null, async () => {
    const a = await d.rpc.getAccount(p.feeOverride(d.wallet).toBase58());
    if (!a || a.owner !== program) return add('fee_override', 'info', null, 'none for this wallet: the config fee applies');
    const o = decodeFeeOverride(a, d.program);
    if (o.user !== d.wallet.toBase58()) return add('fee_override', 'fail', 'an override naming this wallet', `names ${o.user}`);
    add('fee_override', o.feeBps >= 10_000 ? 'fail' : 'info', null, `this wallet pays ${o.feeBps} bps instead of ${feeBps ?? '?'} bps`);
  });

  await guard('mint', 'classic SPL Token mint, 12 decimals, minted by the config PDA', async () => {
    const a = await d.rpc.getAccount(WXMR_MINT.toBase58());
    if (!a) return add('mint', 'fail', 'the wXMR mint account', 'no account');
    if (a.owner !== TOKEN_PROGRAM_ID.toBase58()) return add('mint', 'fail', 'owned by the classic SPL Token program', `owned by ${a.owner}`);
    const m = decodeMint(a);
    add('mint_decimals', m.decimals === WXMR_DECIMALS ? 'ok' : 'fail', `${WXMR_DECIMALS}`, `${m.decimals}`);
    add('mint_authority', m.mintAuthority === p.config().toBase58() ? 'ok' : 'warn', `the config PDA ${p.config().toBase58()}`, m.mintAuthority ?? 'none (nothing can be minted)');
    add('mint_supply', 'info', null, `${xmr(m.supply)} of wXMR in circulation`);
  });

  await guard('fee_treasury', 'a wXMR token account owned by the config PDA', async () => {
    const a = await d.rpc.getAccount(p.feeTreasury().toBase58());
    if (!a) return add('fee_treasury', 'fail', 'a wXMR token account owned by the config PDA', 'no account: request_withdrawal would fail');
    const t = decodeTokenAmount(a);
    const good = t.mint === WXMR_MINT.toBase58() && t.owner === p.config().toBase58();
    add('fee_treasury', good ? 'ok' : 'fail', 'a wXMR token account owned by the config PDA', `mint ${t.mint}, owner ${t.owner}`);
  });

  // The minimum is a constant in the program, not an account: the IDL's error text is the nearest on-record statement of it.
  await guard('minimums', '0.1 XMR each way', async () => {
    const w = idlError('WithdrawalTooSmall').msg, dep = idlError('DepositTooSmall').msg;
    const good = /minimum 0\.1 XMR/.test(w) && /minimum 0\.1 XMR/.test(dep) && BRIDGE_MIN_ATOMIC === 100_000_000_000n;
    add('minimums', good ? 'ok' : 'warn', '0.1 XMR each way', `IDL: "${w}"; "${dep}" (a program constant; not readable from chain)`);
  });

  await guard('heartbeat', `updated within ${HEARTBEAT_MAX_AGE_SECONDS} s`, async () => {
    const expected = `updated within ${HEARTBEAT_MAX_AGE_SECONDS} s by both clocks`;
    const hb = await readHeartbeat(d.rpc, d.program);
    const missing: ProbeStatus = d.settings.require_heartbeat ? 'fail' : 'warn';
    if (!hb) {
      add('heartbeat', missing, expected, 'the bridge has published no heartbeat');
      add('reserve_pointer', d.settings.reserve_proof_check_above_xmr !== undefined ? 'fail' : 'warn', 'the heartbeat names the latest reserve proof', 'no heartbeat, so no pointer');
      return;
    }
    const age = d.now - Math.min(hb.updatedAt, hb.observedAt);
    add('heartbeat', heartbeatOnline(hb, d.now) ? 'ok' : missing, expected,
      `generation ${hb.generation}; on-chain update ${d.now - hb.updatedAt} s ago, relayer observation ${d.now - hb.observedAt} s ago${age > HEARTBEAT_MAX_AGE_SECONDS ? ': the bridge counts as offline' : ''}`);
    add('payout_capacity', hb.unlockedAtomic >= BRIDGE_MIN_ATOMIC ? 'info' : 'warn', null, `the bridge reports ${xmr(hb.unlockedAtomic)} payable now of ${xmr(hb.balanceAtomic)} held, at Monero height ${hb.moneroHeight}`);

    const needed = d.settings.reserve_proof_check_above_xmr !== undefined;
    if (!hb.latestReserve) return add('reserve_pointer', needed ? 'fail' : 'warn', 'the heartbeat names the latest reserve proof', 'the heartbeat names none');
    const want = p.audit(BigInt(hb.latestReserve.id)).toBase58();
    if (hb.latestReserve.account !== want) return add('reserve_pointer', 'fail', `the "audit" PDA for id ${hb.latestReserve.id}: ${want}`, hb.latestReserve.account);
    const a = await d.rpc.getAccount(want);
    if (!a) return add('reserve_pointer', 'fail', `a record at ${want}`, 'no account');
    const r = parseReserveReport(decodeAuditRecord(a, d.program).data, d.program);
    // Ids are milliseconds; proofs are published daily.
    const ageHours = (d.now - r.id / 1000) / 3600;
    add('reserve_pointer', r.id === hb.latestReserve.id && ageHours <= 48 ? 'ok' : 'warn', 'a well-formed wxmr-reserve-v1 record, at most 48 h old',
      `record ${r.id} (${ageHours.toFixed(1)} h old) claims ${xmr(r.claimedUnspentAtomic)} against a supply of ${xmr(r.supplyAtomic)}; structure only, the proof itself was NOT verified here`);
  });

  await guard('wallet_wxmr', null, async () => {
    const a = await d.rpc.getAccount(associatedTokenAddress(d.wallet, WXMR_MINT).toBase58());
    if (!a) return add('wallet_wxmr', 'info', null, 'the wallet has no wXMR token account yet; the first swap creates it');
    const t = decodeTokenAmount(a);
    if (t.mint !== WXMR_MINT.toBase58() || t.owner !== d.wallet.toBase58()) return add('wallet_wxmr', 'fail', 'the wallet\'s own wXMR token account', `mint ${t.mint}, owner ${t.owner}`);
    const cap = d.settings.max_wxmr_held;
    const over = cap !== undefined && toFloat('xmr', t.amount) > cap;
    add('wallet_wxmr', over ? 'warn' : 'info', cap === undefined ? null : `at most ${cap} wXMR held (max_wxmr_held)`, `${toFloat('xmr', t.amount)} wXMR held${over ? ': above the cap, so the adapter will not buy more until it is redeemed' : ''}`);
  });

  await guard('deposit_account', null, async () => {
    const a = await d.rpc.getAccount(p.deposit(d.wallet).toBase58());
    if (!a) return add('deposit_account', 'info', null, 'none: created on the first XMR -> wXMR move (about 0.002 SOL rent)');
    const r = decodeDepositRecord(a, d.program);
    if (r.owner !== d.wallet.toBase58()) return add('deposit_account', 'fail', 'a deposit record owned by this wallet', `owned by ${r.owner}`);
    const ready = r.status === 'Active' && r.xmrDepositAddress !== '';
    add('deposit_account', r.status === 'Closed' ? 'warn' : 'ok', 'Active with a Monero deposit address, or Pending while the bridge assigns one',
      `${r.status}${ready ? `, deposit address ${r.xmrDepositAddress}` : ', no address yet'}; ${xmr(r.totalDeposited)} deposited in total`);
  });

  await guard('withdrawal_state', null, async () => {
    const a = await d.rpc.getAccount(p.withdrawalState(d.wallet).toBase58());
    if (!a) return add('withdrawal_state', 'info', null, 'none: this wallet has never requested a redemption; the first nonce will be the time in ms');
    const s = decodeWithdrawalState(a, d.program);
    if (s.user !== d.wallet.toBase58()) return add('withdrawal_state', 'fail', 'a nonce watermark for this wallet', `for ${s.user}`);
    const ahead = s.lastNonce > BigInt(d.now) * 1000n;
    add('withdrawal_state', ahead ? 'warn' : 'ok', 'last nonce not ahead of the clock (nonces are the time in ms)', `last nonce ${s.lastNonce}${ahead ? ': ahead of the clock; the adapter will use last + 1' : ''}`);
  });

  return {
    ok: !checks.some((c) => c.status === 'fail'), checkedAt: d.now, wallet: d.wallet.toBase58(), program, checks,
    notChecked: [
      'whether the deployed program behaves as its IDL describes: no instruction was sent',
      'the fee arithmetic, the 300 s cancel delay and the 0.1 XMR minimums, which are program constants',
      'the reserve proof itself: verify it with your own Monero node (check_reserve_proof)',
      'pool depth and price on the exchange leg',
      'that a redemption is actually paid: only a small real refill shows that',
    ],
  };
}
