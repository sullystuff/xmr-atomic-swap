// BUG-8: what happens to an intent whose outcome is unknown is decided by its CLASS, in one
// function. Self-resolving ones (offer refreshes, key refills, registry writes, state-machine
// calls) are waited for until they confirm or can no longer land and are never parked; ones
// that carry funds or a secret get the same lookup and are parked only when nothing can decide.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { init } from '@xmrswap/core-wasm';
import { SWAP_STATE } from '@xmrswap/protocol';
import { ata } from '@xmrswap/sdk';
import type { Daemon } from '../src/daemon.js';
import { CALL_CLASS, UnclassifiedIntent, classOf, classifyIntent } from '../src/store/classify.js';
import { INTENT_KINDS, type IntentKind } from '../src/store/db.js';
import { XMR } from './sim.js';
import { RUN_PARENT_ENV } from './tmp.js';
import { BASE_TOML, type World, makeWorld } from './world.js';

beforeAll(async () => {
  await init();
});
const here = path.dirname(fileURLToPath(import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(path.join(dir, n)).isDirectory() ? sources(path.join(dir, n)) : n.endsWith('.ts') ? [path.join(dir, n)] : []));
}

describe('classification: one function, every intent', () => {
  it('every intent kind the journal can hold has a class', () => {
    const classes = Object.fromEntries(INTENT_KINDS.filter((k) => k !== 'sol_tx' && k !== 'eth_tx').map((k) => [k, classifyIntent({ kind: k, payload: {} })]));
    expect(classes).toEqual({ xmr_prepare: 'local', xmr_relay: 'guarded', xmr_sweep: 'guarded', xmr_split: 'guarded', xmr_send: 'guarded', venue_transfer: 'guarded', watch_register: 'self_resolving' });
    // A kind nobody classified is an error, not a default.
    expect(() => classifyIntent({ kind: 'teleport' as IntentKind, payload: {} })).toThrow(UnclassifiedIntent);
    expect(() => classifyIntent({ kind: 'sol_tx', payload: {} })).toThrow(/without a call/);
    expect(() => classifyIntent({ kind: 'eth_tx', payload: { call: 'mint_money' } })).toThrow(/call mint_money has no class/);
    // What cannot be classified (written by another version) is handled with the most caution, never as self-resolving.
    expect(classOf({ kind: 'sol_tx', payload: { call: 'mint_money' } })).toBe('guarded');
  });

  it('every call name the daemon journals anywhere in its source, and every call the maker flow can ask for, is in the table', () => {
    const named = new Set<string>();
    for (const file of sources(path.resolve(here, '../src'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\bcall: (?:paused \? )?'([a-z0-9_]+)'(?: : '([a-z0-9_]+)')?/g)) for (const g of [m[1], m[2]]) if (g) named.add(g);
      for (const m of text.matchAll(/calls\.push\('([a-z0-9_]+)'\)/g)) named.add(m[1]!);
      for (const m of text.matchAll(/this\.send\(sol, '([a-z0-9_]+)'/g)) named.add(m[1]!);
    }
    named.delete('watch_register'); // a kind of its own, not a chain call
    expect(named.size).toBeGreaterThan(15);
    // The maker flow's calls (the executor journals `payload.call = <the flow's call name>`).
    for (const c of ['approve', 'fund', 'reject', 'post_notice', 'set_ready', 'freeze', 'abort', 'refund', 'claim', 'withhold', 'release_deposit', 'publish_evidence', 'close_swap', 'withdraw_owed']) named.add(c);
    const missing = [...named].filter((c) => !(c in CALL_CLASS));
    expect(missing, `calls with no class: ${missing.join(', ')}`).toEqual([]);
    for (const c of named) for (const kind of ['sol_tx', 'eth_tx'] as const) expect(['self_resolving', 'guarded']).toContain(classifyIntent({ kind, payload: { call: c } }));
  });

  it('funds and secrets are guarded; a combined registry update takes the most cautious class of its parts', () => {
    for (const c of ['fund', 'claim', 'refund', 'withhold', 'publish_evidence', 'release_deposit', 'split_deposit', 'withdraw_owed', 'deliver_owed', 'push_owed']) expect(classifyIntent({ kind: 'sol_tx', payload: { call: c } }), c).toBe('guarded');
    for (const c of ['refresh_offers', 'refill_keys', 'post_quote', 'set_offer', 'set_eth_quote', 'rotate_enc_key', 'set_onion', 'set_contacts', 'set_inbox_policy', 'post_message', 'bump_epochs', 'revoke_approval', 'approve', 'reject', 'post_notice', 'set_ready', 'freeze', 'abort', 'close_swap', 'erc20_approve']) expect(classifyIntent({ kind: 'eth_tx', payload: { call: c } }), c).toBe('self_resolving');
    expect(classifyIntent({ kind: 'sol_tx', payload: { call: 'set_onion+set_contacts+create_payout_token_account' } })).toBe('self_resolving');
    expect(classifyIntent({ kind: 'sol_tx', payload: { call: 'set_onion+push_owed' } })).toBe('guarded');
  });
});

async function live(toml = BASE_TOML): Promise<{ w: World; d: Daemon }> {
  const w = await makeWorld(toml);
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, 1_000_000_000_000n, true);
  w.sim.fake.setAccount(ata(w.keystore.solana.publicKey, w.sim.usdcMint).toBase58(), 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data);
  const d = await w.boot();
  await d.start();
  return { w, d };
}
/** Journal and sign a transaction of this call, and let the network swallow it: it never lands. */
async function swallowed(w: World, d: Daemon, call: string): Promise<number> {
  const sol = d.sol!;
  w.sim.dropSends = 1;
  w.sim.newBlockhash();
  const { id } = await d.journal.broadcast('sol_tx', null, { call }, (onSigned) => sol.sendInstructions([sol.client.program.bumpEpochs(sol.operator, sol.makerPda, false, false)], onSigned));
  expect(d.store.intent(id)).toMatchObject({ status: 'sent', tx: expect.any(String) });
  return id;
}
const reviewAlerts = (d: Daemon) => d.alerts.list(200).filter((a) => ['tx_needs_review', 'transfer_needs_review', 'tx_stuck'].includes(a.kind));
const SELF = ['refresh_offers', 'refill_keys', 'post_quote', 'set_offer', 'set_eth_quote', 'rotate_enc_key', 'set_onion+set_contacts', 'set_inbox_policy', 'post_message', 'bump_epochs', 'set_paused', 'set_resumed'];
const GUARDED = ['deliver_owed', 'push_owed', 'withdraw_owed'];

