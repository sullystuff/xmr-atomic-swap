# WP9 maker console: deviations, interpretations and requests

Built to `docs/SPEC.md` 8.1 against the frozen `@xmrswap/protocol` daemon-API types, with a mock
daemon (`src/mock/`, `server/`) standing in for WP8. Nothing outside `apps/console/` was edited.

## Deviations from the specification

1. **WebSocket authentication.** The console sends the bearer token as `?token=` on the socket
   URL, which the real daemon accepts (its A1).
2. **Tailwind.** Tailwind 4 is loaded (`@import 'tailwindcss'`, SPEC 8) but the console's own
   component classes in `src/styles.css` carry the design; few utilities are used.
3. **Light theme.** SPEC 8 names orange on near-black; the work order also asks for light. Dark is
   the default design, light follows the system setting or the top-bar choice.
4. **Saving changes only the edited lines** (`src/lib/config/edit.ts`): comments, layout and keys
   the console does not know stay byte for byte. A file with multi-line values or arrays of
   tables is written afresh instead (values kept, comments lost), and the save bar says so.
5. **No Playwright test.** SPEC 9.1 lists Playwright "for the warning gates", which are taker-UI
   gates; the WP9 acceptance command is vitest plus build, and all console tests are vitest with
   Testing Library (jsdom), plus one loopback HTTP/WebSocket test of the mock server.
6. **Ethereum owner signing.** `POST /api/registration/submit` takes a signed raw transaction, but
   common browser wallets refuse `eth_signTransaction`. The console tries it, explains a refusal,
   and always offers a paste box for a transaction signed offline (also the natural path for a
   cold key). It never asks a wallet to broadcast. Wallet signing was tested with fake wallets
   only, never with a real extension.

## Interpretations

- **Priority fee.** `[solana].priority_fee_microlamports` is read as micro-lamports per compute
  unit. For the instant estimate it is converted with an assumed limit of 24,120 CU for
  `refresh_offers` (20,100 measured × 1.2, SPEC 4.9); the daemon's `lamports_per_update` for the
  same draft replaces the assumption as soon as `POST /api/config/validate` answers.
- **Move-triggered updates.** Maximum = 86,400 ÷ max(update interval, minimum refresh interval).
  The expected count is the daemon's `triggered_per_day.expected`, floored at one refresh per
  shortest `offer_valid_seconds` among enabled offers (an idle offer must still be refreshed).
- **"Deepest tier in use"** for the claim-delay bound: a depth tier counts when its threshold is
  at or below the offer's largest swap (`max_xmr`, default the largest ladder size).
- **Ethereum market without a blob endpoint.** The console refuses to switch one on (8.1); a file
  that already enables one imports with the warning of 7.2 and the market is shown as kept off.
- **Defaults not stated in 7.2** and assumed: `withhold_policy = "never"`, `monero.own_node`,
  `rebalance.routing.schedule` as free text, `liquidity.targets` as a table per asset.
- **Dry run** exists twice in 7.2 (`[daemon].mode` and `[guardrails].dry_run`); the console shows
  both and treats either as dry run.
- **The daemon is the judge of the file** (fix for e2e BUG-2). The console's schema is a second
  copy and will lag: a key it does not know is never an error locally. It is kept untouched,
  listed under "Settings not editable here" with the daemon's verdict, and removable there. A
  save is blocked only by the daemon's own validation; a local finding the daemon does not share
  is shown as a warning. A test reads the daemon's and the rebalancer's schema sources and fails
  when they define a key the console has no control for.
- `[rebalance.venues.exchange.withdraw_keys]` is editable on the Rebalancing page (beside the
  allow-list) and on Configuration. A key without an allow-list entry, or an allow-listed address
  without a key while the exchange is enabled, is a warning. With no allow-list in the file the
  daemon's default list applies, which the console cannot see, so nothing is flagged then.

## Brought in line with the real daemon (packages/daemon/DEVIATIONS.md, A1 to A10)

The client and the mock follow the daemon: `?token=` sockets; its error codes, with `issues` on a
refused configuration placed on their fields; `PUT /api/registration/published`,
`GET /api/registration/links`, `POST /api/alerts/:id/ack`, `POST /api/rebalance/ack/:id`;
`status.paused.chains`; `sol_usd` and `compute_units_per_update` in the cost estimate; SHA-256
revisions; actions offered by the daemon's own state rule. Every operator action shows its
outcome where it was given (carried out, pending with the instruction shown on the swap, refused
with the reason and what happens instead) and is disabled when the known state says it would be
refused. The daemon's `test/api-contract.test.ts` passes against this client.

The mock's seams for outcomes (`chainSays`, `holdTransaction`, `landTransaction`) are test
devices; the real refusals come from the SDK flows.

## Amendment 1 (work package A7, SPEC 11)

