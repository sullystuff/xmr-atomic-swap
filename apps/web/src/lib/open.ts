/**
 * Opening swaps (SPEC 4.4, 5.3, 6.4, 8.6): one `lock` or `take`, or a wave of them, built by
 * the SDK's open plans and signed by the user's wallet. This is the only step of a swap that
 * needs a wallet prompt; everything after it is signed by the per-swap session key.
 */
import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import type { Address, AssetCaps, ChainName } from '@xmrswap/protocol';
import {
  type EthereumClient,
  MakerHttp,
  type SignedSolApproval,
  type SolanaClient,
  type SwapView,
  TransportUnavailable,
  blobRouteAvailable,
  capsAfterOpen,
  directEndpoint,
  ethQuoteProblem,
  ethSessionBudget,
  fetchPool,
  fetchProof,
  hex0x,
  leafArgument,
  newSwapNonce,
  FeeAboveMax,
  formatFeeBps,
  isFeeAboveMax,
  offerProblem,
  pickLeaf,
  planEthereumOpen,
  planSolanaOpen,
  relayEndpoint,
  takerSwapKeys,
  unhex,
  uploadOwnProof,
  verifyFundedShare,
} from '@xmrswap/sdk';
import { encodeFunctionData, erc20Abi } from 'viem';
import { capErrorText } from './caps.js';
import { FEE_ABOVE_MAKER_LIMIT, type OfferRow, type UpgradeStatus, feeAboveMakerLimitText } from './market.js';
import type { EthereumPort, SolanaPort } from './ports.js';
import { type Settings, relayUrlOf } from './settings.js';

export class OpenRefused extends Error {}

/**
 * The open was refused for the protocol fee (Amendment 2, `FeeAboveMax`): the fee in force is above
 * what the fee's payer accepted. Selling XMR the payer is the taker and its limit is the fee shown
 * on the review screen, so this means the fee was raised between review and signing: nothing was
 * sent, and the page shows the new fee and asks again. Buying, the payer is the maker.
 */
export class FeeRefused extends OpenRefused {
  constructor(
    readonly payer: 'maker' | 'taker',
    /** The fee now in force, when known. */
    readonly feeBps: number | null,
    /** The payer's limit: the fee the taker reviewed, or the maker's offer limit. */
    readonly maxFeeBps: number | null,
  ) {
    super(
      payer === 'taker'
        ? `The protocol fee was raised while you were reviewing${feeBps !== null && maxFeeBps !== null ? `: it is now ${formatFeeBps(feeBps)}, and you agreed to ${maxFeeBps === 0 ? 'none' : formatFeeBps(maxFeeBps)}` : ''}. Nothing was sent. Review the new figures and confirm again.`
        : `${feeBps !== null && maxFeeBps !== null ? feeAboveMakerLimitText(feeBps, maxFeeBps) : FEE_ABOVE_MAKER_LIMIT} Nothing was locked.`,
    );
  }
}
/** Turn the SDK's or the chain's fee refusal into `FeeRefused`; `null` for anything else. */
export function feeRefusal(e: unknown, direction: number, reviewed: { feeBps?: number | null; maxFeeBps?: number | null } = {}): FeeRefused | null {
  if (e instanceof FeeRefused) return e;
  if (!isFeeAboveMax(e)) return null;
  const x = e instanceof FeeAboveMax ? e : null;
  return new FeeRefused(direction === 0 ? 'maker' : 'taker', x?.feeBps ?? reviewed.feeBps ?? null, x?.maxFeeBps ?? reviewed.maxFeeBps ?? null);
}

const PROBLEM: Readonly<Record<string, string>> = {
  Paused: 'The maker paused new swaps a moment ago. Nothing was locked.',
  OfferDisabled: 'The maker switched this offer off a moment ago. Nothing was locked.',
  OfferStale: 'This offer lapsed: the maker has not refreshed it. Nothing was locked.',
  TermsChanged: 'The maker changed the terms of this offer after you reviewed them. Nothing was locked; review the new terms.',
  SeqTooOld: 'The maker changed this offer after you reviewed it. Nothing was locked; review it again.',
  FeeAboveMax: `${FEE_ABOVE_MAKER_LIMIT} Nothing was locked.`,
};