describe('Solana: a restart with a journaled transaction the network swallowed', () => {
  it('self-resolving calls stay pending, are never parked and raise no alert; once the blockhash has expired they are "did not land" and their loop plans a fresh one', async () => {
    let { w, d } = await live();
    const ids: number[] = [];
    for (const call of SELF) ids.push(await swallowed(w, d, call));
    const sentBefore = w.sim.fake.sent.length;
    const landedBefore = w.sim.landed.length;
    // The process dies; the blockhashes are still valid when it comes back.
    d.store.close();
    d = await w.boot();
    await d.recover();
    expect(ids.map((id) => d.store.intent(id)!.status)).toEqual(SELF.map(() => 'sent'));
    expect(d.store.needsReviewCount()).toBe(0);
    expect((await d.status()).needs_review).toBe(0);
    expect(reviewAlerts(d)).toEqual([]);
    // Looked up again on every pass, restart or not: still nothing to decide.
    await d.resolveLooseIntents(false);
    await d.resolveLooseIntents(true);
    expect(ids.map((id) => d.store.intent(id)!.status)).toEqual(SELF.map(() => 'sent'));
    // The blockhashes expire: none of them can ever land. Resolved, quietly.
    w.sim.blockHeight += 5_000;
    await d.resolveLooseIntents(false);
    expect(ids.map((id) => [d.store.intent(id)!.status, d.store.intent(id)!.error])).toEqual(SELF.map(() => ['failed', 'did not land']));
    expect(d.store.needsReviewCount()).toBe(0);
    // (The test chain's clock is fixed in 2027: the clock-skew warning of the status page is expected and is not about these.)
    expect(d.alerts.list(200).filter((a) => a.level !== 'info' && a.kind !== 'clock_skew')).toEqual([]);
    // The resolver itself sent nothing: no transaction was repeated.
    expect(w.sim.fake.sent.length).toBe(sentBefore);
    expect(w.sim.landed.length).toBe(landedBefore);
    // The loop that owns the offers publishes a fresh refresh by itself.
    expect((await d.offers.tick(true)).published).toBe(true);
    const refreshes = d.store.intents({ kind: 'sol_tx' }).filter((i) => i.payload['call'] === 'refresh_offers');
    expect(refreshes.at(-1)!.status).toBe('confirmed');
    expect(w.sim.offer(0, 0)!.enabled).toBe(1);
    d.store.close();
  });

  it('a self-resolving call that did land while the daemon was down is found confirmed', async () => {
    let { w, d } = await live();
    const sol = d.sol!;
    // Signed and journaled; the daemon dies before it hears back, but the transaction lands.
    const { id } = await d.journal.broadcast('sol_tx', null, { call: 'bump_epochs' }, (onSigned) => sol.sendInstructions([sol.client.program.bumpEpochs(sol.operator, sol.makerPda, true, false)], onSigned));
    expect(d.store.intent(id)!.status).toBe('sent');
    d.store.close();
    d = await w.boot();
    await d.recover();
    expect(d.store.intent(id)!.status).toBe('confirmed');
    expect(d.store.needsReviewCount()).toBe(0);
    d.store.close();
  });

  it('guarded calls get the same lookup: waited for while the blockhash is valid (their fate decides itself), then provably dead, never parked and never re-sent', async () => {
    let { w, d } = await live();
    const ids: number[] = [];
    for (const call of GUARDED) ids.push(await swallowed(w, d, call));
    const sentBefore = w.sim.fake.sent.length;
    d.store.close();
    d = await w.boot();
    await d.recover();
    // On Solana waiting decides: within the life of a blockhash the transaction is on chain or can never be.
    expect(ids.map((id) => d.store.intent(id)!.status)).toEqual(GUARDED.map(() => 'sent'));
    expect(d.store.needsReviewCount()).toBe(0);
    w.sim.blockHeight += 5_000;
    await d.resolveLooseIntents(false);
    expect(ids.map((id) => [d.store.intent(id)!.status, d.store.intent(id)!.error])).toEqual(GUARDED.map(() => ['failed', 'did not land']));
    // Said once each, as a fact (nothing left the wallet), not as something to review.
    expect(d.alerts.list(200).filter((a) => a.kind === 'tx_failed').map((a) => a.message).every((m) => /provably did not land; nothing left the wallet/.test(m))).toBe(true);
    expect(d.alerts.list(200).filter((a) => a.kind === 'tx_failed')).toHaveLength(GUARDED.length);
    expect(reviewAlerts(d)).toEqual([]);
    expect(w.sim.fake.sent.length).toBe(sentBefore);
    d.store.close();
  });

  it('what remains parkable on Solana: a guarded transaction signed without a recorded expiry height, a transfer step cut before it was recorded, any Monero payment', async () => {
    let { w, d } = await live();
    const noHeight = await swallowed(w, d, 'push_owed');
    const dropHeight = (id: number) => d.store.db.prepare('UPDATE intents SET meta = ? WHERE id = ?').run(JSON.stringify({ signedAtMs: Date.now() }), id);
    dropHeight(noHeight);
    const sameSelf = await swallowed(w, d, 'refresh_offers');
    dropHeight(sameSelf);
    const step = d.store.planIntent('venue_transfer', null, { label: 'interrupted' });
    const xmrSend = d.store.planIntent('xmr_send', null, { to: '4x', amount: '1' });
    const split = d.store.planIntent('xmr_split', null, {});
    const sentBefore = w.sim.fake.sent.length;
    d.store.close();
    d = await w.boot();
    await d.recover();
    expect(d.store.intent(noHeight)!.status).toBe('needs_review');
    expect(d.store.intent(step)!.status).toBe('needs_review');
    expect(d.store.intent(xmrSend)!.status).toBe('needs_review');
    // Never the self-resolving one, even with nothing to decide by but the timer; and a local build simply did not happen.
    expect(d.store.intent(sameSelf)!.status).toBe('sent');
    expect(d.store.intent(split)!.status).toBe('failed');
    expect(d.store.needsReviewCount()).toBe(3);
    expect(reviewAlerts(d).map((a) => a.kind).sort()).toEqual(['transfer_needs_review', 'transfer_needs_review', 'tx_needs_review']);
    expect(w.sim.fake.sent.length).toBe(sentBefore);
    d.store.close();
  });
});

