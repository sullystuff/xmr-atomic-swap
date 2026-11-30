// The Ethereum client against the frozen ABI: calldata builders decoded back by viem, values,
// readers and error decoding over an injected EIP-1193 transport, events, the cursor watcher and
// the finality rule. Nothing here opens a socket.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { deadlinesOf } from '../src/machine/view.js';
import { ethSwapId, init, twinCommitments } from '@xmrswap/core-wasm';
import { type Address, ETH_ERROR_NAMES, ETH_SWAP_EVENT_NAMES, type Hex, IXmrSwapAbi } from '@xmrswap/protocol';
import { type Abi, decodeFunctionData, parseTransaction, recoverTransactionAddress, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ContractError, ETH_DEFAULT_MAX_FEE_PER_GAS, ETH_GAS_CAP, ETH_GAS_CAP_DEFAULT, ETH_GAS_ESTIMATE, ETH_MAKER_GAS, ETH_SEND_GAS_DEN, ETH_SEND_GAS_NUM, ETH_GAS_CEILING_FLOOR, ETH_GAS_CEILING_MULTIPLE, type EthGasFn, ethGasCeiling, ethGasLimit, ETH_SESSION_GAS, ETH_WATCHER_GAS, ethGasCap, ethMakerGasLimit, ETH_SESSION_GAS_MARGIN_PCT, ETH_SESSION_GAS_PER_CALL, EthereumClient, XmrSwapContract, contractErrorName, ethSessionBudget, secretToUint } from '../src/ethereum/client.js';
import type { EthSwapStruct } from '../src/machine/view.js';
import { quoteFromMessage, quoteMessage } from '../src/signing/eip712.js';
import { priceEthQuote } from '../src/registry/pricing.js';
import { FakeEthereum, FakeRevert } from '../src/testing/ethereum.js';
import { codeOf, hex, hex0x, unhex } from '../src/util.js';
import { repoRoot, rng, vector } from './helpers.js';

beforeAll(async () => {
  await init();
});

const frozenAbi = JSON.parse(readFileSync(path.join(repoRoot, 'interfaces/ethereum/IXmrSwap.abi.json'), 'utf8')) as Abi;
const v = vector('eip712');
const CONTRACT = v.domain.verifyingContract as Address;
const contract = new XmrSwapContract(CONTRACT);
const r = rng(11);
const b32 = () => r.bytes(32);
const addr = () => hex0x(r.bytes(20)) as Address;
const swapId = b32();
const decode = (data: Hex) => decodeFunctionData({ abi: frozenAbi, data });