export interface SolanaLeg {
  row: OfferRow;
  xmr: bigint;
  /** Direction B: where the claim pays (default: the taker's own wallet). Checked with `payoutProblem` by the caller. */
  payout?: string;
  /** Direction B, USDC, the payout has no token account: its rent, added to the session budget so the claim creates it. */
  payoutTokenRent?: bigint;
  /** Direction A: the watcher key to name. */
  watcher?: string | null;
  /** A nonce reserved beforehand, so the swap's reference was known (and written to the recovery file) before this open. Never reused. */
  swapNonce?: Uint8Array;
  /** Direction B: the protocol fee shown on the review screen, in basis points. It is the taker's limit: a higher fee in force refuses the take. */
  maxFeeBps?: number;
}

/** Build the open plans of a set of Solana legs against the offers and the caps as they stand now, refusing any whose terms changed since review. */
export async function planSolanaLegs(client: SolanaClient, taker: string, seed: Uint8Array, legs: readonly SolanaLeg[], slippageBps: number, approvals: (makerPda: string) => SignedSolApproval | undefined) {
  const now = await client.chainTime();
  const rent0 = await client.transport.getMinimumBalanceForRentExemption(0);
  // The caps are read at the state the open executes on, and shared by the legs of this wave.
  const caps = new Map<number, AssetCaps>();
  // The fee in force, read at the state the open executes on (never assumed, never taken from the review screen).
  const fee = await client.getFee();
  const plans = [];
  for (const leg of legs) {
    if (!('offer' in leg.row.source)) throw new OpenRefused('Not a Solana offer.');
    const reviewed = leg.row.source.offer;
    const makerPda = leg.row.maker.pda;
    const maker = await client.getMaker(makerPda);
    const offer = await client.getOffer(makerPda, reviewed.asset, reviewed.direction);
    if (!maker || !offer) throw new OpenRefused('This offer is gone from the registry. Nothing was locked.');
    const problem = offerProblem(offer, maker, now, { termsHash: reviewed.termsHash, feeBps: fee.feeBps });
    if (problem === 'FeeAboveMax') throw new FeeRefused('maker', fee.feeBps, offer.maxFeeBps);
    if (problem) throw new OpenRefused(PROBLEM[problem] ?? `The offer cannot be locked against (${problem}). Nothing was locked.`);
    const approval = approvals(makerPda);
    if (offer.mode === 2 && !approval) throw new OpenRefused('This maker only accepts takers it approved in advance. Ask for an approval on the maker page first. Nothing was locked.');
    if (!caps.has(offer.asset)) caps.set(offer.asset, await client.getCaps(offer.asset, 'confirmed'));
    let plan;
    try {
      plan = planSolanaOpen({
        program: client.program,
        taker,
        makerPda,
        maker,
        seed,
        xmr: leg.xmr,
        source: { offer },
        slippageBps,
        rentExemptMinimum: rent0,
        caps: caps.get(offer.asset)!,
        ...(approval ? { approval } : {}),
        ...(leg.payout ? { payout: leg.payout } : {}),
        ...(leg.payoutTokenRent ? { payoutTokenRent: leg.payoutTokenRent } : {}),
        ...(leg.watcher ? { watcher: leg.watcher } : {}),
        ...(leg.swapNonce ? { swapNonce: leg.swapNonce } : {}),
        fee,
        // Selling, the taker pays the fee: its limit is exactly what it reviewed, so a raise is refused, not absorbed.
        ...(offer.direction === 1 ? { maxFeeBps: leg.maxFeeBps ?? fee.feeBps } : {}),
      });
    } catch (e) {
      const refused = feeRefusal(e, offer.direction, { feeBps: fee.feeBps, maxFeeBps: offer.direction === 1 ? (leg.maxFeeBps ?? null) : offer.maxFeeBps });
      if (refused) throw refused;
      const text = capErrorText(e, caps.get(offer.asset), leg.row.market, leg.row.direction);
      if (text) throw new OpenRefused(text);
      throw e;
    }
    caps.set(offer.asset, capsAfterOpen(caps.get(offer.asset)!, plan.direction, plan.amount, plan.deposit));
    plans.push(plan);
  }
  return plans;
}