Reconciled with the daemon's contract A18 to A26 (packages/daemon d760384, 65fa2ce): status
`caps`, `program_build`, `watcher`, `cap_reached`, `freezes`; offers `capacity_limit`,
`cap_reached`, `freeze_window_secs`, `caps`, `swap_cost`; swaps `extras`, `frozen`, `freeze`,
`watcher_ack`; approvals `taker_freezes`; `GET /api/caps`, `/api/freezes`, `/api/watcher`;
`POST /api/swaps/:ref/deliver-owed`; the configuration keys; thirteen refusal reasons. The mock
follows the same contract.

- **Caps** are read-only. States: off, not open yet (switch on, both caps zero), reached, open,
  unreadable; "fixed for good" when frozen. An offer a cap stops is shown as "Stopped by a
  protocol cap" with the daemon's `cap reached:` reason, never as the maker's own limit.
- **Worst-case lock-up** beside the freeze window is `D_c + W_z` after the notice, against `D_c`
  without a watcher: the wait before the claim opens, not the time to the final deadline.
- **"Sell-XMR" in the work order** (payout address, maker watcher) is the taker selling XMR:
  direction B, the console's "Buy XMR" offers, where the maker is the locker.
- **Who froze** is shown as the daemon's inference ("probably"), since the chain does not record
  the caller. There is no freeze action in the console.
- **Freeze counts per taker** come from `GET /api/freezes` (`by_taker`) and `taker_freezes`; the
  console's own count from the swap list is used only when the daemon gives none.
- **Program build**: the console shows the daemon's comparison; `expected_hash` null is "no
  published hash yet". The console does not hash the deployed program itself.
- **Release record**: `/release.json` from the origin that served the page; none on a dev server.

## Requests to the daemon

Answered by the daemon in its A11 to A16 and read by the console: upgrade status per chain with
authority, reason and check time; a dry-run published edit refused before it is stored;
`tor.published` and `registry_onion`; `needs_acknowledgement` / `acknowledged` on refills; `mode`
and `instruction` on every swap summary; link history as display addresses with `superseded`;
`sol_usd` and `compute_units_per_update` on validate; one list of ten refusal reasons; the
unsigned transaction for a parked payout.

Amendment 1: the three requests left after A18 to A26 were answered in the daemon's A27 to A29
(ebf43e9) and are read by the console:

- `status.degraded { state, reasons[] }` replaces the console's own reading: Status ("Daemon
  health"), the top bar and the funded-unwatched-swap warning show each reason and link to the
  swap or chain it names. The console's own reading remains only as a labelled fallback for a
  daemon that does not send the field.
- `parked[]` on every swap: the parked-payout panel appears only when it is non-empty and offers
  exactly the action each entry names (withdraw, deliver, or none), for whom and how much;
  `withdraw-owed-tx`'s `account` and `role` are shown as who must sign.
- `caps[]` entries with `caps: null` and a `reason` are shown as unreadable with that reason, and
  offers on those markets as "Not published: caps unreadable".
- `[solana].max_priority_fee_microlamports` is editable beside the priority fee with the worst
  case per transaction; the daemon's error for a fee above it and its warning for a raised bound
  are shown in its words.

Nothing from Amendment 1 is still open.

BUG-6 (the console never said a pool's averaging window was filling): the console matched words
in `disabled_reason` that only its own mock produced. Fixed as a class:

- Offers read `OfferView.price_wait { code, source, message, filled_secs?, window_secs?,
  ready_at?, tried? }` and nothing else for why there is no price: a badge and a sentence per
  code, a countdown from `ready_at`, the sources tried, the guardrail or setting linked
  (`#/config/<section>` opens Configuration at that section). `disabled_reason` is shown beside
  the badge word for word and is never read for meaning; a daemon without `price_wait` gets
  exactly that.
- "Offered at all" is `terms.enabled`; "Dry run" is `status.mode`; "Paused" is `status.paused`;
  "caps unreadable" is `caps: null` for the market. No regular expression, `includes` or
  `startsWith` on any text from the daemon is left in `src/` outside the mock.
- The mock answers in the daemon's words (`DAEMON_TEXT`, checked against the daemon's source by
  `test/mock-contract.test.ts`) and inside its contract: `src/mock/contract.ts` holds the offer,
  status and swap shapes as run-time values that `tsc` keeps identical to the protocol types
  plus `src/api/extensions.ts`, and every answer of the mock in fifteen states goes through them.

The daemon's half (1c46730, its A30 to A32) is read as sent: the offer badge and wording come
from `state` and `disabled_code` (with `price_wait` and `cap` for the detail; the earlier
field-based reading remains only for a daemon without `state`), `stale` is the stale-price
guardrail, `watcher.last_error_code` is put in plain words, `stuck[]` lists the transactions a
swap is parked for, and a configuration finding is matched with the daemon's by `code` where
both carry one (`missing_price`). The console's lists of states and codes are checked against
the daemon's engine source by `test/mock-contract.test.ts`.

Requests to the daemon that remain (shown verbatim meanwhile, nothing guessed):

- **`SwapDetail.last_error` is text only.** It is shown word for word; a code would let the
  console say what to do about it.
