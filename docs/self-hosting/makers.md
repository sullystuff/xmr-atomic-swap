# For makers

An ImmortalSwap maker offers XMR for SOL, ETH or USDC (or the reverse) and completes swaps automatically. This page is about running the maker's two programs on the maker's own machine. It is separate from the rest of this guide: takers do not need any of it.

The same warnings apply, with more at stake: the software is unaudited, the contracts are still upgradable by the project owner, and a maker's machine holds keys that can spend the maker's funds.

## What you run

| Program | What it does |
| --- | --- |
| The daemon (`packages/daemon`) | Always on. Publishes your offers, watches both chains and Monero, locks XMR, claims payments, handles refunds, and keeps the durable state of every swap. It holds your hot keys. |
| The console (`apps/console`) | A web page for configuring and watching the daemon. It holds no keys and talks only to your daemon. |
| `monero-wallet-rpc` and a Monero node | Your XMR inventory and your view of the Monero chain. |
| A Tor client (optional) | Lets takers reach you over an onion service instead of on-chain messages. You run it; the daemon does not start it. |
| A watcher on a second machine (optional) | Can pause a buy-XMR swap when your daemon is down. See [A watcher for the daemon](#a-watcher-for-the-daemon). |

**Run all of it on a machine you control.** No hosted site ever holds maker keys, and none should be given them. The daemon's API and the console listen on `127.0.0.1` only. To use the console from another computer, use an SSH tunnel; do not expose the port.

## Running the daemon

The daemon reads one TOML file. `docs/DESIGN.md` ("Maker configuration") describes the settings and contains example files. Secrets are never in the file: every key ending in `_env` names an environment variable that holds the secret.

**1. Check a configuration without starting anything.** Give the file's full path:

```sh
pnpm --filter @xmrswap/daemon run config:check /full/path/to/maker.toml
```

It prints every error and warning, the terms each enabled offer would actually have, and what keeping the offers refreshed costs per day. The last lines for the example file in `docs/DESIGN.md`:

```text
offer    usdc_sol sell_xmr: mode auto, approval window 60 s, notice 600 s, claim delay 101 min (bound 101 min), claim window 30 min, final 7 d, deposit 0 bps, depth 2 from 0 XMR, 10 from 1 XMR, 25 from 50 XMR
offer    sol sell_xmr: mode auto, approval window 60 s, notice 600 s, claim delay 101 min (bound 101 min), claim window 30 min, final 7 d, deposit 0 bps, depth 2 from 0 XMR, 10 from 1 XMR, 25 from 50 XMR
cost     one update every 15 s: 5000 lamports each, 0.0288 SOL per day
ok       10 warning(s)
```

Read every warning. A line starting with `error` means the daemon would refuse to start.

**2. Start in dry-run mode first.** `mode = "dry_run"` under `[daemon]` is the default: the daemon computes and shows offers and decisions but sends no transaction and moves no XMR. Run it this way until what it shows is what you intend. Not run on the machine where this was written (it needs a Solana RPC, a Monero node and a wallet):

```sh not-run
export XMRSWAP_KEYSTORE_PASSPHRASE='<a long passphrase>'
export SOLANA_RPC_URL='<your Solana RPC URL>'
export MONERO_WALLET_RPC_URL='<your monero-wallet-rpc URL>'
pnpm --filter @xmrswap/daemon start /full/path/to/maker.toml
```

It prints where its API listens and where the access token is:

```text
xmrswap-daemon dry_run: API on http://127.0.0.1:7071 (token in <data directory>/api-token)
```

**3. Go live** by setting `mode = "live"` under `[daemon]` and restarting, once the dry run looks right.

### Settings that need a restart

Most settings take effect when you save them, from the console or by editing the file. These do not: a change is saved, logged and raises an alert, and takes effect only at the next start.

- Everything under `[solana]`, `[ethereum]` and `[monero]` (endpoints, the program id, the contract address, wallet connection), except the Solana priority fee and the Ethereum finality setting.
- Everything under `[daemon]` (data directory, API address, keystore passphrase variable, console directory), except `mode` and the list of allowed web origins.
- Keys.

Restarting is safe at any time in the sense that no swap state is lost (see "Restarts" below), but it is not free: a daemon that is down can miss a deadline.

## Running the console

Build the console once, then let the daemon serve it from its own address, so that the console and the API share an origin and nothing else can call the API from a browser. Not run on the machine where this was written (the console was already built there):

```sh not-run
pnpm --filter @xmrswap/console build
```

In the maker file, under `[daemon]`, name the built directory:

```toml
[daemon]
console_dir = "/full/path/to/apps/console/dist"
```

Restart the daemon and open `http://127.0.0.1:7071/`. The console asks for the access token: it is the contents of the `api-token` file in the daemon's data directory. That file is created on first start and is readable only by you. Anyone with the token can control the daemon, so treat it like a password.

## Keys

| Key | Where it is | What it can do |
| --- | --- | --- |
| **Owner key** (one per chain) | **Not on the daemon's machine.** Keep it cold: a hardware wallet or an offline machine. | Registers the maker, links the Solana and Ethereum identities, sets the payout address, replaces the operator key. The console builds these transactions for you to sign with the owner wallet; the daemon never sees the key. |
| **Operator keys** (Solana and Ethereum) | In `keystore.json` in the daemon's data directory, encrypted with the keystore passphrase. | Publish offers, approve, post notices, claim. They also pay for the escrows of buy-XMR offers, so whatever balance they hold can be committed by anyone who steals them. |
| **Key-share seed** | In the same `keystore.json`. | Derives the maker's half of the key of every swap's XMR. |
| **Message encryption keys** | In the daemon's database, encrypted; rotated on your schedule. | Decrypt takers' messages. |
| **Monero wallet** | In `monero-wallet-rpc`'s own wallet files. | Spends your XMR inventory. |
| **Keystore passphrase** | In the environment variable named by `keystore_passphrase_env` (default `XMRSWAP_KEYSTORE_PASSPHRASE`). | Unlocks `keystore.json`. |
| **API token** | `api-token` in the data directory. | Full control of the daemon through its API. |

Practical rules:

- Keep only working balances on the operator addresses, and set `paying_caps` under `[liquidity]`. A stolen operator key can commit the balance it finds.
- Never put the owner key on the daemon's machine.
- The database is tied to one maker identity and one inventory wallet at first start and refuses to open against others. Do not copy a data directory to run a second maker.

## Backups

Back up, from the daemon's data directory (`data_dir`, default `./data` next to the maker file):

| What | Why | When |
| --- | --- | --- |
| `keystore.json` **and its passphrase**, stored separately | Without both, the maker's half of every open swap's XMR key is gone, and with it the XMR in those swaps. | Once, right after the first start, and again if you ever replace an operator key. |
| The Monero wallet's seed words or wallet files | Your inventory. | Once, when the wallet is created. |
| The maker file (`maker.toml`) | Your settings. | When it changes. |
| `daemon.sqlite` | Per-swap records: prepared transactions, intents, message keys, history. | See below. |
| The owner keys | Control of your registration. | Once; keep them offline. |

About the database: the daemon is built so that the chain plus the keystore are enough to finish or refund every swap after a restart, and the database holds what makes that exact (which transaction was already sent, prepared Monero transactions). **Restoring an old copy of the database over a newer one is dangerous**: the daemon would believe that things it already sent were never sent. Back it up for disaster recovery, but after restoring one, start in `dry_run` mode and resolve everything the daemon parks as "needs review" before going live. Never run two daemons from copies of the same data directory.

Do not back up the `api-token` file to shared storage; it is recreated if missing.

## Restarts and upgrades

On start the daemon reconciles before it quotes anything: it reloads every unfinished swap, compares it with the chain, looks up every transaction it had sent, re-checks its XMR locks, recomputes every deadline and acts at once on any that are due. A stopped daemon's offers expire by themselves within their validity time, so takers cannot lock against a daemon that has been down for longer than that.

To upgrade: pause new swaps from the console, wait until no swap is open, stop the daemon, update and rebuild, run `config:check` against the new version, start in `dry_run`, look at the dashboard, then go live. If you cannot wait for open swaps to finish, keep the downtime short and read the next section first.

## What a missed deadline costs

The daemon has to act inside time windows. If it is down, cut off from its RPC or its Monero node, or out of fee money when a window closes, this is what happens.

| What was missed | When you sell XMR (the taker pays SOL, ETH or USDC) | Cost to you |
| --- | --- | --- |
| Approving a pending lock inside your approval window | The taker gets a full refund. | No funds. Counted in your public approval rate. |
| Posting the lock notice by the notice deadline, after approving | The taker gets a full refund, with nothing withheld. | No funds. **A public fault** (`missed_notices`) on your record. |
| Claiming after the taker set ready, before your claim deadline | The taker refunds everything, with nothing withheld. You get your XMR back, because the refund reveals the taker's half of the key. | You lose the trade, pay Monero fees, your XMR is tied up until you sweep it back. **A public fault** (`missed_claims`). |

| What was missed | When you buy XMR (you escrow SOL, ETH or USDC; the taker sends XMR) | Cost to you |
| --- | --- | --- |
| Funding the escrow by the deadline after a taker takes your offer | The take lapses; the taker's small deposit is returned. | No funds. **A public fault** (`missed_funds`) outside window mode. |
| **Checking the taker's XMR lock, then either setting ready or refunding, before your deadline** | A taker who never really locked the XMR can claim your escrow once the deadline passes. | **You can lose the whole escrowed amount.** This is the daemon's hardest deadline, and the maker's version of a taker closing the tab at the wrong moment. [A watcher of your own](#a-watcher-for-the-daemon) can buy you time here. |

In every case the record is public and permanent. Takers choose makers by it: missed deadlines, withhold rates and completed volume are shown beside your offers. A maker that was provably late also cannot withhold the taker's deposit for that swap.

What reduces the risk:

- Run the daemon on a machine that stays up, with a Solana RPC and Monero nodes you can rely on. Configure fallback RPC URLs.
- Keep fee balances topped up; the console shows the fee runway and alerts when it is short.
- Use the pause switch before planned downtime, and wait for open swaps to finish.
- Size `max_in_flight_xmr` and `paying_caps` to what you can afford to have at risk at once.
- Answer alerts. Anything the daemon is unsure about is parked as "needs review" and waits for you; it is never re-sent blindly.

## Beta limits

The contracts carry limits set by the protocol's administrator (the project owner), per asset: the largest single swap and the largest total value open at once. You cannot change them and neither can a taker. The values intended for launch are 1,000 USD per swap and 10,000 USD open at once per asset, which bounds how much any maker can have in swaps; the console shows the limits actually in force.

- While the limits for an asset are zero, **the protocol is not open** for it: no swap can be opened, and your offers for that asset show no capacity. This is the state the contracts start in. It is not a fault of your daemon.
- When the limits are set, the daemon reduces each offer's capacity to what the protocol still allows (the room left in the total, and the per-swap limit at the current price). The console shows the open value against the limit and says when a limit, not your inventory or your own settings, is what stops an offer.
- A taker refused by a limit is reported as that, not as a failure of yours.
- The limits gate only **new** swaps. No limit, pause or other switch can stop, delay or change a swap that is already open: you can always fund, post your notice, claim and refund. Funding a swap that a taker already took is never refused by a limit.

## The protocol fee and your offers

The protocol fee is set by the protocol's administrator and read from the chain: zero on a fresh deployment (no protocol fee during the beta), never above 0.05%, and written into each swap when it opens. Whoever claims the escrowed asset pays it out of what they receive. For you that means:

- **On sell-XMR offers you pay it**: you claim the taker's SOL, ETH or USDC and receive the amount less the fee.
- **On buy-XMR offers the taker pays it**: you pay exactly the amount you escrowed.

**Your prices already allow for it.** A sell-XMR offer is published at a price raised by exactly enough that, after the fee in force, **you net the deviation you configured**. `deviation_pct` stays your net figure, in the file and in the console. At a fee of zero nothing is adjusted. Buy-XMR offers are not adjusted, because the fee is not yours there.

**Your limit: `max_fee_bps`**, per offer, under `[markets.<market>.<direction>]`. It is the highest fee you accept on a swap opened against that offer; the chain refuses a lock above it.

| Value | What happens |
| --- | --- |
| `"current"` (the default) | The offer accepts the fee in force, and the daemon re-publishes it at once when the fee changes. You always follow the administrator's setting, and your net price is kept by the adjustment above. |
| A whole number from `0` to `5` (hundredths of a percent: `5` is 0.05%) | Your own limit. **The daemon never raises it.** While the fee in force is above it, the offer is withdrawn and shown as `fee above your limit`; it comes back by itself when the fee is at or below your limit again, or when you change the setting. |

Use a number if you want a raise of the fee to stop your offers until you have looked. Use `"current"` if you want them to keep running.

Where you see it in the console: the fee in force per chain and when the daemon last saw it change, the limit each offer publishes, and on every swap the fee it was opened with and who paid it. A raise produces a warning alert, and an offer stopped by your limit produces one too. For about a second after a change, the published offer still carries the old limit: after a raise, locks are refused on-chain during that moment; after a cut, they open at the lower fee and you net slightly more.

A fee change never touches a swap that is already open, and a withheld deposit that is split after 60 days (half to the taker, half to the treasury) is a separate rule that has nothing to do with this fee.

## Letting takers pause a swap

Each offer has a **pause window**, `freeze_window_hours` under `[markets.<market>.<direction>]`. (The protocol calls a pause a *freeze*; the taker's page says *pause*. They are the same thing.)

- **`0`, the default: no pause.** A taker cannot name a watcher on this offer, and nothing changes for you.
- **1 to 72 hours.** A taker selling you SOL, ETH or USDC for XMR may name a watcher. If your XMR lock does not check out, or the watcher cannot confirm it in time, the taker or its watcher may pause the swap **once**.

What allowing it costs you, on a sell-XMR offer:

- Without a pause, a taker can keep your XMR tied up, free to walk away, until your claim delay has passed: typically 1.5 to 3 hours after your notice. With a pause that becomes your claim delay **plus the pause window**. With a 24-hour window and a 1.5-hour claim delay that is 25.5 hours, 17 times longer; with 72 hours, 49 times.
- A pause can be wrong: a watcher pauses when it cannot confirm a lock that is in fact good, for example because its own Monero nodes are down.
- At the end of the window you claim. A pause shortens nothing for the taker and never removes your claim.

What you get for it: takers who cannot stay online for the whole swap can still trade with you, and takers can filter for offers that allow a pause.

How you price it:

- **The deposit.** A refund or cancellation after a pause always leaves the taker's deposit open to being withheld. Set a deposit on offers with a pause window; with no deposit, nothing prices the longer wait. `config:check` and the console print this warning with the figures of your offer.
- **Refusing.** Under `[approvals]`, `deny_watchers` lists watcher keys you refuse, and `refuse_watchers = true` refuses every lock that names a watcher. These apply where you approve locks before they bind you (window mode, and on Ethereum).
- **The record.** Pauses, refunds after a pause and claims after a pause are counted publicly per maker, and each pause names the taker and the watcher.

On a **buy-XMR** offer the roles are reversed: the pause window lets **your own** watcher pause the swap (next section). The cost there is the taker's, whose XMR can stay locked longer, and the taker's page shows a warning before taking such an offer. Some takers will filter those offers out.

## A watcher for the daemon

On buy-XMR offers you escrow SOL, ETH or USDC and the taker locks XMR. Your daemon must check that lock and either confirm or refund before a deadline; if it is down at that moment, a taker who announced a lock that does not exist can take your escrow. This is the hardest deadline in the table above.

A watcher of your own reduces that risk. It is a small service on a **second machine** that holds no keys to your funds and no inventory. When it cannot confirm the taker's XMR lock by the cut-off, it pauses the swap, which gives you the offer's pause window to bring the daemon back and refund.

To use one:

1. Run a watcher on another machine: [Running a watcher](watcher.md). Fund its two fee keys. Note its keys from its `pubkey` command.
2. Give the buy-XMR offers a pause window (`freeze_window_hours`, 1 to 72). With `0` the daemon names no watcher.
3. Point the daemon at it, in the maker file:

   ```toml
   [watcher]
   url = "https://watcher.example.org"
   solana_key = "<the watcher's Solana key>"
   ethereum_key = "<the watcher's Ethereum address>"
   ```

   `solana_key` is required with `url`. Without `ethereum_key`, Ethereum swaps are funded with no watcher, and the daemon warns. `retry_seconds` (default 30) is the pause between attempts to hand a swap to a watcher that did not answer.

What to know:

- **It is a mitigation, not a guarantee.** A watcher that is down, unfunded or cut off does nothing. The daemon names the watcher when it funds, and keeps trying to hand the swap over; until the watcher has acknowledged, the console shows the swap as unwatched.
- **A pause buys time, nothing more.** You still have to get the daemon running and refund before the pause ends.
- **A refund after a pause returns the taker's deposit at once.** You have no deposit of your own at stake, so on these swaps a pause can never let you withhold one. Such refunds are counted publicly against you as back-outs after a pause.
- **Do not run the watcher on the daemon's machine.** They would go down together. A watcher beside the daemon protects against a crashed daemon process and nothing else.
- The watcher sees the Monero side of the swaps you hand it. Run your own.

## The priority fee bound

`[solana].priority_fee_microlamports` is what the daemon pays per compute unit to get its Solana transactions included. `[solana].max_priority_fee_microlamports` is an upper bound on it that the daemon enforces on everything it signs.

- Default bound: 5,000,000 micro-lamports per compute unit.
- A `priority_fee_microlamports` above the bound is a configuration **error**, not a warning: the daemon refuses the file and names the key to raise. This is deliberate, so that a mistaken value cannot drain the operator key's fee balance.
- Raising the bound above the default is allowed and produces a warning that states the worst-case cost per transaction.

Set the bound to the most you would ever knowingly pay when the network is congested, and keep the fee itself low in normal times. A fee that is too low when the network is busy is how deadlines are missed; a bound that is too low is how you are stopped from raising it in time. A change to the fee takes effect without a restart. Whether a change to the bound does was not checked here; restart the daemon after changing it.

## Refilling inventory: the wXMR bridge by default

A maker runs out of one side: after selling XMR it holds SOL, ETH or USDC and needs XMR again. The daemon's rebalancer refills through *venues*. **By default one venue is switched on: the wXMR bridge (wxmr.io). It comes first in the routing order, and every other venue is off.**

**No refill has ever been run against the live bridge from this code.** The adapter was built and tested against the bridge's published program interface (kept in the repository as `packages/rebalancer/vendor/wxmr_bridge.json`) and against recorded and simulated data only. Treat the first real refill as a test: small, watched, and with the approval step left on.

### What the default does

wXMR is a token on Solana that the bridge issues against XMR it holds.

- **To get XMR:** the daemon buys wXMR with USDC or SOL on a Solana exchange, then redeems the wXMR through the bridge, which sends XMR to your inventory wallet. It redeems at once, so that you do not sit on wXMR.
- **To get rid of XMR (the reverse path):** the daemon sends XMR to the bridge's deposit address for your Solana wallet, waits for the wXMR to be issued, and sells it on the exchange.

Before each refill the daemon prices the whole route (the exchange leg, the bridge fee and network fees) against the reference price, and goes ahead only if the total cost is inside your limit. Otherwise it splits the order into smaller pieces, waits, or stops.

### Every refill waits for your approval

The default mode is `approve`: the daemon works out a refill, shows it in the console with its route, size and cost, and **does nothing until you approve it**. It does not move funds on its own.

The other two modes are yours to choose:

- **`mode = "alert"`**: the daemon only tells you a refill is due. It moves nothing.
- **`mode = "auto"`**: an allowed setting. **Refills are then sent without asking you.** Each one still has to pass the same checks as an approved refill: the cost limit, the per-refill, per-day and in-transit limits, the bridge's probe and heartbeat, and the allow-list, so funds can only go out to your own addresses and only within those limits. What you give up is the look at each refill before it moves. With `auto`, set the limits to what you are prepared to have moved while you are not watching, and keep the alerts on.

A sensible order is to approve several refills yourself, see them arrive, and only then consider `auto`.

### The check before the first refill

Because the bridge has never been used from this code, the daemon has a read-only **probe** of it. It reads the bridge's program, its configuration and fee, the wXMR token, the heartbeat's age, the latest reserve-proof pointer and your own wallet's records at the bridge, and reports each check as `ok`, `info`, `warn` or `fail` with what it expected and what it found. It builds no transaction and signs nothing.

- The daemon runs the probe by itself before the first refill or redemption through the bridge after each start or change of settings, and again whenever the bridge's heartbeat check fails.
- **A failed check blocks refills**: the refill is refused (`probe_failed`, with each failed check named) and a critical alert is raised. Warnings do not block, but read each one.
- You can run it yourself at any time from the console's rebalancing page, or through the daemon's API (`POST /api/rebalance/venues/wxmr_bridge/probe`).

Before real use: run the probe against the real network, read every line, then approve one small refill and watch it arrive.

### wXMR left in the wallet

If a refill stops after buying wXMR and before redeeming it, the wXMR stays in your Solana wallet. The console's "Redeem held wXMR" sends it to the bridge for XMR (`POST /api/rebalance/redeem-held`). It follows the same rules as a refill: in `approve` mode it is a proposal that you approve or cancel and nothing is sent before that; in `alert` mode it is refused; it pays out only to your own XMR address; and an amount above the per-refill limit is cut to the limit, with the rest left for you to send again.

### The bridge's terms

These are the bridge's own published terms as the project's design document records them. They are the bridge operator's to change, and they were **not verified independently**. Read wxmr.io yourself before relying on them.

| Item | Term |
| --- | --- |
| Fee | 0.1% in each direction, charged in wXMR |
| Minimum | 0.1 XMR in each direction |
| XMR to wXMR | You send XMR to a reusable deposit address tied to your Solana wallet. The wXMR is issued after 10 Monero confirmations (about 20 minutes) |
| wXMR to XMR | One Solana transaction that names a Monero address; the bridge then sends the XMR |
| A redemption that gets stuck | A pending request can be cancelled after an on-chain waiting period. The wXMR comes back; the fee does not |
| Reserve proofs | Published daily. Anyone can check one with a Monero wallet and a synced node |
| Liveness | The bridge publishes a heartbeat. It counts as offline after 6 minutes without an update, and the daemon checks this before each refill |

### The risks

- **Custody.** During a redemption your value sits with the bridge operator: you have given up the wXMR and not yet received the XMR. The XMR reserve behind all wXMR is held by the bridge. Its operator is not named, and its documents do not say how the reserve is held, whether issuing or redeeming can be paused, or who can change its program. Redeeming at once keeps this exposure to the length of one redemption, but does not remove it. If the bridge fails mid-redemption, the cancel path returns wXMR, which is then worth what the bridge is worth.
- **Thin pools.** The exchange pools for wXMR are small. A large refill moves the price against you, so large refills are split into pieces or simply cannot be done at your cost limit. Do not size your offers on the assumption that inventory can always be refilled quickly.
- **Refills are public.** The bridge's records link your Solana wallet to your Monero destination, with the amount and the time. Anyone can read them. A maker's Solana identity is public anyway; this ties it to a Monero address.

### The settings

With **no venue table at all** in the maker file, the rebalancer's defaults apply:

| Setting | Default | What it does |
| --- | --- | --- |
| Venues | the bridge only; `[rebalance.routing] priority = ["wxmr_bridge"]` | Every other venue is off until you enable it |
| `[rebalance] mode` | `"approve"` | `"approve"`, `"alert"` or `"auto"`, as above |
| `[rebalance] max_cost_pct` | `1.5` | The largest total cost of a refill against the reference price, in percent. The bridge uses it unless you give the bridge its own |
| `[rebalance.routing] max_per_tx_usd` | `1000` | The most one refill may move, in USD. A larger refill is cut to it; the rest is not sent later on its own |
| `[rebalance.routing] max_per_day_usd` | `10000` | The most in any 24 hours |
| `[rebalance] max_in_transit_usd` | `2000` | The most value allowed to be with third parties at once |
| `[rebalance] test_transfer_usd` | `50` | Size of the first, small transfer to a new venue or address |
| `[rebalance.venues.wxmr_bridge] max_wxmr_held` | `5` | The most wXMR the wallet may hold at once |
| `[rebalance.venues.wxmr_bridge] redeem_immediately` | `true` | Redeem each piece as soon as it is bought |
| `[rebalance.venues.wxmr_bridge] require_heartbeat` | `true` | No refill while the bridge's heartbeat is stale |
| `[rebalance.venues.wxmr_bridge] max_piece_pct_of_pool` | `2.0` | The largest piece of one order, as a percentage of the exchange pool's depth |
| `[rebalance.venues.wxmr_bridge] stalled_redeem_minutes` | `60` | After this long without the XMR arriving, cancel the redemption and try elsewhere |
| `[rebalance.venues.wxmr_bridge] reserve_proof_check_above_xmr` | none | Check the bridge's latest reserve proof before a refill above this size. Off until you name a size; it needs your own Monero node |

Refills pay out only to your own addresses (your inventory wallet and your operator and payout addresses), which the daemon supplies; with none, nothing can be paid out.

**A file that has any venue table is read exactly as written.** Only the venues it enables are on. If your file has, say, a `[rebalance.venues.exchange]` table and no `[rebalance.venues.wxmr_bridge]` table, the bridge is **off**: the default applies only when the file names no venue at all. The console shows the values in force, and the configuration check prints every rebalancing warning for your file:

```sh
pnpm --filter @xmrswap/daemon run config:check /full/path/to/maker.toml
```

### Switching it off, or adding other venues

To switch the bridge off, so that the daemon never proposes a refill through it:

```toml
[rebalance.venues.wxmr_bridge]
enabled = false
```

With every venue off, the daemon still tells you when inventory is low, and you refill by hand and record it in the console.

To add another venue, enable it **and keep the bridge's own table with `enabled = true` if you still want the bridge** (see above), and give the new venue its credentials through environment variables (never in the file): a centralised exchange on your own account under `[rebalance.venues.exchange]`, or an instant-swap service under `[rebalance.venues.changenow]`, `[rebalance.venues.fixedfloat]`, `[rebalance.venues.stealthex]` or `[rebalance.venues.houdiniswap]`. Then put the venues in the order you want under `[rebalance.routing] priority`, or set `choose = "best_quote"` to take the best net quote among them. Each of those holds your funds for the length of a refill and has its own limits and reviews; none of them has been used against its live service from this code either.

## Tor for makers

With on-chain messaging the daemon needs no inbound connection and no Tor. To also accept messages over Tor, enable `[tor]` in the maker file and add an onion service to **your own** Tor client's configuration. The daemon prints the two lines to add:

```sh
pnpm --filter @xmrswap/daemon exec tsx src/cli.ts tor print-torrc /full/path/to/maker.toml
```

```text
HiddenServiceDir /var/lib/tor/xmrswap-maker
HiddenServicePort 80 127.0.0.1:7072
```

Adding them to your Tor configuration and reloading Tor is done by you, the way your system manages Tor; the daemon does not change Tor's configuration.