/**
 * Open Solana legs, grouped into transactions as the router packed them (SPEC 4.10: two SOL legs
 * per transaction, one USDC leg). One wallet prompt per transaction. Returns the swaps that
 * opened; a group the wallet refused or the program rejected opens nothing and is reported.
 */
export async function openSolanaWave(port: SolanaPort, taker: string, seed: Uint8Array, legs: readonly SolanaLeg[], groups: readonly number[][], slippageBps: number, approvals: (makerPda: string) => SignedSolApproval | undefined = () => undefined): Promise<{ opened: (SwapView | null)[]; errors: (string | null)[] }> {
  const plans = await planSolanaLegs(port.client, taker, seed, legs, slippageBps, approvals);
  const opened: (SwapView | null)[] = legs.map(() => null);
  const errors: (string | null)[] = legs.map(() => null);
  for (const group of groups) {
    const ixs: TransactionInstruction[] = group.flatMap((i) => plans[i]!.instructions);
    try {
      await port.sendWithWallet(ixs);
      for (const i of group) opened[i] = await port.client.getSwap(plans[i]!.swapPda);
    } catch (e) {
      // The chain's own cap refusal (the caps moved between the plan and the transaction) is said as what it is.
      // The chain's own refusal (the fee or the caps moved between the plan and the transaction) is said as what it is.
      for (const i of group) errors[i] = feeRefusal(e, legs[i]!.row.direction, { maxFeeBps: legs[i]!.maxFeeBps ?? null })?.message ?? capErrorText(e, undefined, legs[i]!.row.market, legs[i]!.row.direction) ?? (e instanceof Error ? e.message : String(e));
      // A single swap: the caller shows the new fee and asks again, so it gets the refusal itself.
      if (legs.length === 1 && isFeeAboveMax(e)) throw feeRefusal(e, legs[group[0]!]!.row.direction, { maxFeeBps: legs[group[0]!]!.maxFeeBps ?? null })!;
    }
  }
  return { opened, errors };
}

// ------------------------------------------------------------------ Ethereum

/** The route to a maker's blob endpoint (pool leaves and DLEQ proofs) in the current connection mode, or `null`. */
export function makerHttp(maker: OfferRow['maker'], settings: Settings): MakerHttp | null {
  if (settings.mode === 'tor-direct' && maker.onion) return new MakerHttp(directEndpoint(`http://${maker.onion}`));
  const relay = relayUrlOf(settings);
  const route = blobRouteAvailable({ onion: maker.onion ?? '', contacts: maker.solana.contacts }, relay);
  if (route === 'relay' && relay && maker.onion) return new MakerHttp(relayEndpoint(relay, maker.onion));
  if (route === 'https' && maker.blobEndpoint) return new MakerHttp(directEndpoint(maker.blobEndpoint));
  return null;
}

export const NO_BLOB_ROUTE = 'Ethereum swaps need the maker\'s key proofs, which are too large for any chain. Neither the relay nor a direct route to this maker\'s endpoint is available in the current connection mode, so nothing can be locked. Switch to a relay mode in Settings.';