describe('calldata builders against the frozen ABI', () => {
  const q = () => quoteFromMessage(v.cases[0].input.typed_data.message);
  const usdcQ = () => quoteFromMessage(v.cases.find((c: any) => c.name === 'quote-bound-usdc-a').input.typed_data.message);
  const sig = unhex(v.cases[0].output.signature);
  const keys = () => {
    const s = unhex(vector('twin').cases[2].input.s);
    const t = twinCommitments(s);
    return { spendPub: b32(), key: hex0x(t.keyAddr) as Address, key2: hex0x(t.keyAddr2) as Address, viewShare: b32(), encKey: b32(), makerEncVersion: 3, makerEncKey: b32() };
  };

  it('every function of the interface has a builder that viem decodes back', () => {
    const calls: Record<string, { data: Hex; value: bigint }> = {
      registerMaker: contract.registerMaker(addr(), addr(), b32()),
      setOperator: contract.setOperator(addr()),
      setPayout: contract.setPayout(addr()),
      setSolanaLink: contract.setSolanaLink(b32()),
      setPaused: contract.setPaused(true),
      bumpEpochs: contract.bumpEpochs(true, false),
      cancelQuote: contract.cancelQuote(42n),
      revokeApproval: contract.revokeApproval(b32()),
      approve: contract.approve(swapId, b32()),
      reject: contract.reject(swapId, b32(), 1),
      cancelPending: contract.cancelPending(swapId),
      expirePending: contract.expirePending(swapId),
      postNotice: contract.postNotice(swapId, b32(), r.bytes(104)),
      setReady: contract.setReady(swapId),
      abort: contract.abort(swapId),
      refundUnnoticed: contract.refundUnnoticed(swapId),
      expireUnnoticed: contract.expireUnnoticed(swapId),
      refund: contract.refund(swapId, unhex(vector('twin').cases[0].input.s)),
      claim: contract.claim(swapId, unhex(vector('twin').cases[1].input.s)),
      releaseDeposit: contract.releaseDeposit(swapId),
      withhold: contract.withhold(swapId, { txid: b32(), view: b32() }),
      splitDeposit: contract.splitDeposit(swapId),
      publishEvidence: contract.publishEvidence(swapId, b32(), b32()),
      withdrawOwed: contract.withdrawOwed(addr(), addr()),
      postMessage: contract.postMessage(addr(), swapId, r.bytes(900)),
      fund: contract.fund({ swapId, expectedOpen: b32(), key: addr(), key2: addr(), spendPub: b32(), viewShare: b32(), amount: 5n, token: '0x0000000000000000000000000000000000000000' }),
      lock: contract.lock({ quote: q(), sig, xmr: 2n * 10n ** 12n, amount: 121n * 10n ** 15n, maxPay: 122n * 10n ** 15n, swapNonce: r.bytes(16), sessionKey: addr(), sessionBudget: 7n, takerKeys: keys(), leaf: { index: 3, key: addr(), key2: addr(), spendPub: b32(), proof: [b32(), b32()] } }),
      take: contract.take({ quote: { ...q(), direction: 1 }, sig, xmr: 10n ** 12n, deposit: 9n, minReceive: 1n, swapNonce: r.bytes(16), sessionKey: addr(), sessionBudget: 7n, takerKeys: keys(), payout: addr(), maxFeeBps: 0 }),
      setFeeBps: contract.setFeeBps(5),
      freeze: contract.freeze(swapId),
      pushOwed: contract.pushOwed(addr(), addr()),
      setCaps: contract.setCaps(addr(), 5n, 50n),
      setCapsOn: contract.setCapsOn(false),
    };
    for (const [name, call] of Object.entries(calls)) {
      const d = decode(call.data);
      expect(d.functionName, name).toBe(name);
      expect((call as { to?: string }).to, name).toBe(CONTRACT);
    }
    // Nothing state-changing in the interface is left without a builder (withdrawTreasury is the treasury's own).
    const writes = (frozenAbi as readonly { type: string; name?: string; stateMutability?: string }[]).filter((f) => f.type === 'function' && f.stateMutability !== 'view' && f.stateMutability !== 'pure').map((f) => f.name!);
    expect(writes.filter((n) => !(n in calls)).sort()).toEqual(['withdrawTreasury']);
    expect(contract.encode('withdrawTreasury', [addr(), addr()]).data.slice(0, 10)).toBe(toFunctionSelector('withdrawTreasury(address,address)'));
    // The generated ABI the SDK uses is the frozen file.
    expect(JSON.parse(JSON.stringify(IXmrSwapAbi))).toEqual(frozenAbi);
  });

  it('lock: the quote, taker keys, leaf and value are exactly what was given', () => {
    const quote = q();
    const tk = keys();
    const nonce = r.bytes(16);
    const leaf = { index: 3, key: addr(), key2: addr(), spendPub: b32(), proof: [b32(), b32(), b32()] };
    const p = priceEthQuote(quote, 2n * 10n ** 12n);
    const call = contract.lock({ quote, sig, xmr: 2n * 10n ** 12n, amount: p.amount, maxPay: p.amount, swapNonce: nonce, sessionKey: '0x00000000000000000000000000000000000000aa', sessionBudget: 600n, takerKeys: tk, leaf });
    const a = decode(call.data).args as any[];
    // viem hands addresses back checksummed; compare in the canonical byte form.
    expect(quoteMessage(quoteFromMessage(a[0]))).toEqual(quoteMessage(quote));
    expect(a[1]).toBe(hex0x(sig));
    expect([a[2], a[3], a[4], a[6]]).toEqual([2n * 10n ** 12n, p.amount, hex0x(nonce), 600n]);
    expect(a[7]).toMatchObject({ spendPub: hex0x(tk.spendPub), viewShare: hex0x(tk.viewShare), encKey: hex0x(tk.encKey), makerEncVersion: 3, makerEncKey: hex0x(tk.makerEncKey) });
    expect((a[7].key as string).toLowerCase()).toBe(tk.key);
    expect(a[8]).toMatchObject({ index: 3, spendPub: hex0x(leaf.spendPub), proof: leaf.proof.map(hex0x) });
    // No approval presented: the empty approval and an empty signature.
    expect(BigInt(a[9].maker)).toBe(0n);
    expect(a[10]).toBe('0x');
    // ETH: msg.value == amount + sessionBudget.
    expect(call.value).toBe(p.amount + 600n);
    expect(codeOf(() => contract.lock({ quote, sig, xmr: 1n, amount: 2n, maxPay: 1n, swapNonce: nonce, sessionKey: addr(), sessionBudget: 0n, takerKeys: tk, leaf }))).toBe('PriceMoved');
    expect(codeOf(() => contract.lock({ quote, sig, xmr: 1n, amount: 1n, maxPay: 1n, swapNonce: r.bytes(15), sessionKey: addr(), sessionBudget: 0n, takerKeys: tk, leaf }))).toBe('BadNonce');
  });

  it('USDC: only the session budget travels as value; an approval is passed through', () => {
    const quote = usdcQ();
    const tk = keys();
    const approvalCase = v.cases.find((c: any) => c.name === 'approval-usdc-a');
    const approval = { approval: (await_approval(approvalCase)), sig: unhex(approvalCase.output.signature) };
    const leaf = { index: 0, key: addr(), key2: addr(), spendPub: b32(), proof: [b32()] };
    const call = contract.lock({ quote, sig, xmr: quote.minXmr, amount: 10n ** 9n, maxPay: 10n ** 9n, swapNonce: r.bytes(16), sessionKey: addr(), sessionBudget: 600n, takerKeys: tk, leaf, approval });
    expect(call.value).toBe(600n);
    const a = decode(call.data).args as any[];
    expect(a[9].approvalId).toBe(approvalCase.input.typed_data.message.approvalId);
    expect(a[10]).toBe(approvalCase.output.signature);
    const take = contract.take({ quote: { ...quote, direction: 1 }, sig, xmr: quote.minXmr, deposit: 77n, minReceive: 1n, swapNonce: r.bytes(16), sessionKey: addr(), sessionBudget: 600n, takerKeys: tk, payout: addr(), maxFeeBps: 3 });
    expect(take.value).toBe(600n);
    expect(contract.take({ quote: { ...q(), direction: 1 }, sig, xmr: 10n ** 12n, deposit: 77n, minReceive: 1n, swapNonce: r.bytes(16), sessionKey: addr(), sessionBudget: 600n, takerKeys: tk, payout: addr(), maxFeeBps: 0 }).value).toBe(677n);
    // fund: ETH carries the amount, USDC carries nothing.
    const f = { swapId, expectedOpen: b32(), key: addr(), key2: addr(), spendPub: b32(), viewShare: b32(), amount: 5n };
    expect(contract.fund({ ...f, token: '0x0000000000000000000000000000000000000000' }).value).toBe(5n);
    expect(contract.fund({ ...f, token: addr() }).value).toBe(0n);
  });

  it('a secret goes on the wire as the uint256 the twin check takes', () => {
    for (const c of vector('twin').cases.filter((c: any) => c.valid)) {
      const call = contract.claim(swapId, unhex(c.input.s));
      const [id, secret] = decode(call.data).args as [Hex, bigint];
      expect(id).toBe(hex0x(swapId));
      expect(secret.toString(16).padStart(64, '0'), c.name).toBe(c.input.secret_uint256);
      expect(secretToUint(unhex(c.input.s))).toBe(secret);
      expect(call.value).toBe(0n);
    }
    expect(codeOf(() => contract.refund(swapId, r.bytes(31)))).toBe('BadLength');
  });

  it('withhold without evidence passes zeros; notices and messages keep their size rules', () => {
    const [, txid, view] = decode(contract.withhold(swapId, null).data).args as Hex[];
    expect(BigInt(txid!)).toBe(0n);
    expect(BigInt(view!)).toBe(0n);
    expect(codeOf(() => contract.postNotice(swapId, b32(), r.bytes(105)))).toBe('BadNotice');
    expect(codeOf(() => contract.postMessage(addr(), null, r.bytes(901)))).toBe('MessageTooLarge');
    expect(BigInt((decode(contract.postMessage(addr(), null, r.bytes(4)).data).args as Hex[])[1]!)).toBe(0n);
    expect(codeOf(() => contract.approve(r.bytes(31), b32()))).toBe('BadLength');
    // Four calls, each sized as the dearest measured session-key call plus 25%.
    expect(ETH_SESSION_GAS_PER_CALL).toBe(273_000n);
    expect(ETH_SESSION_GAS_PER_CALL >= (ETH_SESSION_GAS.postNotice * (100n + ETH_SESSION_GAS_MARGIN_PCT)) / 100n).toBe(true);
    expect(Object.values(ETH_SESSION_GAS).every((g) => g <= ETH_SESSION_GAS.postNotice)).toBe(true);
    expect(ethSessionBudget(30_000_000_000n)).toBe(30_000_000_000n * 273_000n * 4n);
    expect(ethSessionBudget(1n, 100n, 2n)).toBe(200n);
  });

  it('swapId = keccak256(abi.encode(taker, bytes16 swapNonce))', () => {
    const c = v.cases.find((c: any) => c.name === 'swap-id');
    expect(hex0x(ethSwapId(unhex(c.input.taker), unhex(c.input.swap_nonce)))).toBe(c.output.swap_id);
  });
});

