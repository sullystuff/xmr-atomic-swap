// @vitest-environment node
// BUG-5 and its class: the recipient of every payment is the one the escrow dictates. The page
// never names one of its own and never defaults one to the connected wallet, whichever key signs.
import { describe, expect, it } from 'vitest';
import { decodeFunctionData } from 'viem';
import { type CallMaterial, EthereumClient, SolanaClient, type SwapView, ethereumCall, init, seedSigner, solanaInstruction } from '@xmrswap/sdk';
import { FakeEthereum, FakeSolana } from '@xmrswap/sdk/testing';
import { DEV_PROGRAM_ID, IXmrSwapAbi } from '@xmrswap/protocol';
import { type CallDecision, escrowMaterial, ethereumCallData, solanaCallInstruction } from '../src/lib/ports.js';
import { ModelChain, TAKER } from './fakes.js';

await init();
type Call = CallDecision['call'];
const key = (n: number): string => seedSigner(new Uint8Array(32).fill(n)).publicKey;
/** A connected wallet that is neither the taker nor the payout address, and the session key: the two signers the page has. */
const WALLET = key(201);
const SESSION = key(202);
const PAYOUT = key(203);
const MAKER_WALLETS = { operator: key(204), payout: key(205) };

/** Every call the taker's flow can decide, with what must travel with it. */
function calls(s: SwapView, keys: { spend: Uint8Array }): { call: Call; m: CallMaterial; pays: string[] }[] {
  const b = s.direction === 1;
  const payout = s.payoutAddress && s.payout === 'other' ? s.payoutAddress : s.taker;
  return [
    { call: { name: 'cancel_pending' }, m: {}, pays: [s.taker] },
    { call: { name: 'expire_pending' }, m: {}, pays: [s.taker] },
    { call: { name: 'abort' }, m: {}, pays: [s.taker] },
    { call: { name: 'refund_unnoticed' }, m: {}, pays: [s.taker] },
    { call: { name: 'expire_unnoticed' }, m: {}, pays: [s.taker] },
    { call: { name: 'set_ready' }, m: {}, pays: [] },
    { call: { name: 'freeze' }, m: {}, pays: [] },
    { call: { name: 'release_deposit' }, m: {}, pays: [s.taker] },
    { call: { name: 'split_deposit' }, m: {}, pays: [s.taker] },
    { call: { name: 'close_swap' }, m: {}, pays: [s.taker] },
    ...(b ? [] : [{ call: { name: 'refund' } as Call, m: { secret: keys.spend }, pays: [s.taker] }]),
    ...(b ? [{ call: { name: 'claim' } as Call, m: { secret: keys.spend }, pays: [payout] }] : []),
    { call: { name: 'withdraw_owed', who: 'taker' }, m: {}, pays: [s.taker] },
    ...(b ? [{ call: { name: 'withdraw_owed', who: 'payout' } as Call, m: {}, pays: [payout] }, { call: { name: 'push_owed', who: 'payout' } as Call, m: {}, pays: [payout] }] : []),
  ];
}

describe('Solana: every instruction pays where the swap says, whoever signs', () => {
  const program = new SolanaClient({ transport: new FakeSolana({ subscriptions: false }), programId: DEV_PROGRAM_ID, subscriptions: false }).program;
  const chain = new ModelChain();
  const views = [chain.open({ direction: 0 }), chain.open({ direction: 1 }), chain.open({ direction: 1, payout: PAYOUT })].map((o) => ({ ...o, view: { ...o.view, ...(o.view.direction === 1 && o.view.payout === 'other' ? { payoutAddress: PAYOUT } : {}) } }));

  for (const { view: s, keys } of views) {
    const label = s.direction === 0 ? 'buy' : s.payout === 'other' ? 'sell, payout to another address' : 'sell';
    for (const { call, m, pays } of calls(s, keys)) {
      const name = 'who' in call ? `${call.name}(${call.who})` : call.name;
      it(`${label}: ${name}`, () => {
        for (const signer of [WALLET, SESSION]) {
          // Even when something upstream hands the port a destination, none reaches the instruction.
          const built = solanaCallInstruction(program, s, MAKER_WALLETS, signer, call, { ...m, destination: signer });
          const dictated = solanaInstruction(program, s, MAKER_WALLETS, signer, call, m);
          expect(built.data.equals(dictated.data)).toBe(true);
          expect(built.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual(dictated.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]));
          const accounts = built.keys.map((k) => k.pubkey.toBase58());
          // The recipient the escrow dictates is in the instruction ...
          for (const to of pays) expect(accounts).toContain(to);
          // ... and the signer appears once, as the signer and fee payer: in no recipient slot.
          expect(accounts.filter((a) => a === signer)).toHaveLength(1);
          expect(built.keys.find((k) => k.pubkey.toBase58() === signer)!.isSigner).toBe(true);
        }
      });
    }
  }

  it('BUG-5: delivering parked proceeds with the wallet as destination is a different instruction, and the page no longer builds it', () => {
    const s = views[2]!.view;
    const call: Call = { name: 'withdraw_owed', who: 'payout' };
    const redirecting = solanaInstruction(program, s, MAKER_WALLETS, WALLET, call, { destination: WALLET });
    const built = solanaCallInstruction(program, s, MAKER_WALLETS, WALLET, call, { destination: WALLET });
    expect(redirecting.keys.filter((k) => k.pubkey.toBase58() === WALLET).length).toBeGreaterThan(1);
    expect(built.keys.filter((k) => k.pubkey.toBase58() === WALLET)).toHaveLength(1);
    expect(built.keys.map((k) => k.pubkey.toBase58())).toContain(PAYOUT);
    expect(escrowMaterial(s, call, { destination: WALLET })).toEqual({});
  });
});