- **Whether `status.mode` reflects `guardrails.dry_run`.** If not, an enabled offer in that state
  reads "Not published yet" instead of "Dry run".
- **A `code` (and the key) on every `ConfigIssue`**, not only `missing_price`. An unknown-key
  issue arrives on the table with the key only in its message, so it is shown with every unknown
  key of that table; and a local finding without a shared code is dropped as a duplicate of a
  daemon error only when path and message are identical (otherwise both are shown).

Amendment 2 (no protocol fee during the beta), the bridge as the default refill venue, and the
site name (three owner decisions):

- **Fee.** Nothing in `src/` knows a fee figure (a test greps for one). The fee in force and its
  ceiling come from `status.fees`, per chain, on the Dashboard and the Offers page; an offer's
  limit, the fee-above-limit state and both numbers from the offer view (`state`,
  `max_fee_setting`, `fee_bps`, `fee_limit`, the daemon's A33 and A34); a swap's fee from its own
  `fee_bps` and `fee { payer, amount, claim_pays }`. "What you keep" on a sell-XMR offer is
  computed from the published price and the fee in force, so it holds however the daemon prices
  the fee in (it grosses the price up, so the maker nets its deviation). The setting is
  `max_fee_bps` on an offer: absent or `"current"` follows the fee, a whole number 0 to
  `MAX_FEE_BPS` is the maker's own limit. It is offered on both directions (the daemon's schema
  has it on both) and the editor says it matters only where the maker sells XMR. "Accept the new
  fee" writes the fee in force as the offer's limit through validate-and-save; it does not switch
  the offer to `"current"`.
- **Bridge by default.** The settings in effect are computed from the file as written with the
  rebalancer's defaults (`src/lib/rebalance.ts`; `test/a2-bridge.test.tsx` reads
  `packages/rebalancer/src/settings.ts` and fails when a default or a warning text differs).
  The console's own schema defaults follow (mode `approve`, cost 1.5%, 1,000 / 10,000 / 2,000 /
  50 USD, 5 wXMR), and its two "automatic mode without a cap / cost limit" warnings are gone,
  since no limit is ever absent now; the rebalancer's own warning about `auto` stands instead.
- **Site.** The console named no public site before and names none now; a test fails if a host
  other than immortalswap.io (or an `example.org` placeholder) appears in `src/`.

Reconciled with the daemon's A33 to A37 (d96c9e3, 6041b52); the guessed parts are replaced:

- The probe is the daemon's report as sent (`checked_at`, `not_checked`, `failed`); the page
  shows the daemon's last report without a click (`bridge_probe`), failed checks first with
  expected against found, and that the bridge is blocked until the check passes. A refill the
  daemon refuses with `probe_failed` (or `over_cap`, `alert_mode`, ...) is said from its code.
- Redeeming held wXMR is a proposal: `POST /api/rebalance/redeem-held`, then
  `/:id/approve` or `/:id/cancel`, listed from `redeems` and counted in the approval queue.
- The settings in effect show the daemon's `limits` and `priority`; the file only says whether
  each comes from it or from the default. The allow-list is the daemon's `allowlist`.
- `test/mock-contract.test.ts` reads `packages/daemon/src/rebalance/index.ts` and fails when the
  probe report, the redemption view, its states, the refusal codes or the `limits` keys differ.

Requests to the daemon that remain from this pass:

- **How much wXMR the wallet holds** is not in `GET /api/rebalance`, so the page cannot say
  whether there is anything to redeem before the maker asks; it proposes and shows the daemon's
  `nothing_held` in place.
- **The rebalancer's own warnings** (a file that lists venues but not the bridge) are not in
  the API: the console derives that one from the file, in the rebalancer's words.

Price sources (daemon 99986cf, its A17 and "Price sources"): confirmed and matched. The console
uses the daemon's exact warning and error texts for the conditions it also checks locally (as
warnings; a sentence the daemon reports as an error is shown once, as the error), reads
`source`, `fallbacks`, `cross_check`, `priced_by` and `price_unit` on offers, and shows a pool's
averaging window still filling as "no price yet".

- `docs/DESIGN.md` and SPEC 7.2 still state the old cross-check-only rule (the architect's to update).

1. **Nothing on a swap says a payout is parked** (only an alert). The console therefore offers
   "Withdraw parked payout" on every swap page and reports `409 nothing_owed` in place as
   "Nothing is parked for this swap". A `parked` amount on the swap detail would let it show the
   action only where it applies, and name the amount.
2. **Held wXMR has no route** (declined, A15). The console marks stopped bridge refills as needing
   manual action; it cannot tell how much wXMR the wallet actually holds, because no field
   reports it.
3. **`tor.reachable` is always `null`** (the daemon runs no Tor client). The console says "not
   checked by the daemon".
4. On Ethereum the parked-payout transaction is signed by whichever address the balance is keyed
   to; the console shows the daemon's summary naming it, but cannot check the wallet's account
   against it before signing, since the response does not carry that address as a field.