export async function openEthereum(port: EthereumPort, taker: Address, seed: Uint8Array, row: OfferRow, xmr: bigint, slippageBps: number, settings: Settings, extra: { payout?: string; watcher?: string | null; swapNonce?: Uint8Array; maxFeeBps?: number } = {}): Promise<SwapView> {
  if (!('quote' in row.source)) throw new OpenRefused('Not an Ethereum quote.');
  const { quote, sig } = row.source;
  const client: EthereumClient = port.client;
  const http = makerHttp(row.maker, settings);
  if (!http) throw new OpenRefused(NO_BLOB_ROUTE);
  if (!row.maker.ethereum) throw new OpenRefused('This maker has no Ethereum registration.');
  const d = { chainId: settings.ethereumChainId, contract: settings.contract as Address };
  const now = await client.chainTime('latest');
  const rec = row.maker.ethereum.record;
  const cancelled = await client.isQuoteCancelled(row.maker.ethereum.address, quote.quoteId, 'latest');
  // The fee in force, read at the state the open executes on.
  const fee = await client.getFee('latest');
  const problem = await ethQuoteProblem(d, quote, sig, { operator: rec.operator, quoteEpoch: rec.quoteEpoch, approvalEpoch: rec.approvalEpoch, paused: rec.paused }, { now, direction: row.direction, sender: taker, cancelled, feeBps: fee.feeBps });
  if (problem === 'FeeAboveMax') throw new FeeRefused('maker', fee.feeBps, quote.maxFeeBps);
  if (problem) throw new OpenRefused(`This quote can no longer be used (${problem}). Nothing was locked; refresh the offers.`);

  const swapNonce = extra.swapNonce ?? newSwapNonce();
  const keys = takerSwapKeys(seed, 'ethereum', swapNonce);
  // The maker checks our proof before it approves or funds; without it the swap is rejected.
  await uploadOwnProof(http, keys.spend);
  let leaf;
  if (row.direction === 0) {
    const pool = await fetchPool(http, quote.keyRoot);
    const picked = await pickLeaf(pool, { isKeyUsed: (k) => client.isKeyUsed(row.maker.ethereum!.address, k, 'latest') });
    // Never lock against a share whose proof does not verify: the claim could not be checked.
    await fetchProof(http, { spendPub: picked.spendPub, keyAddr: picked.key, keyAddr2: picked.key2 }, [keys.spendPub]);
    leaf = leafArgument(pool, picked);
  }
  const sessionBudget = await ethereumSessionBudget(client);
  const token0 = hex0x(quote.token) as Address;
  const caps = await client.capsOf(token0, 'latest');
  let plan;
  try {
    plan = planEthereumOpen({ contract: client.contract, taker, quote, sig, maker: { encKeyVersion: row.maker.solana.encKeyVersion, encKey: row.maker.solana.encKey }, seed, swapNonce, xmr, slippageBps, sessionBudget, caps, ...(leaf ? { leaf } : {}), ...(extra.payout ? { payout: extra.payout as Address } : {}), ...(extra.watcher ? { watcher: extra.watcher as Address } : {}), fee, ...(row.direction === 1 ? { maxFeeBps: extra.maxFeeBps ?? fee.feeBps } : {}) });
  } catch (e) {
    const refused = feeRefusal(e, row.direction, { feeBps: fee.feeBps, maxFeeBps: row.direction === 1 ? (extra.maxFeeBps ?? null) : quote.maxFeeBps });
    if (refused) throw refused;
    const text = capErrorText(e, caps, row.market, row.direction);
    if (text) throw new OpenRefused(text);
    throw e;
  }
  const token = hex0x(quote.token) as Address;
  if (row.market === 'usdc_eth') {
    const need = row.direction === 0 ? plan.limit : plan.deposit;
    const allowanceHex = (await client.transport.request({ method: 'eth_call', params: [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [taker, client.contract.address] }) }, 'latest'] })) as string;
    if (BigInt(allowanceHex) < need) await port.sendWithWallet({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [client.contract.address, need] }), value: 0n });
  }
  try {
    await port.sendWithWallet(plan.call);
  } catch (e) {
    // The fee was raised between the plan and the transaction: the simulation refuses it and nothing is sent.
    const refused = feeRefusal(e, row.direction, { maxFeeBps: plan.maxFeeBps });
    if (refused) throw refused;
    throw e;
  }
  const view = await client.getSwap(plan.swapId, 'latest', true);
  if (!view) throw new Error('The lock was sent but the swap cannot be read yet. Open Activity: it will appear there.');
  return view;
}