describe('Ethereum: every call pays where the swap says, whoever sends it', () => {
  const CONTRACT = '0x00000000000000000000000000000000000000c1' as const;
  const contract = new EthereumClient({ transport: new FakeEthereum(CONTRACT), contract: CONTRACT, chainId: 1 }).contract;
  const STRANGER = '0x00000000000000000000000000000000000000ee';
  const ETH_TAKER = '0x00000000000000000000000000000000000000aa';
  const ETH_PAYOUT = '0x00000000000000000000000000000000000000bb';
  const chain = new ModelChain('ethereum');
  const views = [chain.open({ direction: 0 }), chain.open({ direction: 1 }), chain.open({ direction: 1, payout: ETH_PAYOUT })].map((o) => ({
    ...o,
    view: { ...o.view, taker: ETH_TAKER, asset: '0x0000000000000000000000000000000000000000', payoutAddress: o.view.direction === 0 ? null : o.view.payout === 'other' ? ETH_PAYOUT : ETH_TAKER } as SwapView,
  }));

  for (const { view: s, keys } of views) {
    const label = s.direction === 0 ? 'buy' : s.payout === 'other' ? 'sell, payout to another address' : 'sell';
    for (const { call, m } of calls(s, keys)) {
      const name = 'who' in call ? `${call.name}(${call.who})` : call.name;
      // `refund(id, secret)` and `claim(id, secret)` take no recipient at all on Ethereum (and the SDK checks the
      // share against commitments this model does not carry): nothing to default, nothing to test here.
      if (call.name === 'refund' || call.name === 'claim') continue;
      it(`${label}: ${name}`, () => {
        if (call.name === 'withdraw_owed' && call.who === 'payout') {
          // Only the payout address itself can withdraw its balance on Ethereum; the taker's flow delivers with `pushOwed`.
          // The page has no recipient to give, so it builds nothing rather than name the taker or the wallet.
          expect(() => ethereumCallData(contract, s, call, { ...m, destination: STRANGER })).toThrow(/MissingMaterial/);
          return;
        }
        const built = ethereumCallData(contract, s, call, { ...m, destination: STRANGER });
        const dictated = ethereumCall(contract, s, call, call.name === 'withdraw_owed' ? { ...m, destination: s.taker } : m);
        expect(built).toEqual(dictated);
        if (!built) return;
        // A destination handed in from outside never reaches the calldata.
        expect(built.data.toLowerCase()).not.toContain(STRANGER.slice(2));
        const decoded = decodeFunctionData({ abi: IXmrSwapAbi, data: built.data });
        if (call.name === 'push_owed') {
          expect(decoded.functionName).toBe('pushOwed');
          expect(String(decoded.args![1]).toLowerCase()).toBe(s.payout === 'other' ? ETH_PAYOUT : ETH_TAKER);
        }
        if (call.name === 'withdraw_owed') {
          expect(decoded.functionName).toBe('withdrawOwed');
          expect(String(decoded.args![1]).toLowerCase()).toBe(ETH_TAKER);
        }
      });
    }
  }
});