// The approval of a vector case, in the byte form the builders take.
import { approvalFromMessage } from '../src/signing/eip712.js';
function await_approval(c: any) {
  return approvalFromMessage(c.input.typed_data.message);
}

// ------------------------------------------------------------------ client over a fake transport

const zero32 = `0x${'00'.repeat(32)}` as Hex;
const zeroAddr = '0x0000000000000000000000000000000000000000' as Address;
function swapStruct(over: Partial<EthSwapStruct> = {}): EthSwapStruct {
  return {
    taker: '0x0f8183aefdf068dd8489b6edbf4e07965cf29246', maker: '0x0fbfe9b14731dddd51b145d6b23104e8bf7f676b', token: zeroAddr, sessionKey: '0x00000000000000000000000000000000000000aa', swapNonce: `0x${'12'.repeat(16)}`,
    state: 3, direction: 0, mode: 0, outcome: 255, depositState: 0, depth: 10, flags: 1, depBps: 100, makerEncVersion: 2,
    xmr: 2n * 10n ** 12n, amount: 121n * 10n ** 15n, deposit: 121n * 10n ** 13n, price: 605n * 10n ** 14n, noticeWindow: 1800, claimDelay: 10800, claimWindow: 5400,
    takerKey: '0x08f5cbc4564871f0ca60c9a36f99baadcbfea448', takerKey2: '0xa19f0f910d085afdfc10f9dd276097a093ddae40', takerSpendPub: `0x${'21'.repeat(32)}`,
    makerKey: '0x63fd156b26116a5a48ed7a292c96ce424c5f658b', makerKey2: '0x89c9348ff65ef528eac0648f8ed07c332f14cdaa', makerSpendPub: `0x${'22'.repeat(32)}`,
    lockerView: `0x${'23'.repeat(32)}`, takerEncKey: `0x${'24'.repeat(32)}`, makerEncKey: `0x${'25'.repeat(32)}`, noticeCommitment: `0x${'26'.repeat(32)}`, noticeCiphertext: `0x${'27'.repeat(104)}`,
    evidenceTxid: zero32, evidenceView: zero32, keyLeaf: `0x${'28'.repeat(32)}`, openHash: `0x${'29'.repeat(32)}`, revealed: 0n,
    tLock: 1_800_000_000n, tPendingDeadline: 1_800_000_120n, tActive: 1_800_000_020n, tNoteDeadline: 1_800_001_820n, tNotice: 1_800_000_120n, tCut: 1_800_004_020n, tClaimOpen: 1_800_010_920n, tReady: 0n, tClaimDeadline: 0n, tFinal: 1_800_604_800n, tRefund: 0n, tSettled: 0n,
    payout: zeroAddr, watcher: zeroAddr, freezeSecs: 0, tFreeze: 0n, feeBps: 0,
    ...over,
  };
}
const makerRecord = (over: Record<string, unknown> = {}) => ({
  operator: '0x19e76488e19f8ea6a4d6d87c28ff9080352ea347', payout: '0x00000000000000000000000000000000000000bb', quoteEpoch: 3, approvalEpoch: 2, paused: false, registeredAt: 5n,
  solanaOwner: `0x${'31'.repeat(32)}`, solanaOwnerNext: zero32, solanaOwnerNextAt: 0n, openPending: 1, responseSecsSum: 40n, counters: Array.from({ length: 40 }, (_, i) => i), ...over,
});

