# Status

2026-11-29.

Everything in the design and in Amendment 1 (beta caps, fresh payout address, wallet-derived key, model checking, a checkable build, and the watcher with its keyless freeze) is built, and the end-to-end suite that runs all of it together on local test chains is green. **None of it has been audited and none of it has ever run on a live network**: no deployment, no real Tor, no real venue, no real Monero outside a private regtest. It is an experimental system that passes its own tests and proofs; it is not ready to hold anyone's money.

## What is built

| Package | What it is | Recorded evidence |
| --- | --- | --- |
| `crates/escrow-logic` | The pure escrow rules (gates, payout plans, cap accounting, amount arithmetic, byte validators) shared by the reference model and the Solana program | Kani proofs (below); the model's table and property tests |
| `crates/swap-core` | Cryptography and encodings, the Monero sweep, the reference model on `escrow-logic`, the vector generator | Vectors regenerate identically |
| `packages/core-wasm`, `packages/protocol` | The core for Node and browsers; types, constants, codecs | The wasm build matches the native results on every vector |
| `solana/` | The Solana program, now calling `escrow-logic` for every rule | Replays every Solana row and sequence of the vectors with SOL and USDC, in-process; an invariant-3 walk of 51 exit paths under every switch |
| `ethereum/` | The Ethereum contract (one proxy, an implementation, two linked libraries) | Replays its vectors with no special cases; storage layout pinned slot by slot; stateful invariants; an exit walk under 8 switch settings |
| `tools/svm-rpc` | Test-only JSON-RPC facade over an in-memory LiteSVM | Rust tests and a web3.js suite |
| `packages/sdk` | Chain clients, Monero verification, taker, maker and watcher decision flows, router, wallet-derived key | Unit suite replays the vectors through the core; integration suite against the built program, contract and regtest, with a gas matrix |
| `packages/relay` | Tor relay and allow-listed Monero proxy | Unit tests against a fake SOCKS server |
| `packages/rebalancer` | Venue adapter interface, router, six adapters | Unit tests against hand-written fixtures only |
| `packages/daemon` | The maker daemon | Unit tests including a crash matrix (with frozen swaps); an integration test of full swaps |
| `packages/watcher` | The watcher service: view-only lock verification and one permitted call, `freeze` | Unit tests on fakes plus the real program and contract; an integration run with real XMR on regtest |
| `apps/console` | The maker console | Component tests against a mock daemon held to the daemon's contract |
| `apps/web` | The taker web UI | Component tests; browser tests on Solana against `svm-rpc` and regtest |
| `tests/e2e` | End-to-end suite | 41 scenario ids (`tests/e2e/COVERAGE.md`); see below |
| `deploy`, `docs/self-hosting` | Self-hosting bundle, release and verify tooling, documentation | Acceptance test on loopback fakes; a double build of the current commit compared |
| `releases/` | Release records (today one development snapshot) | Checked by `run verify` |
| `scripts/` | Rootless Docker set-up for the program build | Used for the snapshot's program hash |

## Test counts

Counts from the integrator's own re-runs on 2026-11-29 and 2026-11-30, after Amendment 1 and its fixes. Where a suite was not re-run by the integrator, the figure is the package author's and is marked so.