/** What the lock forwards to the session key on Ethereum: four calls at twice the base fee plus a tip. What is left is swept back to the taker. */
export async function ethereumSessionBudget(client: EthereumClient): Promise<bigint> {
  const base = BigInt(((await client.transport.request({ method: 'eth_getBlockByNumber', params: ['latest', false] })) as { baseFeePerGas?: string }).baseFeePerGas ?? '0x0');
  return ethSessionBudget(base * 2n + 2_000_000_000n);
}

/** The outcome of one attempt to check the maker's proof: verified, proven wrong, or not obtainable right now (and why). */
export type ProofResult = { ok: true } | { ok: false } | { retry: string };

/**
 * Ethereum direction B: the maker's proof for the share it funded with (SPEC 6.4). A proof that
 * does not verify is final for that swap; everything else (no route, not served yet, the relay
 * or the maker not answering) is a condition to show and retry.
 */
export async function checkFundedShare(s: SwapView, http: MakerHttp | null): Promise<ProofResult> {
  if (!http) return { retry: 'There is no route to the maker\'s proof endpoint in the current connection mode (a relay or the maker\'s HTTPS endpoint is needed)' };
  let blob: Uint8Array | null;
  try {
    blob = await http.getDleq(Array.from(s.makerSpendPub, (b) => b.toString(16).padStart(2, '0')).join(''));
  } catch (e) {
    if (e instanceof TransportUnavailable) return { retry: e.relayError ? `The relay refused the proof download (${e.relayError})` : 'The relay or the maker\'s endpoint did not answer' };
    return { retry: e instanceof Error ? e.message : String(e) };
  }
  if (!blob) return { retry: 'The maker\'s endpoint is not serving the proof for this share yet' };
  try {
    verifyFundedShare(blob, s);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

// ------------------------------------------------------------------ upgrade status (SPEC 8.5 item 10, 8.2 "Status")

const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';

/** Whether the Solana program can still be upgraded: the upgrade authority in its ProgramData account. */
export async function solanaUpgradeStatus(client: SolanaClient): Promise<UpgradeStatus> {
  try {
    const program = await client.transport.getAccount(client.programId);
    if (!program) return { frozen: null, authority: null };
    if (program.owner !== UPGRADEABLE_LOADER) return { frozen: true, authority: null };
    const programData = new PublicKey(program.data.slice(4, 36)).toBase58();
    const data = (await client.transport.getAccount(programData))?.data;
    if (!data || data.length < 13) return { frozen: null, authority: null };
    if (data[12] === 0) return { frozen: true, authority: null };
    return { frozen: false, authority: new PublicKey(data.slice(13, 45)).toBase58() };
  } catch {
    return { frozen: null, authority: null };
  }
}

/** Whether the Ethereum contract can still be upgraded: `owner()` of the proxy (zero once ownership is renounced). */
export async function ethereumUpgradeStatus(client: EthereumClient): Promise<UpgradeStatus> {
  try {
    const r = (await client.transport.request({ method: 'eth_call', params: [{ to: client.contract.address, data: '0x8da5cb5b' }, 'latest'] })) as string;
    if (!/^0x[0-9a-fA-F]{64}$/.test(r)) return { frozen: null, authority: null };
    const owner = `0x${r.slice(26)}`;
    return /^0x0{40}$/.test(owner) ? { frozen: true, authority: null } : { frozen: false, authority: owner };
  } catch {
    return { frozen: null, authority: null };
  }
}

export const chainOfRow = (r: OfferRow): ChainName => r.chain;
export { unhex };