describe('Solana: a swap\'s own transactions', () => {
  it('a state-machine call (approve) the network swallowed is waited for across a restart, never parked however long it takes, and planned afresh once it cannot land: exactly one lands', async () => {
    const toml = `${BASE_TOML.replace('[markets.sol.sell_xmr]\nenabled = true', '[markets.sol.sell_xmr]\nenabled = true\napproval_mode = "window"')}`;
    let { w, d } = await live(toml);
    const s = w.sim.open({ direction: 0, mode: 1, xmr: XMR });
    w.sim.dropSends = 1;
    await d.executor.tick();
    const first = d.store.intents({ swapRef: s.pda }).find((i) => i.payload['call'] === 'approve')!;
    expect(first.status).toBe('sent');
    expect(w.sim.swap(s.pda)!.state).toBe(SWAP_STATE.PENDING);
    const sent = w.sim.fake.sent.length;
    d.store.close();
    d = await w.boot();
    await d.recover();
    expect((await d.executor.step(s.pda))).toMatchObject({ kind: 'waiting', on: 'transaction approve' });
    // Long past the point where a funds-bearing call would be parked: this one is not.
    d.store.setIntent(first.id, 'sent', { meta: { ...first.meta, signedAtMs: Date.now() - 3_600_000 } });
    expect((await d.executor.step(s.pda))).toMatchObject({ kind: 'waiting', on: 'transaction approve' });
    expect(d.store.swap(s.pda)!.needs_review).toBe(0);
    expect(d.store.needsReviewCount()).toBe(0);
    expect(reviewAlerts(d)).toEqual([]);
    expect(w.sim.fake.sent.length).toBe(sent);
    // Its blockhash expires: resolved, and the approval is planned and sent again. One approve lands, ever.
    w.sim.blockHeight += 5_000;
    await d.executor.tick();
    expect(d.store.intents({ swapRef: s.pda }).filter((i) => i.payload['call'] === 'approve').map((i) => i.status)).toEqual(['failed', 'confirmed']);
    expect(w.sim.names(s.pda).filter((n) => n === 'approve')).toHaveLength(1);
    d.store.close();
  });
});

describe('temporary directories', () => {
  it('every directory of this run lives under the run\'s one parent, which the global teardown removes', async () => {
    const parent = process.env[RUN_PARENT_ENV];
    expect(parent, 'the global setup did not hand the workers a parent directory').toBeTruthy();
    const w = await makeWorld();
    expect(path.dirname(w.dir)).toBe(parent);
    expect(path.dirname(parent!)).toBe(os.tmpdir());
    expect(existsSync(w.configPath)).toBe(true);
  });
});
