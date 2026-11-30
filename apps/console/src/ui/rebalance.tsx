/** Rebalancing: the settings in effect (defaults included), the bridge check, and redeeming wXMR left in the wallet. */
import { useState } from 'react';
import { ApiFailure, describeError } from '../api/client.js';
import type { BridgeProbe, RebalanceX, RedeemHeldResult } from '../api/extensions.js';
import { useClient } from '../api/hooks.js';
import { VENUE_LABEL } from '../lib/config/schema.js';
import { BRIDGE_NO_ENABLED, BRIDGE_NOT_LISTED, type EffectiveRebalance, type EffectiveSetting } from '../lib/rebalance.js';
import { fmtUnits } from '../lib/format.js';
import { Badge, Button, Card, ConfirmButton, Id, Notice, Time } from './kit.js';

const venueName = (v: string): string => (VENUE_LABEL as Record<string, string>)[v] ?? v;
const MODE_WORDS: Record<string, string> = { approve: 'Approve each refill', auto: 'Automatic', alert: 'Alert only' };

function show(s: EffectiveSetting): string {
  if (Array.isArray(s.value)) return s.value.length === 0 ? 'none' : s.value.map(venueName).join(', then ');
  if (typeof s.value === 'boolean') return s.value ? 'yes' : 'no';
  if (s.key === 'rebalance.mode') return MODE_WORDS[String(s.value)] ?? String(s.value);
  return typeof s.value === 'number' ? `${s.value.toLocaleString('en-US')}${s.unit === '%' ? '%' : s.unit ? ` ${s.unit}` : ''}` : String(s.value);
}

/** What the rebalancer runs with: each value, and whether the file or the default supplies it. */
export function EffectiveSettings({ eff }: { eff: EffectiveRebalance }) {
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

/**
 * The wXMR bridge: a read-only check of the live bridge against what this software expects, and
 * the action for wXMR the maker is left holding.
 */
export function BridgeCard({ r, onDone }: { r: RebalanceX; onDone: () => void }) {
  const client = useClient();
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<BridgeProbe | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [redeeming, setRedeeming] = useState(false);
  const [redeemed, setRedeemed] = useState<{ tone: 'ok' | 'bad' | 'info'; title: string; body: React.ReactNode } | null>(null);
  const held = r.wxmr_held;
  const check = (): void => {
    setProbing(true);
    setProbeError(null);
    client.probeBridge().then(
      (p) => {
        setProbing(false);
        setProbe(p);
      },
      (e: unknown) => {
        setProbing(false);
        setProbe(null);
        setProbeError(describeError(e));
      },
    );
  };
  const redeem = (): void => {
    setRedeeming(true);
    setRedeemed(null);
    client.redeemHeld().then(
      (x: RedeemHeldResult) => {
        setRedeeming(false);
        setRedeemed({
          tone: 'ok',
          title: 'Sent to redemption.',
          body: (
            <>
              {x.redeemed !== undefined ? `${fmtUnits(x.redeemed, 12, 6)} wXMR was sent to the bridge for redemption. ` : ''}
              {(x.txs ?? []).map((t) => (
                <span key={t.id}>
                  <Id value={t.id} /> ({t.status}){' '}
                </span>
              ))}
              {x.detail ?? 'The XMR arrives in the inventory wallet once the bridge pays it out; the refill appears under In transit until then.'}
            </>
          ),
        });
        onDone();
      },
      (e: unknown) => {
        setRedeeming(false);
        const code = e instanceof ApiFailure ? e.code : '';
        if (code === 'nothing_held') setRedeemed({ tone: 'info', title: 'No wXMR is held.', body: 'There is nothing to redeem.' });
        else if (code === 'dry_run') setRedeemed({ tone: 'bad', title: 'Not redeemed: dry run.', body: describeError(e) });
        else setRedeemed({ tone: 'bad', title: 'Not redeemed.', body: describeError(e) });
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
        <span className="muted">Read-only: it reads the bridge’s accounts on Solana and compares them with what this software expects. No transaction is built and nothing is signed.</span>
      </div>
      {probeError ? (
        <div style={{ marginTop: 8 }} data-testid="probe-error">
          <Notice tone="bad" title="The bridge could not be checked.">
            {probeError}
          </Notice>
        </div>
      ) : null}
      {probe ? (
        <div style={{ marginTop: 10 }} data-testid="probe-result" data-ok={probe.ok}>
          <Notice tone={probe.ok ? (probe.checks.some((c) => c.status === 'warn') ? 'warn' : 'ok') : 'bad'} title={probe.ok ? (probe.checks.some((c) => c.status === 'warn') ? 'No check failed, but some differ from what was expected: read them.' : 'No check failed.') : 'At least one check failed: do not run refills through the bridge.'}>
            Checked <Time at={probe.checked_at} /> for wallet <Id value={probe.wallet} /> against program <Id value={probe.program} />. A clean check shows that the deployed program, its accounts and this software agree; it does not prove that a redemption will be paid.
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
                {probe.checks.map((c, i) => (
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
      ) : null}

      <h4 className="subhead" style={{ marginTop: 14 }}>
        wXMR left in your wallet
      </h4>
      <p data-testid="wxmr-held">
        {held === undefined ? (
          <span className="muted">This daemon does not report how much wXMR the wallet holds.</span>
        ) : BigInt(held) === 0n ? (
          'None. Each piece is redeemed as soon as it is bought, unless a redemption was cancelled.'
        ) : (
          <>
            <strong>{fmtUnits(held, 12, 6)} wXMR</strong> is in the operator wallet. It got there when a redemption was cancelled or stalled: a cancel returns wXMR, not USDC, and the bridge keeps its fee.
          </>
        )}
      </p>
      <div className="row">
        <ConfirmButton label="Redeem held wXMR" busy={redeeming} disabled={held !== undefined && BigInt(held) === 0n} onConfirm={redeem}>
          Send the wXMR the wallet holds to the bridge for redemption again, paid out as XMR to your inventory wallet. The bridge charges its redemption fee again, and once it marks a redemption as sending it can no longer be cancelled.
        </ConfirmButton>
        <span className="muted">The daemon signs with its operator key; the payout address is your own inventory wallet.</span>
      </div>
      {redeemed ? (
        <div style={{ marginTop: 8 }} data-testid="redeem-result">
          <Notice tone={redeemed.tone} title={redeemed.title}>
            {redeemed.body}
          </Notice>
        </div>
      ) : null}
    </Card>
  );
}
