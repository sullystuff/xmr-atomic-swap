/** The protocol fee in plain words: in force per chain, on one offer, and pinned into one swap. */
import { useState } from 'react';
import { MARKET_CHAIN } from '@xmrswap/protocol';
import type { ChainFeeX, OfferViewX, SwapSummaryX } from '../api/extensions.js';
import { describeError } from '../api/client.js';
import { useClient } from '../api/hooks.js';
import { chainLabel } from '../lib/config/schema.js';
import { patchConfig } from '../lib/config/patch.js';
import { setPath } from '../lib/config/toml.js';
import { bpsPct, feeOfAmount, makerNet, offerFee } from '../lib/fee.js';
import { MARKET_LABEL, fmtMarketAmount, fmtPct, fmtTime } from '../lib/format.js';
import { Badge, ConfirmButton } from './kit.js';

const WHO_PAYS = 'When a taker buys XMR from you, you pay it: it comes off the amount you receive. When a taker sells XMR to you, the taker pays it out of what it receives.';

/** The fee in force and its ceiling, per chain. */
export function ProtocolFeeNote({ fees }: { fees: readonly ChainFeeX[] | undefined }) {
  if (fees === undefined || fees.length === 0) {
    return (
      <p className="muted" data-testid="protocol-fee">
        Protocol fee: {fees === undefined ? 'this daemon does not report it.' : 'no chain is connected, so it cannot be read.'}
      </p>
    );
  }
  const allNone = fees.every((f) => f.fee_bps === 0);
  const ceilings = [...new Set(fees.map((f) => f.max_fee_bps))];
  if (allNone && ceilings.length === 1) {
    return (
      <p data-testid="protocol-fee" data-fee="0">
        Protocol fee: none during the beta (the project owner can set up to {bpsPct(ceilings[0] as number)}).
      </p>
    );
  }
  return (
    <div data-testid="protocol-fee" data-fee={Math.max(...fees.map((f) => f.fee_bps ?? 0))}>
      <ul className="plain" aria-label="Protocol fee per chain" style={{ margin: 0, paddingLeft: 16 }}>
        {fees.map((f) => (
          <li key={f.chain} data-chain={f.chain}>
            Protocol fee on {chainLabel(f.chain)}:{' '}
            {f.fee_bps === null ? (
              <>
                <Badge tone="warn">Not readable</Badge> the fee in force could not be read from the chain{f.reason ? ` (${f.reason})` : ''}; nothing is published there until it can
              </>
            ) : f.fee_bps === 0 ? (
              'none during the beta'
            ) : (
              <strong>{bpsPct(f.fee_bps)}</strong>
            )}{' '}
            (the project owner can set up to {bpsPct(f.max_fee_bps)}).
            {typeof f.seen_changed_at === 'number' && typeof f.previous_fee_bps === 'number' ? (
              <span className="muted">
                {' '}
                The daemon saw the fee change from {f.previous_fee_bps === 0 ? 'none' : bpsPct(f.previous_fee_bps)} at {fmtTime(f.seen_changed_at)} (its own observation, not a time read from the chain).
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {fees.some((f) => (f.fee_bps ?? 0) > 0) ? <p style={{ marginTop: 6 }}>{WHO_PAYS} A swap keeps the fee it opened with.</p> : null}
    </div>
  );
}

/** Under an offer's price: what the maker keeps once the fee in force is paid. Nothing at fee 0. */
export function OfferNetLine({ o, fees }: { o: OfferViewX; fees: readonly ChainFeeX[] | undefined }) {
  const f = offerFee(o, fees);
  if (f.feeBps === null || f.feeBps === 0) return null;
  if (!f.makerPays) {
    return (
      <div className="muted" data-testid="offer-net">
        the taker pays the {bpsPct(f.feeBps)} protocol fee out of what it receives
      </div>
    );
  }
  const net = makerNet(o, f.feeBps);
  if (net === null) return null;
  return (
    <div className="muted" data-testid="offer-net">
      the published price includes the {bpsPct(f.feeBps)} protocol fee you pay: you keep {fmtMarketAmount(o.market, net.net, 4)}, {net.overReferencePct >= 0 ? '+' : '−'}
      {fmtPct(Math.abs(net.overReferencePct), 2)} over the reference, which is your deviation
    </div>
  );
}

/** Beside an offer's terms: the highest fee it accepts. */
export function OfferFeeLimit({ o, fees }: { o: OfferViewX; fees: readonly ChainFeeX[] | undefined }) {
  const f = offerFee(o, fees);
  if (!f.makerPays || f.limitBps === undefined) return null;
  return (
    <div className="muted" data-testid="fee-limit">
      {f.limitBps === null ? 'protocol fee: follows the current fee' : `protocol fee: accepts up to ${bpsPct(f.limitBps)}`}
    </div>
  );
}

/**
 * An offer whose limit is below the fee in force: the two numbers, what it means, and the one
 * action. Accepting writes the new limit into the configuration through the daemon's own
 * validate-and-save; leaving it is doing nothing.
 */
export function FeeAboveLimit({ o, fees, onSaved }: { o: OfferViewX; fees: readonly ChainFeeX[] | undefined; onSaved: () => void }) {
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const f = offerFee(o, fees);
  if (!f.above || f.feeBps === null || typeof f.limitBps !== 'number') {
    return outcome ? (
      <div className={outcome.ok ? 'msg' : 'msg error'} role="status" data-testid="fee-accept-outcome">
        {outcome.text}
      </div>
    ) : null;
  }
  const fee = f.feeBps;
  const key = `markets.${o.market}.${o.direction}.max_fee_bps`;
  return (
    <div className="msg warning" data-testid="fee-above-limit" style={{ whiteSpace: 'normal', minWidth: '26ch' }}>
      The protocol fee on {chainLabel(MARKET_CHAIN[o.market])} is now {bpsPct(fee)}; this offer accepts at most {bpsPct(f.limitBps)}. The daemon has withdrawn it: takers’ locks against it are refused until you accept the new fee, and it returns by itself if the fee drops back to your limit. Your limit is never raised for you.
      <div className="row" style={{ marginTop: 6 }}>
        <ConfirmButton
          label={`Accept ${bpsPct(fee)}`}
          small
          busy={busy}
          onConfirm={() => {
            setBusy(true);
            setOutcome(null);
            patchConfig(client, (c) => setPath(c, key, fee)).then(
              () => {
                setBusy(false);
                setOutcome({ ok: true, text: `Saved: ${MARKET_LABEL[o.market]} now accepts a protocol fee up to ${bpsPct(fee)}.` });
                onSaved();
              },
              (e: unknown) => {
                setBusy(false);
                setOutcome({ ok: false, text: `Not saved: ${describeError(e)}` });
              },
            );
          }}
        >
          Raise this offer’s limit to {bpsPct(fee)} ({key} = {fee}). From then on you pay {bpsPct(fee)} of the amount on each swap a taker opens against it. It stays your limit: a later rise above {bpsPct(fee)} stops the offer again.
        </ConfirmButton>
        <span className="muted">Or leave it: the offer takes no new swaps while the fee stays above your limit.</span>
      </div>
      {outcome ? (
        <div className="msg error" role="alert" data-testid="fee-accept-outcome">
          {outcome.text}
        </div>
      ) : null}
    </div>
  );
}

/** The fee one swap opened with, and what it comes to. Every figure is the swap's own, never the fee in force now. */
export function SwapFee({ s }: { s: Pick<SwapSummaryX, 'fee_bps' | 'fee' | 'amount' | 'deposit' | 'market' | 'direction'> }) {
  if (typeof s.fee_bps !== 'number') return <span className="muted">not reported</span>;
  if (s.fee_bps === 0) return <span data-testid="swap-fee">None: this swap opened with no protocol fee.</span>;
  // The daemon's own figures when it sends them; otherwise the protocol's rounding on the swap's pinned rate.
  const fee = s.fee ? BigInt(s.fee.amount) : feeOfAmount(s.amount, s.fee_bps);
  const payer = s.fee ? s.fee.payer : s.direction === 'A' ? 'maker' : 'taker';
  const pays = s.fee ? BigInt(s.fee.claim_pays) : payer === 'maker' ? BigInt(s.amount) - fee : BigInt(s.amount) - fee + BigInt(s.deposit);
  return (
    <span data-testid="swap-fee">
      {bpsPct(s.fee_bps)}, fixed when the swap opened: {fmtMarketAmount(s.market, fee, 9)}.{' '}
      {payer === 'maker' ? `You pay it: a claim brings you ${fmtMarketAmount(s.market, pays, 9)}.` : `The taker pays it: a claim brings it ${fmtMarketAmount(s.market, pays, 9)}, its deposit included.`}
    </span>
  );
}