| Package | Suite | Result |
| --- | --- | --- |
| `crates/swap-core` | `cargo test -p swap-core` | 135 pass; 26 vector files reproducible |
| `crates/escrow-logic` | `cargo test -p escrow-logic` | 5 pass |
| `crates/escrow-logic`, `crates/swap-core` | `cargo kani` (about 40 minutes) | 53 harnesses, 53 proved (author's figure; not re-run) |
| `solana` | in-process program tests | 125 pass |
| `ethereum` | `forge test` | 198 pass |
| `ethereum` | Halmos, `test/Symbolic.t.sol` (not in acceptance) | 11 of 13 proved, 2 solver timeouts (author's figure; not re-run) |
| `tools/svm-rpc` | TypeScript client tests | 13 pass; 26 Rust tests (author's figure) |
| `packages/sdk` | unit | 328 pass |
| `packages/sdk` | integration (program, anvil, regtest) | 60 pass (author's figure; 49 re-run before the last three changes) |
| `packages/relay` | unit | 73 pass |
| `packages/rebalancer` | unit | 193 pass, including the bridge IDL conformance suite |
| `packages/watcher` | unit, with the real program and contract | 112 pass |
| `packages/watcher` | integration (regtest) | 6 pass (author's figure; not re-run) |
| `packages/daemon` | acceptance | 208 pass; contract test 30 and integration 15 pass (author's figures) |
| `apps/console` | unit and build | 424 pass |
| `apps/web` | unit and build | 263 pass; browser 12 pass (author's figure) |
| `deploy` | acceptance | 119 pass |
| `deploy` | determinism (double builds, both program build methods) | reproduced (author's figure; not re-run) |
| `tests/e2e` | full system | 109 pass in 34.8 min, no known failures |

## What is proven, and how

- **Both contracts implement the same state machine.** Each replays the vectors generated from one reference model, row by row and in sequences, including the second either side of every deadline, parked payouts, caps boundaries and every exit under hostile switches.
- **The cryptography agrees across implementations.** Rust, wasm, the Solana program, Solidity, viem and `cast` produce the same bytes on the shared vectors.
- **The SDK drives the real program and contract**, with real XMR on a two-node regtest; refusals and balances match its predictions.
- **The whole system completes and unwinds swaps.** End to end, with the real daemon, relay, watcher service, both built UIs in Chromium, the program, the contract and regtest Monero. Of the 31 scenario ids that predate the amendment: 19 covered, 9 partly, 2 package-only, 1 not covered. Of the 10 the amendment added: 8 covered, 2 partly.
- **Model checking (Kani).** 53 harnesses, 53 proved, over `escrow-logic` and the model: conservation of the escrow on every call; at most one party's secret-bearing call enabled at any instant; an exit for each party from every funded state; no admin or maker switch changes any call but `lock` and `take`; the open value equals the sum of the open swaps; a watcher can only freeze and a freeze never shortens the locker's window; no overflow. Stated bounds: every record the types admit (times within 2^40 s, amounts below 2^124); whole-run properties by induction, with two steps done by hand; sequence cross-checks at 8 calls only for amounts below 2^12, and at 3 calls for the deadline order; exactness of fee and price arithmetic only at widths of 2^8 to 2^24. **Not covered:** curve arithmetic, proofs of knowledge and DLEQ, account handling, token movement, the Solana runtime, the Monero side, and all Solidity. The Solana program is covered only as far as it calls the shared crate.
- **Kani found three real flaws in the amendment's first text**, all fixed before either chain implemented them: a freeze could shorten the locker's window; one refund gate relied on an ordering it should have enforced; the open-value add could wrap.
- **Symbolic checks on Ethereum (Halmos).** 11 of 13 proved; two ended in solver timeouts, which is neither proof nor counterexample. The contract's transition gates are not checked symbolically.
- **Seven bugs found by the end-to-end suite, all fixed:** BUG-1 (SDK) a confirmed refund request was overtaken by setting ready; BUG-2 (console) a save was refused for a configuration the daemon accepts; BUG-3 (daemon) a valid operator instruction was refused during the daemon's own pass; BUG-4 (daemon) two locks could spend the same Monero output; BUG-5 (taker UI) "Deliver to the payout address" never delivered on Solana; BUG-6 (daemon and console) a pool's "averaging window still filling" state never reached the console; BUG-7 (SDK) gas caps were below what two calls need on USDC, refusing valid transactions.

## What is not proven

- **No audit** of the contracts, the core crates or anything else. The cross-curve DLEQ library (`sigma_fun` 0.9.0) has no independent audit, and the two-address key commitment on Ethereum is this project's own construction.
- **Never run on any live network.** No devnet, Sepolia or mainnet deployment. No real Tor (a fake SOCKS server stands in). No real venue API. No Monero stagenet or mainnet. No real browser-wallet extension.
- **The watcher has never run as a hosted service**, against a live chain, or reached through `allowed_origins` rather than the bundle's own forward.
- **Reproducibility was shown on one machine only.** The program's Docker build matched itself across two directories here; nothing was compared across machines. The local program build is path-dependent, and the wasm build is reproducible only through the release tooling. Release records are unsigned and there is nothing on-chain to compare a hash with.
- **The rebalancer and all six venue adapters** are tested against hand-written fixtures and are outside the end-to-end suite; no refill has ever run. The wXMR bridge adapter's encodings match the IDL the bridge publishes on chain (in the repository since 2026-11-30); whether the deployed program behaves as that IDL describes has not been exercised. The Kraken driver is unverified against the live API.
- **End-to-end gaps** (`COVERAGE.md`): oversized quotes on request; a dishonest maker on Ethereum; a lock replaced by a fork; the Ethereum timing scenario at depth 10; recovery combined with two key rotations; the watcher's wrong-freeze and maker-side scenarios on Ethereum; the wallet-derived key on Ethereum (the UI does not offer it); approval-binding races and extreme deadlines (package tests only); the console's owner-key, rotation, rebalancing and split actions in a browser.
- The browser sweep has run only in Chromium and only on regtest. The next Monero hard fork will require updating the sweep.

## Risks inherent in the design

These follow from the design; testing does not remove them.

- **Closed tab.** A taker paying SOL, ETH or USDC whose tab is closed between the refund cutoff and the maker's claim delay loses everything to a maker that posted a false lock notice. This is mitigated **only** when all of these hold: the offer allows a pause long enough to add time, a watcher acknowledged the swap, the watcher actually freezes, and the taker returns and refunds before the pause ends. What remains: offers without a window (the default); a watcher that is down, late or colluding; a taker away longer than the window (at most 72 hours); and the deposit a refund after a pause can cost.
- **Maker downtime in the sell direction.** A daemon offline for roughly 45 minutes of a funded swap can lose its escrow to a taker's false notice. The same conditions apply with the maker's own watcher; what remains is an outage longer than the window or a watcher that fails too.
- **The longer free option a freeze window gives.** With a window, one side can keep the other's funds tied up, free to walk away, for up to the claim delay plus the window instead of the claim delay alone (17 times longer at 24 hours). In the buy direction the maker prices this with the deposit; in the sell direction there is no maker bond, so takers of such offers carry it.
- **False notice, then withhold.** A maker can post a false notice, wait for the refund and withhold the deposit: the taker loses up to 5% (half after 60 days), the maker pays only in reputation.
- **The treasury gains from unreleased withholds**, a conflict of interest for whoever controls it.
- **USDC freeze.** The issuer can freeze the escrow or pause the token mid-swap; atomicity is then lost.
- **A pool as the only price source.** Since 2026-11-26 a maker may price from a wXMR pool alone; a thin pool can be pushed off-market cheaply by someone who then takes the quote. The daemon warns and averages; it does not prevent it.
- **The wallet-derived key's phishing exposure.** Anyone who gets the user to sign the same message elsewhere holds every uncollected swap of that wallet; wallets do not tie a message signature to a site.
- Also: shallow confirmation depth and Monero reorgs; a compromised browser page; a stolen operator key in the sell direction; secrets that land late; finality stalls; a hosted watcher learning each watched swap's Monero transaction; public maker activity; and, until frozen, trust in the upgrade and caps key.

## Owner decisions outstanding

All 54 items of "Interpretations pending owner sign-off" in `docs/SPEC.md`, numbered as there. On 2026-11-30 the owner accepted all of them at the default built, leaving the choices to the integrator's judgement (the specifics are at the top of that section of the spec). What remains open is noted on the rows below. Those marked **Blocks real use** must be settled before anything real; so must three items outside the list: **the wXMR bridge IDL** has not been supplied, **no licence** has been chosen, and **nobody has been named to hold the admin, upgrade, treasury and owner keys**.

1. Explicit approval on every Ethereum swap ("auto-accept" is the daemon approving after it verifies the taker's proof) **Built:** On.
2. Ethereum lock-notice window **Built:** 10 min + 20 min finality allowance = 30 min.
3. Ethereum claim-delay floor and default **Built:** Floor 120 min, counted from the notice (stricter than "from approval"); daemon default 180 min, because the refund cutoff now includes the finality wait (item 5).
4. Expiry after the final deadline **Built:** 30 days.
5. Refund cutoff: per-confirmation allowance, plus the finality allowance **Built:** 180 s per confirmation and `F` added once: cutoffs of about 21, 45, 90 minutes on Solana and 41, 65, 110 on Ethereum.
6. Depth tiers and their thresholds; whether depth 2 should exist **Built:** 2 below 1 XMR, 10 below 50 XMR, 25 from 50 XMR.
7. Sell-XMR "small fee" **Built:** A refundable take deposit, in the market's asset, capped at 5%.
8. Destination of the treasury's half of a 60-day split (the treasury gains from unreleased withholds) **Built:** The treasury.
9. Hard cap on the approval window **Built:** 3,600 s.
10. Minimum time before `set_ready` (limits a stolen session key) **Built:** `depth × 60 s` after the notice.
11. Ethereum claim window and broadcast margin **Built:** 90 min; 30 min.
12. Advance-approval size limit is per swap, not cumulative **Built:** Per swap.
13. Identity-link delay **Built:** 7 days.
14. Every maker must register on Solana at launch **Built:** Required.
15. Time before anyone may close a settled Solana swap account **Built:** 30 days.
16. Ethereum quotes have no cumulative fill cap (approval bounds exposure) **Built:** No cap.
17. Ethereum default approval window. Because every Ethereum swap is approved explicitly and blocks are 12 s apart, the daemon default is 120 s, so Ethereum offers show DESIGN's "longer than 60 seconds" warning by default. **Built:** 120 s.
18. Cap on the notice window (needed so no refund and claim window can overlap) **Built:** 3,600 s.
19. Cap on open pending swaps per maker. Not in DESIGN. An attacker can fill the slots with refundable locks; the daemon frees them by rejecting unusable locks at once. A per-taker cap was considered and not adopted: it is evaded for free with more wallets and on Solana would add an account to every lock. **Built:** 64.
20. Sell direction: a notice after the deadline is still accepted, and a maker refund after it always holds the deposit **Built:** Accepted until `T_nl`.
21. Sell direction: after the expiry anyone can return a stranded take deposit; the maker's escrow is parked for it **Built:** On.
22. Rejections the maker attributes to unusable taker input or a leaf collision are counted apart from ordinary rejections and left out of the approval rate (the maker's own statement, shown beside the ordinary count) **Built:** On.
23. Seed derived from a wallet signature **Built:** Offered as an option, **off by default** (Amendment 1, section 11.3).
24. Solana quotes on request are public on-chain accounts paid for by the maker, not signed blobs **Built:** On-chain `Quote` account.
25. Third parties can never close a settled Solana swap that holds a revealed share; the taker can after 30 days **Built:** As stated.
26. Zero-amount swaps are refused on both chains (a dust take that rounds to zero would lock the taker's XMR against nothing) **Built:** Refused, `AmountOutOfRange`.
27. Generic exchange driver **Built:** Kraken (`name = "kraken"`), unverified against the live API, disabled by default. No exchange has been named; the venue stays off until one is.
28. On Ethereum an operator address can serve one maker only; someone can register a record naming another maker's intended operator first, forcing that maker to pick another key **Built:** As built.
29. Router ranks offers by `price × (1 + dep_bps × withhold rate)` and treats a maker with no history as withholding every time **Built:** As built.
30. Rebalancer package defaults when a key is absent: alert only, every venue off, floating rate, priority routing, empty allow-list unless the daemon supplies one **Built:** As built.
31. The Ethereum contract is one proxy address backed by an implementation and two linked libraries (code-size limit); an upgrade replaces all three **Built:** As built.
32. The hosted relay sends no CORS headers unless an origin is allow-listed **Built:** Off.
33. The taker's recovery seed is kept in `sessionStorage` for the life of the tab, so a reload resumes without a prompt; sealed in IndexedDB only if the user sets a device passphrase **Built:** As built.
34. The self-hosting start command does not launch Tor (DESIGN: "one command that starts the UI, relay and Tor together"); only the untested compose file brings its own **Built:** As built.
35. The bundle's relay rate limit is 6,000 requests and 1 GiB per minute, 100 times the relay's own default **Built:** As built.
36. Changing an endpoint or key setting of the daemon needs a restart (DESIGN: edits "apply without a restart") **Built:** As built.
37. A release is a directory with checksums; no signature, archive or publication channel **Built:** As built.
38. Solana wallets through the Wallet Standard only; no vendor adapters **Built:** As built.
39. Opposite-side flow is an alert only, and measured refill cost is not fed into the offer deviation automatically **Built:** As built (listed as a follow-up).
40. Not adopted, for the owner to decide whether to cost: verifying ed25519 directly in the EVM on the taker's refund path, which would remove the taker's DLEQ proof and allow true auto-accept on Ethereum **Built:** Not built.
41. Amendment 1: a fresh deployment starts with caps on and zero, so nothing can open until the admin sets them; caps left on when the configuration is frozen are permanent **Built:** Fail closed.
42. Amendment 1: the cap values themselves, per asset **Decided:** 1,000 USD per swap (owner); 10,000 USD open per asset (integrator's figure); the admin key is the deployer's. SOL and ETH caps are those dollar figures converted on the day they are set.
43. Amendment 1: held deposits and parked payouts do not count toward the open value; a direction-B take reserves the maker's whole amount **Built:** As specified.
44. Amendment 1: only the sell direction gets a payout address; on a claim the take deposit goes to it too; anyone may deliver parked proceeds to it **Built:** As specified.
45. Amendment 1: the site name inside the wallet-key message **Open:** still a placeholder. It is checked against the host name the page is served from, so it must be the site's real domain; the wallet-key mode stays unavailable until one exists. Changing it later changes every derived key.
46. Amendment 1: freeze window per offer, 0 (no watcher) by default, 1 to 72 hours otherwise; unfreezing by setting ready is allowed; the maker may name a watcher in the sell direction, where a refund after a freeze can never hold the take deposit **Built:** As specified.
47. Amendment 1: whether the site operator runs a hosted watcher (it would see each watched swap's amount, timing and Monero lock transaction) **Built:** Not decided; the software supports it.
48. The frozen-final time is `max(t_Z + W_z, T_co)`, so a freeze window shorter than the claim delay less the cutoff protects nothing and the UI offers no watcher there **Built:** As built (a correction found by model checking).
49. Watcher service limits: a watch request at most 1 hour old; 200 watched swaps; per-swap and per-day fee limits; node disagreement freezes at the cutoff **Built:** As built.
50. Ethereum signing bounds for unattended keys: pinned chain id, 300 gwei fee cap, a gas-limit ceiling of twice the worst measured request (at least 400,000) **Built:** As built.
51. The taker UI offers the wallet-derived key for Solana wallets only **Built:** As built.
52. The published program hash is the Docker build's; stock `solana-verify verify-from-repo` cannot build this repository layout, so third-party verification needs the project's script **Built:** As built. **Blocks real use:** deploy the Docker-built program binary so the published hash is the reproducible one.
53. An SMT back end for Kani (to prove the arithmetic exactness at full width) and Halmos in acceptance are not installed or required **Built:** Not added.
54. The daemon makes no balance check before sending an Ethereum transaction and sets no gas cap of its own **Built:** As built.

## Before any real use, in this order

1. **Owner sign-offs**: the 54 items, the blocking ones first. Fix `WALLET_KEY_SITE` before anyone uses the wallet-derived key. Changing a protocol constant means regenerating the vectors and re-running the replays and proofs.
2. **Name the exchange** if the exchange venue is to be used, and **choose the site's domain** before the wallet-derived key is offered. (The bridge IDL is in the repository, fetched from chain; the licence is MIT.)
3. **External audit** of the Solana program, the Ethereum contract (linked libraries, storage layout, gas-starved pushes), `escrow-logic` and the core crate, with the DLEQ library, the two-address commitment and the token-account creation inside a claim named in scope.
4. **Trial on test networks**: Solana devnet, Sepolia and Monero stagenet, with real Tor, a real wallet extension, a watcher run as a service, and each venue the owner means to enable; close the end-to-end gaps above.
5. **Decide on a mainnet deployment**: who holds each key, the cap values, and deploy the **Docker-built** program binary so the published hash is the reproducible one; record the release and sign it.
6. **Raise or switch off the caps** when the beta ends, then **freeze**: revoke the Solana upgrade authority, renounce the Ethereum owner, publish the final verifiable builds.

Open follow-up work is under "Post-Amendment-1" in `docs/research/m1-followups.md`.