describe('EthereumClient over a fake transport', () => {
  it('S1: a lying endpoint cannot choose the chain a transaction is signed for, nor how much gas or fee it burns', async () => {
    const account = privateKeyToAccount(`0x${'0c'.repeat(32)}`);
    const fake = new FakeEthereum(CONTRACT);
    fake.views.setReady = () => undefined;
    fake.views.lock = () => `0x${'00'.repeat(32)}`;
    const call = new XmrSwapContract(CONTRACT).setReady(swapId);
    fake.gasEstimate = 64_000n;
    const signedTxs = () => fake.sentRaw.map((raw) => parseTransaction(raw));

    // No pin: nothing is signed, whatever the endpoint says its chain is.
    const unpinned = new EthereumClient({ transport: fake, contract: CONTRACT });
    expect(unpinned.chainId).toBe(null);
    await expect(unpinned.send(call, account)).rejects.toMatchObject({ code: 'ChainIdNotPinned' });
    expect(fake.sentRaw.length).toBe(0);
    // verifyChainId pins the caller's expectation (and refuses a second, different one).
    await unpinned.verifyChainId(31337);
    expect(unpinned.chainId).toBe(31337n);
    await expect(unpinned.verifyChainId(1)).rejects.toMatchObject({ code: 'WrongChain' });
    await unpinned.send(call, account);
    expect(signedTxs()[0]!.chainId).toBe(31337);

    // The endpoint now claims to be mainnet: a client pinned to 31337 signs nothing for it.
    const client = new EthereumClient({ transport: fake, contract: CONTRACT, chainId: 31337 });
    fake.chainId = 1n;
    await expect(client.send(call, account)).rejects.toMatchObject({ code: 'WrongChain' });
    expect(fake.sentRaw.length).toBe(1);
    // A client configured for mainnet never signs with the id an endpoint invents either.
    fake.chainId = 31337n;
    await expect(new EthereumClient({ transport: fake, contract: CONTRACT, chainId: 1 }).send(call, account)).rejects.toMatchObject({ code: 'WrongChain' });
    expect(fake.sentRaw.length).toBe(1);

    // The endpoint inflates its gas estimate to burn the key's balance: refused above the cap of the call.
    const cap = ethGasCap(call, CONTRACT);
    expect(cap).toBe(ethGasCeiling('setReady'));
    expect(cap).toBe(ETH_GAS_CEILING_FLOOR);
    fake.gasEstimate = 30_000_000n;
    await expect(client.send(call, account)).rejects.toMatchObject({ code: 'GasLimitTooHigh' });
    fake.gasEstimate = cap; // × 1.2 is over the cap
    await expect(client.send(call, account)).rejects.toMatchObject({ code: 'GasLimitTooHigh' });
    fake.gasEstimate = (cap * 10n) / 12n;
    await client.send(call, account);
    expect(signedTxs()[1]!.gas! <= cap).toBe(true);
    // A caller's own bound, per call or per client, replaces the default.
    await expect(client.send(call, account, { gasLimitCap: 50_000n })).rejects.toMatchObject({ code: 'GasLimitTooHigh' });
    // The refusal names the estimate, the limit it would have signed for and the cap.
    await expect(client.send(call, account, { gasLimitCap: 50_000n })).rejects.toThrow(new RegExp(`estimates ${fake.gasEstimate} gas; the limit to sign for would be ${(fake.gasEstimate * 12n) / 10n}, over the cap of 50000`));
    await expect(new EthereumClient({ transport: fake, contract: CONTRACT, chainId: 31337, gasLimitCap: 60_000n }).send(call, account)).rejects.toMatchObject({ code: 'GasLimitTooHigh' });
    // The rule. The cap is a sanity CEILING: twice what send requests in the worst measured state, at least 400,000.
    // What a call costs (gas used) and what one transaction reserves (ethGasLimit) are separate, realistic figures.
    for (const fn of Object.keys(ETH_GAS_ESTIMATE) as EthGasFn[]) {
      const requested = (ETH_GAS_ESTIMATE[fn] * ETH_SEND_GAS_NUM) / ETH_SEND_GAS_DEN;
      expect(ethGasCeiling(fn) >= requested * ETH_GAS_CEILING_MULTIPLE, fn).toBe(true);
      expect(ethGasCeiling(fn) >= ETH_GAS_CEILING_FLOOR, fn).toBe(true);
      expect(ETH_GAS_CAP[fn], fn).toBe(ethGasCeiling(fn));
      // The realistic limit covers the worst request with 15% and is far below the ceiling.
      expect(requested <= ethGasLimit(fn) && ethGasLimit(fn) * 100n >= requested * 115n, fn).toBe(true);
      expect(ethGasLimit(fn) * 3n <= ethGasCeiling(fn) * 2n, fn).toBe(true);
    }
    expect([ethGasCeiling('lock'), ethGasCeiling('take'), ethGasCeiling('fund'), ethGasCeiling('postNotice'), ethGasCeiling('claim'), ethGasCeiling('refund')]).toEqual([1_560_000n, 1_380_000n, 570_000n, 540_000n, 490_000n, 450_000n]);
    for (const fn of ['reject', 'releaseDeposit', 'expirePending', 'refundUnnoticed', 'splitDeposit', 'cancelPending', 'expireUnnoticed', 'withhold', 'freeze', 'pushOwed'] as const) expect(ethGasCeiling(fn), fn).toBe(400_000n);
    // BUG-7 of tests/e2e/BUGS.md: the estimates the end-to-end suite met are signed, with room.
    for (const [fn, estimate] of [['reject', 118_509n], ['releaseDeposit', 105_302n]] as const) expect(((estimate * 12n) / 10n) * 2n <= ethGasCeiling(fn), fn).toBe(true);
    // Gas used is never above the worst estimate, for every constant that records gas used.
    for (const [fn, used] of Object.entries({ ...ETH_SESSION_GAS, ...ETH_WATCHER_GAS, ...ETH_MAKER_GAS })) expect(used <= ETH_GAS_ESTIMATE[fn as EthGasFn], fn).toBe(true);
    // A cap handed to send by a maker is the ceiling, so it can never be below what send requests.
    for (const fn of Object.keys(ETH_MAKER_GAS) as (keyof typeof ETH_MAKER_GAS)[]) expect(ethMakerGasLimit(fn)).toBe(ethGasCeiling(fn));
    // Session budget: the per-call figure is at least the dearest session request, so four calls at the fee cap are always fundable.
    for (const fn of Object.keys(ETH_SESSION_GAS) as EthGasFn[]) expect((ETH_GAS_ESTIMATE[fn] * 12n) / 10n <= ETH_SESSION_GAS_PER_CALL, fn).toBe(true);
    expect([ethGasLimit('freeze'), ethGasLimit('pushOwed'), ethGasLimit('claim')]).toEqual([111_000n, 112_000n, 277_000n]);
    // A call to another address (a token approve) has the default cap.
    expect(ethGasCap({ to: addr(), data: call.data, value: 0n }, CONTRACT)).toBe(ETH_GAS_CAP_DEFAULT);

    // G2 of the daemon: a maker claim that anvil estimates at 199,883 is sent with the maker limit as its cap.
    fake.views.claim = () => undefined;
    const claim = new XmrSwapContract(CONTRACT).claim(swapId, unhex(vector('twin').cases[1].input.s));
    fake.gasEstimate = 199_883n;
    const before = fake.sentRaw.length;
    await client.send(claim, account, { secret: true, gasLimitCap: ethMakerGasLimit('claim') });
    expect(parseTransaction(fake.sentRaw[before]!).gas).toBe(239_859n);
    // A secret-bearing call is never refused by a caller's cap below the SDK's own limit for it...
    await client.send(claim, account, { secret: true, gasLimitCap: 234_875n });
    await new EthereumClient({ transport: fake, contract: CONTRACT, chainId: 31337, gasLimitCap: 100_000n }).send(claim, account, { secret: true });
    expect(fake.sentRaw.length).toBe(before + 3);
    // ...the SDK's ceiling still bounds it, and the refusal comes before anything is signed or broadcast.
    fake.gasEstimate = 500_000n;
    const requests = fake.requests.length;
    await expect(client.send(claim, account, { secret: true })).rejects.toThrow(/estimates 500000 gas; the limit to sign for would be 600000, over the cap of 490000/);
    expect(fake.sentRaw.length).toBe(before + 3);
    expect(fake.requests.slice(requests).map((q) => q.method)).toEqual(['eth_call', 'eth_estimateGas']);
    fake.sentRaw.length = before;

    // The endpoint reports an absurd base fee: refused above the default bound of 300 gwei, with no option set.
    fake.gasEstimate = 64_000n;
    fake.baseFeePerGas = 10n ** 15n;
    await expect(client.send(call, account)).rejects.toMatchObject({ code: 'FeeTooHigh' });
    fake.baseFeePerGas = (ETH_DEFAULT_MAX_FEE_PER_GAS - 1_000_000_000n) / 2n;
    await client.send(call, account);
    expect(signedTxs()[2]!.maxFeePerGas).toBe(ETH_DEFAULT_MAX_FEE_PER_GAS);
    await expect(client.send(call, account, { maxFeePerGas: ETH_DEFAULT_MAX_FEE_PER_GAS - 1n })).rejects.toMatchObject({ code: 'FeeTooHigh' });
    // A tip above the bound is refused too.
    fake.baseFeePerGas = 1n;
    await expect(client.send(call, account, { priorityFee: ETH_DEFAULT_MAX_FEE_PER_GAS + 1n })).rejects.toMatchObject({ code: 'FeeTooHigh' });
    // Whatever was signed: this chain, within gas cap × fee cap.
    expect(fake.sentRaw.length).toBe(3);
    for (const tx of signedTxs()) {
      expect(tx.chainId).toBe(31337);
      expect(tx.gas! * tx.maxFeePerGas! <= cap * ETH_DEFAULT_MAX_FEE_PER_GAS).toBe(true);
    }
    // eth_getBalance of the fake (S3).
    fake.balances.set(account.address.toLowerCase(), 5n);
    expect(await fake.request({ method: 'eth_getBalance', params: [account.address, 'latest'] })).toBe('0x5');
    expect(await fake.request({ method: 'eth_getBalance', params: [addr(), 'latest'] })).toBe('0x0');
  });

  const setup = () => {
    const fake = new FakeEthereum(CONTRACT);
    const client = new EthereumClient({ transport: fake, contract: CONTRACT, chainId: 31337 });
    return { fake, client };
  };

  it('checks the chain id and reads chain time from the block at the tag', async () => {
    const { fake, client } = setup();
    await client.verifyChainId(31337);
    await expect(client.verifyChainId(1)).rejects.toMatchObject({ code: 'WrongChain' });
    expect(await client.chainTime('finalized')).toBe(fake.block(90n).timestamp);
    expect(await client.chainTime('latest')).toBe(fake.block(100n).timestamp);
    expect(await client.blockNumber()).toBe(90n);
    await expect(client.chainTime(101n)).rejects.toMatchObject({ code: 'NoBlock' });
  });

  it('reads a swap at the finalized tag as a chain-neutral view; state 0 is "no such swap"', async () => {
    const { fake, client } = setup();
    fake.views.getSwap = ([id]) => (id === hex0x(swapId) ? swapStruct() : swapStruct({ state: 0 }));
    const s = await client.getSwap(swapId);
    expect(s).toMatchObject({ chain: 'ethereum', state: 3, direction: 0, amount: 121n * 10n ** 15n, wN: 1800, dC: 10800, wC: 5400, feeBps: 0, tClaimOpen: 1_800_010_920n, taker: '0x0f8183aefdf068dd8489b6edbf4e07965cf29246', asset: zeroAddr });
    expect(s!.noticeCt.length).toBe(104);
    expect(hex(s!.swapRef)).toBe(hex(swapId));
    expect(s!.eth).toMatchObject({ takerKey: '0x08f5cbc4564871f0ca60c9a36f99baadcbfea448' });
    expect(await client.getSwap(b32())).toBe(null);
    // A tag that predates the deployment answers with no data: "no such swap", and a named error for other reads.
    const real = fake.request.bind(fake);
    fake.request = async (a) => (a.method === 'eth_call' && a.params![1] === '0x1' ? '0x' : real(a));
    expect(await client.getSwap(swapId, 1n)).toBe(null);
    await expect(client.read('usdc', [], 1n)).rejects.toMatchObject({ code: 'NoContract' });
    fake.request = real;
    // State is read at `finalized` unless the caller says otherwise.
    const calls = fake.requests.filter((q) => q.method === 'eth_call');
    expect(calls.every((q) => q.params![1] === 'finalized')).toBe(true);
    await client.getSwap(swapId, 'latest');
    expect(fake.requests.at(-1)!.params![1]).toBe('latest');
  });

  it('reads the payout address, the watcher and the freeze fields; parked claim proceeds are the payout address\'s', async () => {
    const { fake, client } = setup();
    const taker = '0x0f8183aefdf068dd8489b6edbf4e07965cf29246';
    const fresh = '0x00000000000000000000000000000000000000f1';
    const watcher = '0x00000000000000000000000000000000000000e2';
    fake.views.getMaker = () => makerRecord();
    fake.views.owedOf = ([, account]) => (String(account).toLowerCase() === fresh ? 123n : String(account).toLowerCase() === taker ? 5n : 0n);
    // Direction A: no payout (zero on chain); the watcher named at lock; frozen.
    fake.views.getSwap = () => swapStruct({ state: 10, watcher: watcher.toUpperCase().replace('0X', '0x'), freezeSecs: 86_400, tFreeze: 1_800_004_500n });
    const a = (await client.getSwap(swapId))!;
    expect(a).toMatchObject({ state: 10, payout: 'none', payoutAddress: null, watcher: true, watcherAddress: watcher, wZ: 86_400, tFreeze: 1_800_004_500n });
    expect(deadlinesOf('ethereum', a).tFf).toBe(1_800_004_500n + 86_400n);
    // A freeze more than W_z before T_co never shortens the wait: T_ff is at least T_co.
    fake.views.getSwap = () => swapStruct({ state: 10, watcher, freezeSecs: 3_600, tFreeze: 1_800_000_200n });
    expect(deadlinesOf('ethereum', (await client.getSwap(swapId))!).tFf).toBe(1_800_010_920n);
    // Direction B, default payout: getSwap reports the taker.
    fake.views.getSwap = () => swapStruct({ direction: 1, state: 9, flags: 4, payout: taker });
    expect(await client.getSwap(swapId, 'finalized', true)).toMatchObject({ payout: 'taker', payoutAddress: taker, watcher: false, watcherAddress: null, owedTaker: 5n });
    // Direction B claimed to a fresh address: what is parked for the "taker side" is that address's balance.
    fake.views.getSwap = () => swapStruct({ direction: 1, state: 9, flags: 4, payout: fresh });
    expect(await client.getSwap(swapId, 'finalized', true)).toMatchObject({ payout: 'other', payoutAddress: fresh, owedTaker: 123n });
    // The same swap ended by the maker's refund (flags 4 | 8): the deposit is the taker's own.
    fake.views.getSwap = () => swapStruct({ direction: 1, state: 9, flags: 12, payout: fresh });
    expect(await client.getSwap(swapId, 'finalized', true)).toMatchObject({ payout: 'other', owedTaker: 5n });
  });

  it('reads parked payouts when asked', async () => {
    const { fake, client } = setup();
    fake.views.getSwap = () => swapStruct({ state: 9 });
    fake.views.getMaker = () => makerRecord();
    fake.views.owedOf = ([, account]) => (String(account).toLowerCase() === '0x0f8183aefdf068dd8489b6edbf4e07965cf29246' ? 5n : String(account).toLowerCase().endsWith('bb') ? 7n : 11n);
    const s = await client.getSwap(swapId, 'finalized', true);
    // Taker 5; maker side = payout 7 + operator 11 + owner 11 (parked payouts are keyed by account).
    expect([s!.owedTaker, s!.owedMaker]).toEqual([5n, 29n]);
    expect(await client.owedFor(zeroAddr, '0x0f8183aefdf068dd8489b6edbf4e07965cf29246', '0x0fbfe9b14731dddd51b145d6b23104e8bf7f676b')).toMatchObject({ taker: 5n, payout: 7n, operator: 11n, owner: 11n });
  });

  it('reads the registry: maker, counters, key use, cancellations, a taker\'s swaps', async () => {
    const { fake, client } = setup();
    fake.views.getMaker = ([m]) => (String(m).toLowerCase().endsWith('aa') ? makerRecord({ operator: zeroAddr }) : makerRecord());
    const m = await client.getMaker('0x0fbfe9b14731dddd51b145d6b23104e8bf7f676b');
    expect(m).toMatchObject({ operator: '0x19e76488e19f8ea6a4d6d87c28ff9080352ea347', quoteEpoch: 3, approvalEpoch: 2, paused: false, openPending: 1, responseSecsSum: 40n });
    expect(m!.counters[8]).toBe(8);
    expect(await client.getMaker('0x00000000000000000000000000000000000000aa')).toBe(null);
    fake.views.counters = () => Array.from({ length: 40 }, (_, i) => 2 * i);
    expect((await client.counters(addr()))[32]).toBe(64);
    fake.views.isKeyUsed = ([, k]) => String(k).toLowerCase().endsWith('01');
    expect(await client.isKeyUsed(addr(), '0x0000000000000000000000000000000000000001')).toBe(true);
    expect(await client.isKeyUsed(addr(), '0x0000000000000000000000000000000000000002')).toBe(false);
    fake.views.isQuoteCancelled = ([, id]) => id === 42n;
    expect(await client.isQuoteCancelled(addr(), 42n)).toBe(true);
    fake.views.isApprovalRevoked = () => false;
    expect(await client.isApprovalRevoked(addr(), b32())).toBe(false);
    fake.views.volumeOf = () => [9n, 1n];
    expect(await client.volumeOf(addr(), zeroAddr)).toEqual({ volume: 9n, withheldVolume: 1n });
    fake.views.usdc = () => '0xf9ab76450f884b429b2c128ac26fca8c2efdd5f5';
    expect(await client.usdc()).toBe('0xf9ab76450f884b429b2c128ac26fca8c2efdd5f5');
    // swapsOf pages until a short page: the resume path that needs no logs.
    const ids = Array.from({ length: 5 }, () => hex0x(b32()));
    fake.views.swapsOf = ([, from, count]) => ids.slice(Number(from), Number(from) + Number(count));
    expect(await client.swapsOf(addr(), 'finalized', 2n)).toEqual(ids);
  });

  it('decodes custom errors from a simulation; a secret that would revert is known before it is sent', async () => {
    const { fake, client } = setup();
    let refuse: string | null = 'TooLate';
    fake.views.refund = () => {
      if (refuse) throw new FakeRevert(refuse);
      return undefined;
    };
    const call = contract.refund(swapId, unhex(vector('twin').cases[0].input.s));
    const err = await client.simulate(call, addr()).catch((e) => e);
    expect(err).toBeInstanceOf(ContractError);
    expect(err.code).toBe('TooLate');
    refuse = 'BadSecret';
    await expect(client.simulate(call, addr())).rejects.toMatchObject({ code: 'BadSecret' });
    refuse = null;
    await expect(client.simulate(call, addr())).resolves.toBeUndefined();
    // Simulation runs on `latest` (the state it would execute on) and names the sender.
    const last = fake.requests.at(-1)!;
    expect(last.params![1]).toBe('latest');
    expect((last.params![0] as { from: string }).from).toMatch(/^0x/);
    // Every custom error of the interface decodes by name.
    for (const name of ETH_ERROR_NAMES) {
      fake.views.getSwap = () => {
        throw new FakeRevert(name);
      };
      await expect(client.read('getSwap', [zero32])).rejects.toMatchObject({ code: name });
    }
    expect(contractErrorName('0x12345678')).toBe(null);
    expect(contractErrorName(undefined)).toBe(null);
  });

  it('send: simulates first, never signs a secret that would revert, caps the fee, uses the private relay for secrets', async () => {
    const { fake, client } = setup();
    const account = privateKeyToAccount(v.operator_private_key);
    const secret = unhex(vector('twin').cases[0].input.s);
    const call = contract.claim(swapId, secret);
    let refuse: string | null = 'TooLate';
    fake.views.claim = () => {
      if (refuse) throw new FakeRevert(refuse);
      return undefined;
    };
    await expect(client.send(call, account, { secret: true })).rejects.toMatchObject({ code: 'TooLate' });
    // Nothing was estimated, signed or broadcast: the secret never left the process.
    expect(fake.sentRaw.length).toBe(0);
    expect(fake.requests.some((q) => q.method === 'eth_estimateGas' || q.method === 'eth_sendRawTransaction')).toBe(false);

    refuse = null;
    fake.nonces.set(account.address.toLowerCase(), 7);
    const hash = await client.send(call, account, { secret: true });
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    const raw = fake.sentRaw[0]!;
    const tx = parseTransaction(raw);
    expect(tx).toMatchObject({ type: 'eip1559', chainId: 31337, nonce: 7, data: call.data, gas: 120_000n, maxFeePerGas: 21_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    expect(tx.to!.toLowerCase()).toBe(CONTRACT);
    expect((await recoverTransactionAddress({ serializedTransaction: raw as never })).toLowerCase()).toBe(v.operator);
    // A value-bearing call carries its value.
    fake.views.fund = () => undefined;
    await client.send(contract.fund({ swapId, expectedOpen: b32(), key: addr(), key2: addr(), spendPub: b32(), viewShare: b32(), amount: 5n, token: zeroAddr }), account);
    expect(parseTransaction(fake.sentRaw[1]!).value).toBe(5n);

    // A fee above the cap is refused before signing.
    const capped = new EthereumClient({ transport: fake, contract: CONTRACT, chainId: 31337, maxFeePerGas: 20_000_000_000n });
    await expect(capped.send(call, account, { secret: true })).rejects.toMatchObject({ code: 'FeeTooHigh' });
    expect(fake.sentRaw.length).toBe(2);

    // With a private relay configured, the secret goes there and only there; other calls go to the public endpoint.
    const priv = new FakeEthereum(CONTRACT);
    const withRelay = new EthereumClient({ transport: fake, contract: CONTRACT, chainId: 31337, privateTransport: priv });
    await withRelay.send(call, account, { secret: true });
    expect(priv.sentRaw.length).toBe(1);
    expect(fake.sentRaw.length).toBe(2);
    fake.views.setReady = () => undefined;
    fake.gasEstimate = 64_000n;
    await withRelay.send(contract.setReady(swapId), account);
    expect(priv.sentRaw.length).toBe(1);
    expect(fake.sentRaw.length).toBe(3);
  });

  it('decodes events, filters by swap and maker, and ignores other contracts', async () => {
    const { fake, client } = setup();
    const maker = '0x0fbfe9b14731dddd51b145d6b23104e8bf7f676b' as Address;
    const id = hex0x(swapId);
    fake.emit('Approved', { swapId: id, maker, counter: 2 }, 80n);
    fake.emit('NoticePosted', { swapId: id, maker, counter: 6, commitment: zero32, ciphertext: `0x${'27'.repeat(104)}`, late: false }, 81n);
    fake.emit('Claimed', { swapId: hex0x(b32()), maker: addr(), counter: 8, secret: 7n, paid: 100n, fee: 1n }, 82n);
    fake.emit('Refunded', { swapId: id, maker, counter: 21, secret: 5n, depositHeld: true }, 95n);
    fake.logs.push({ ...fake.logs[0]!, address: addr() });
    const all = await client.getEvents({ fromBlock: 0n, toBlock: 'latest' });
    expect(all.map((e) => e.name)).toEqual(['Approved', 'NoticePosted', 'Claimed', 'Refunded']);
    expect(all[3]).toMatchObject({ name: 'Refunded', args: { counter: 21, secret: 5n, depositHeld: true }, blockNumber: 95n });
    const mine = await client.getEvents({ fromBlock: 0n, toBlock: 'finalized' }, { swapId });
    expect(mine.map((e) => e.name)).toEqual(['Approved', 'NoticePosted']);
    expect((await client.getEvents({ fromBlock: 0n, toBlock: 'latest' }, { maker })).length).toBe(3);
    expect((await client.getEvents({ fromBlock: 82n, toBlock: 82n })).map((e) => e.name)).toEqual(['Claimed']);
    for (const name of ETH_SWAP_EVENT_NAMES) expect((frozenAbi as readonly { type: string; name?: string }[]).some((e) => e.type === 'event' && e.name === name), name).toBe(true);
  });

  it('follows events from a stored cursor up to the finalized block, in bounded ranges', async () => {
    const { fake, client } = setup();
    const maker = addr();
    for (const n of [10n, 40n, 89n, 90n, 91n, 99n]) fake.emit('ReadySet', { swapId: hex0x(b32()), maker, counter: 7 }, n);
    const seen: bigint[] = [];
    const w = client.watchEvents((e) => seen.push(e.blockNumber), { fromBlock: 20n, maxRange: 25n });
    await w.poll();
    // Nothing above `finalized` is reported: it could still be reorged away.
    expect(seen).toEqual([40n, 89n, 90n]);
    expect(w.cursor).toBe(91n);
    const ranges = fake.requests.filter((q) => q.method === 'eth_getLogs').map((q) => [BigInt((q.params![0] as any).fromBlock), BigInt((q.params![0] as any).toBlock)]);
    expect(ranges).toEqual([[20n, 44n], [45n, 69n], [70n, 90n]]);
    await w.poll();
    expect(seen.length).toBe(3);
    fake.finalized = 99n;
    await w.poll();
    expect(seen).toEqual([40n, 89n, 90n, 91n, 99n]);
    expect(w.cursor).toBe(100n);
  });

  it('reads the Message fallback transport', async () => {
    const { fake, client } = setup();
    const to = addr();
    fake.emit('Message', { from: addr(), to, swapId: zero32, payload: '0x585301' }, 50n);
    fake.emit('Message', { from: addr(), to: addr(), swapId: zero32, payload: '0x585302' }, 51n);
    const got = await client.listMessages(to, { fromBlock: 0n, toBlock: 'finalized' });
    expect(got.map((m) => hex(m.payload))).toEqual(['585301']);
  });

  it('"finalized" needs the block at or below the tag and a receipt hash that is still canonical', async () => {
    const { fake, client } = setup();
    const tx = `0x${'cd'.repeat(32)}` as Hex;
    expect(await client.isFinal(tx)).toBe(false);
    const receipt = (n: bigint) => ({ blockNumber: `0x${n.toString(16)}` as Hex, blockHash: fake.block(n).hash, status: '0x1' as Hex });
    fake.receipts.set(tx, receipt(95n));
    // Mined, but above the finalized tag.
    expect(await client.isFinal(tx)).toBe(false);
    fake.finalized = 95n;
    expect(await client.isFinal(tx)).toBe(true);
    // A reorg replaced that block: the receipt's hash is no longer canonical.
    fake.reorg(95n, `0x${'ee'.repeat(32)}`);
    expect(await client.isFinal(tx)).toBe(false);
    fake.receipts.set(tx, { ...receipt(94n), status: '0x0' });
    await expect(client.isFinal(tx)).rejects.toMatchObject({ code: 'TransactionReverted' });
  });
});
