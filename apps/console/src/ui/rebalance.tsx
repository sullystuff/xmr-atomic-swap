/** Rebalancing: the settings in effect (defaults included), the bridge check, and redeeming wXMR left in the wallet. */
import { useState } from 'react';
import { ApiFailure, describeError } from '../api/client.js';
import type { BridgeProbe, RebalanceX, RedeemView } from '../api/extensions.js';
import { useClient } from '../api/hooks.js';
import { VENUE_LABEL } from '../lib/config/schema.js';
import { BRIDGE_NO_ENABLED, BRIDGE_NOT_LISTED, type EffectiveRebalance, type EffectiveSetting } from '../lib/rebalance.js';
import { fmtTime, fmtUnits, fmtUsd } from '../lib/format.js';
import { Badge, Button, Card, ConfirmButton, Id, Notice, Time } from './kit.js';

const venueName = (v: string): string => (VENUE_LABEL as Record<string, string>)[v] ?? v;
const MODE_WORDS: Record<string, string> = { approve: 'Approve each refill', auto: 'Automatic', alert: 'Alert only' };

function show(s: EffectiveSetting): string {
  if (Array.isArray(s.value)) return s.value.length === 0 ? 'none' : s.value.map(venueName).join(', then ');
  if (typeof s.value === 'boolean') return s.value ? 'yes' : 'no';
  if (s.key === 'rebalance.mode') return MODE_WORDS[String(s.value)] ?? String(s.value);
  return typeof s.value === 'number' ? `${s.value.toLocaleString('en-US')}${s.unit === '%' ? '%' : s.unit ? ` ${s.unit}` : ''}` : String(s.value);
}

const LIMIT_OF: Record<string, keyof NonNullable<RebalanceX['limits']>> = {
  'rebalance.max_cost_pct': 'max_cost_pct',
  'rebalance.routing.max_per_tx_usd': 'max_per_tx_usd',
  'rebalance.routing.max_per_day_usd': 'max_per_day_usd',
  'rebalance.test_transfer_usd': 'test_transfer_usd',
  'rebalance.venues.wxmr_bridge.max_wxmr_held': 'max_wxmr_held',
  'rebalance.venues.wxmr_bridge.redeem_immediately': 'redeem_immediately',
  'rebalance.venues.wxmr_bridge.require_heartbeat': 'require_heartbeat',
};
/** A setting with the value the daemon reports as in force (`limits`, `priority`, `mode`, the in-transit cap), when it reports one. */
function inForce(s: EffectiveSetting, r: RebalanceX): EffectiveSetting {
  const limit = LIMIT_OF[s.key];
  const v = limit ? r.limits?.[limit] : s.key === 'rebalance.routing.priority' ? r.priority : s.key === 'rebalance.mode' ? r.mode : s.key === 'rebalance.max_in_transit_usd' ? r.max_in_transit_usd : s.key === 'rebalance.venues' ? r.venues.filter((x) => x.enabled).map((x) => x.id) : undefined;
  return v === undefined || v === null ? s : { ...s, value: v };
}

/** What the rebalancer runs with: each value, and whether the file or the default supplies it. */
export function EffectiveSettings({ eff: fromFile, r }: { eff: EffectiveRebalance; r?: RebalanceX }) {
  // The daemon's own figures are what is in force; the file says only where each comes from.
  const eff = r ? { ...fromFile, settings: fromFile.settings.map((s) => inForce(s, r)) } : fromFile;
  const defaults = eff.settings.filter((s) => s.fromDefault).length;
  return (
    <Card
      title="Settings in effect"
      note={
        eff.noVenueTables
          ? 'Your file lists no venue, so the default applies: the wXMR bridge alone. Every limit your file does not name takes the default shown.'
          : defaults > 0
            ? 'Your file lists its own venues and is read exactly as written. A limit it does not name takes the default shown.'
            : 'Every value here comes from your file.'
      }
      flush
    >
      <div className="table-wrap">
        <table className="tbl" aria-label="Rebalancing settings in effect">
          <thead>
            <tr>
              <th scope="col">Setting</th>
              <th scope="col">In effect</th>
              <th scope="col">From</th>
            </tr>
          </thead>
          <tbody>
            {eff.settings.map((s) => (
              <tr key={s.key} data-default={s.fromDefault}>
                <th scope="row">
                  {s.label}
                  <div className="muted mono" style={{ fontWeight: 400 }}>
                    {s.key}
                  </div>
                </th>
                <td>{show(s)}</td>
                <td>{s.fromDefault ? <Badge tone="info">Default</Badge> : <Badge>Your file</Badge>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** The warnings that follow from the file alone, in the rebalancer's words where it has them. */
export function RebalanceWarnings({ eff, r }: { eff: EffectiveRebalance; r: RebalanceX }) {
  const allow = r.allowlist;
  const none = allow ? (['xmr', 'sol', 'eth'] as const).filter((k) => (allow[k] ?? []).length === 0) : [];
  return (
    <>
      {eff.bridgeNotListed || eff.bridgeNoEnabled ? (
        <Notice tone="warn" title="Your file lists venues but not the wXMR bridge.">
          <span data-testid="bridge-not-listed">
            {eff.bridgeNotListed ? BRIDGE_NOT_LISTED : BRIDGE_NO_ENABLED}. A file with any venue table is read exactly as written, so the default venue is not added for you. To use the bridge, switch it on under Configuration, Rebalancing.
          </span>
        </Notice>
      ) : null}
      {allow && none.length === 3 ? (
        <Notice tone="bad" title="The address allow-list is empty: nothing can be paid out.">
          <span data-testid="allowlist-empty">
            A refill pays out only to an address on the allow-list, and the daemon has none of your own to supply. Every refill is refused until you list your XMR, SOL and ETH addresses under <a href="#/config/rebalance">Configuration, Rebalancing</a>.
          </span>
        </Notice>
      ) : allow && none.length > 0 ? (
        <Notice tone="warn" title={`No ${none.map((k) => k.toUpperCase()).join(' or ')} address is on the allow-list.`}>
          <span data-testid="allowlist-empty">
            Nothing can be paid out in {none.map((k) => k.toUpperCase()).join(' or ')} until you list an address of your own under <a href="#/config/rebalance">Configuration, Rebalancing</a>.
          </span>
        </Notice>
      ) : null}
    </>
  );
}

const PROBE_TONE = { ok: 'ok', info: 'info', warn: 'warn', fail: 'bad' } as const;
const PROBE_WORD = { ok: 'As expected', info: 'To read', warn: 'Differs', fail: 'Failed' } as const;
const REDEEM_STATE: Record<RedeemView['state'], { label: string; tone?: 'ok' | 'warn' | 'bad' | 'info' }> = {
  awaiting_approval: { label: 'Waiting for your approval', tone: 'warn' },
  redeeming: { label: 'With the bridge', tone: 'info' },
  done: { label: 'Redeemed', tone: 'ok' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled' },
};
/** Why the daemon refused, from its code (its A35); its own sentence follows. */
const REFUSED: Record<string, string> = {
  probe_failed: 'The bridge check failed, so nothing is sent through the bridge.',
  venue_unavailable: 'The wXMR bridge is not available: it is off in the settings, or the daemon has no Solana connection for it.',
  alert_mode: 'The bridge is in alert-only mode: nothing is moved.',
  nothing_held: 'The wallet holds no wXMR to redeem.',
  over_cap: 'It would go over one of your caps.',
  no_price: 'There is no reference price for XMR, so the caps cannot be applied.',
  no_own_address: 'The daemon knows no XMR address of your own to pay out to.',
  not_awaiting_approval: 'It is no longer waiting for approval.',
  dry_run: 'Dry run: nothing is sent.',
};
export function refusalWords(e: unknown): string {
  const code = e instanceof ApiFailure ? e.code : '';
  const own = REFUSED[code];
  return own ? `${own} ${describeError(e)}` : describeError(e);
}

/** One probe report: the verdict, each check with expected against found, and what it cannot tell. */
function ProbeReport({ probe }: { probe: BridgeProbe }) {
  const warned = probe.checks.some((c) => c.status === 'warn');
  return (
    <div style={{ marginTop: 10 }} data-testid="probe-result" data-ok={probe.ok}>
      <Notice
        tone={probe.ok ? (warned ? 'warn' : 'ok') : 'bad'}
        title={probe.ok ? (warned ? 'No check failed, but some differ from what was expected: read them.' : 'No check failed.') : 'The bridge check failed: refills and redemptions through the bridge are blocked until it passes.'}
      >
        Checked {fmtTime(probe.checked_at)} for wallet <Id value={probe.wallet} /> against program <Id value={probe.program} />. A clean check shows that the deployed program, its accounts and this software agree; it does not prove that a redemption will be paid.
      </Notice>
      <div className="table-wrap" style={{ marginTop: 8 }}>
        <table className="tbl" aria-label="Bridge checks">
          <thead>
            <tr>
              <th scope="col">Check</th>
              <th scope="col">Result</th>
              <th scope="col">Expected</th>
              <th scope="col">Found</th>
            </tr>
          </thead>
          <tbody>
            {/* What failed comes first: it is what blocks. */}
            {[...probe.checks.filter((c) => c.status === 'fail'), ...probe.checks.filter((c) => c.status !== 'fail')].map((c, i) => (
              <tr key={`${c.id}-${i}`} data-status={c.status} className={c.status === 'fail' || c.status === 'warn' ? 'attention' : undefined}>
                <th scope="row" className="mono">
                  {c.id}
                </th>
                <td>
                  <Badge tone={PROBE_TONE[c.status] ?? 'info'}>{PROBE_WORD[c.status] ?? c.status}</Badge>
                </td>
                <td style={{ overflowWrap: 'anywhere' }}>{c.expected ?? <span className="muted">nothing to compare</span>}</td>
                <td style={{ overflowWrap: 'anywhere' }}>{c.found}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {probe.not_checked.length > 0 ? (
        <>
          <h4 className="subhead" style={{ marginTop: 8 }}>
            What this check cannot tell
          </h4>
          <ul aria-label="Not checked" style={{ margin: 0, paddingLeft: 18 }}>
            {probe.not_checked.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

/**
 * The wXMR bridge: the read-only check of the live bridge against what this software expects
 * (the daemon's last report, or a new one on request), and redeeming wXMR the maker is left
 * holding, which is a proposal the maker approves or cancels like a refill.
 */
export function BridgeCard({ r, onDone }: { r: RebalanceX; onDone: () => void }) {
  const client = useClient();
  const [probing, setProbing] = useState(false);
  const [fresh, setFresh] = useState<BridgeProbe | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ tone: 'ok' | 'bad' | 'info' | 'warn'; title: string; body: React.ReactNode } | null>(null);
  // The newest report: one made here, or the daemon's own (it also checks by itself before the first refill).
  const last = r.bridge_probe ?? null;
  const probe = fresh && (!last || fresh.checked_at >= last.checked_at) ? fresh : last;
  const redeems = r.redeems ?? [];
  const check = (): void => {
    setProbing(true);
    setProbeError(null);
    client.probeBridge().then(
      (p) => {
        setProbing(false);
        setFresh(p);
        onDone();
      },
      (e: unknown) => {
        setProbing(false);
        setProbeError(refusalWords(e));
      },
    );
  };
  const said = (v: RedeemView): void => {
    const amount = `${fmtUnits(v.wxmr, 12, 6)} wXMR`;
    const cut = v.requested_wxmr !== v.wxmr ? ` Your per-refill cap cut it from ${fmtUnits(v.requested_wxmr, 12, 6)} wXMR; the rest is not sent later by itself.` : '';
    if (v.outcome === 'pending' || v.state === 'awaiting_approval') setOutcome({ tone: 'warn', title: 'Proposed, not sent.', body: `Redeeming ${amount} waits for your approval below. Nothing is sent until you approve it.${cut}` });
    else if (v.state === 'cancelled') setOutcome({ tone: 'info', title: 'Cancelled.', body: `The redemption of ${amount} was not sent; the wXMR stays in the wallet.` });
    else if (v.state === 'failed') setOutcome({ tone: 'bad', title: 'The redemption failed.', body: v.detail ?? 'The bridge did not take it.' });
    else setOutcome({ tone: 'ok', title: v.state === 'done' ? 'Redeemed.' : 'Sent to the bridge.', body: `${amount} is ${v.state === 'done' ? 'redeemed' : 'with the bridge for redemption'}, paid out as XMR to ${v.payout_address}.${cut}${v.detail ? ` ${v.detail}` : ''}` });
  };
  const act = (key: string, call: () => Promise<RedeemView>): void => {
    setBusy(key);
    setOutcome(null);
    call().then(
      (v) => {
        setBusy(null);
        said(v);
        onDone();
      },
      (e: unknown) => {
        setBusy(null);
        const code = e instanceof ApiFailure ? e.code : '';
        setOutcome({ tone: code === 'nothing_held' ? 'info' : 'bad', title: code === 'nothing_held' ? 'No wXMR is held.' : 'Not redeemed.', body: refusalWords(e) });
        // A refusal for a failed check leaves a new report with the daemon: show it.
        onDone();
      },
    );
  };
  return (
    <Card title="wXMR bridge" note="The default refill venue: USDC or SOL buys wXMR on Solana, and the bridge redeems it for XMR to your inventory wallet.">
      <div data-testid="bridge-never-run">
        <Notice tone="warn" title="No refill has ever been run against the live bridge from this software.">
          The bridge adapter was built from the bridge’s published interface and tested against a model of it, not the bridge itself. Check the bridge below and read every line; then make your first refill a small one.
        </Notice>
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <Button busy={probing} onClick={check}>
          Check the bridge
        </Button>
        <span className="muted">
          Read-only: it reads the bridge’s accounts on Solana and compares them with what this software expects. No transaction is built and nothing is signed. The daemon runs the same check by itself before the first refill or redemption through the bridge, and again whenever the bridge’s heartbeat check fails.
        </span>
      </div>
      {probeError ? (
        <div style={{ marginTop: 8 }} data-testid="probe-error">
          <Notice tone="bad" title="The bridge could not be checked.">
            {probeError}
          </Notice>
        </div>
      ) : null}
      {probe ? (
        <ProbeReport probe={probe} />
      ) : (
        <p className="muted" style={{ marginTop: 8 }} data-testid="probe-none">
          The bridge has not been checked yet.
        </p>
      )}

      <h4 className="subhead" style={{ marginTop: 14 }}>
        wXMR left in your wallet
      </h4>
      <p>
        wXMR stays in the operator wallet when a redemption was cancelled or stalled (a cancel returns wXMR, not USDC, and the bridge keeps its fee), or when it was bought with “redeem at once” off. Redeeming it is a proposal like a refill: under the same caps and allow-list, and in approve mode nothing is sent until you approve it.
      </p>
      <div className="row">
        <ConfirmButton label="Redeem held wXMR" busy={busy === 'propose'} onConfirm={() => act('propose', () => client.redeemHeld())}>
          Propose sending all the wXMR the wallet holds to the bridge for redemption, paid out as XMR to your own inventory address. The bridge charges its redemption fee again, and once it marks a redemption as sending it can no longer be cancelled.
        </ConfirmButton>
        <span className="muted">The daemon reads the wallet’s wXMR itself; with none, it says so.</span>
      </div>
      {outcome ? (
        <div style={{ marginTop: 8 }} data-testid="redeem-result">
          <Notice tone={outcome.tone} title={outcome.title}>
            {outcome.body}
          </Notice>
        </div>
      ) : null}
      {redeems.length > 0 ? (
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table className="tbl" aria-label="Redemptions of held wXMR">
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col" className="num">
                  wXMR
                </th>
                <th scope="col">Pays out to</th>
                <th scope="col">State</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {redeems.map((v) => (
                <tr key={v.id} data-state={v.state} className={v.state === 'awaiting_approval' ? 'attention' : undefined}>
                  <th scope="row">
                    <Time at={v.started_at} />
                  </th>
                  <td className="num">
                    {fmtUnits(v.wxmr, 12, 6)}
                    <div className="muted">about {fmtUsd(v.value_usd, 0)}</div>
                  </td>
                  <td>
                    <Id value={v.payout_address} />
                  </td>
                  <td>
                    {REDEEM_STATE[v.state]?.tone ? <Badge tone={REDEEM_STATE[v.state].tone as 'ok'}>{REDEEM_STATE[v.state].label}</Badge> : <Badge>{REDEEM_STATE[v.state]?.label ?? v.state}</Badge>}
                    {v.received ? <div className="muted">{fmtUnits(v.received, 12, 6)} XMR received</div> : null}
                    {v.detail ? <div className="muted">{v.detail}</div> : null}
                    {v.txids.map((t) => (
                      <div key={t}>
                        <Id value={t} />
                      </div>
                    ))}
                  </td>
                  <td>
                    {v.state === 'awaiting_approval' ? (
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <ConfirmButton label="Approve redemption" variant="primary" small busy={busy === `approve:${v.id}`} onConfirm={() => act(`approve:${v.id}`, () => client.approveRedeem(v.id))}>
                          Send {fmtUnits(v.wxmr, 12, 6)} wXMR to the bridge for redemption, paid out as XMR to {v.payout_address}. The daemon checks the bridge first and sends nothing if a check fails.
                        </ConfirmButton>
                        <Button small busy={busy === `cancel:${v.id}`} onClick={() => act(`cancel:${v.id}`, () => client.cancelRedeem(v.id))}>
                          Decline
                        </Button>
                      </span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </Card>
  );
}
