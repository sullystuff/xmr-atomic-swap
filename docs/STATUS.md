# ImmortalSwap: status

2026-12-01.

Everything in the design, Amendment 1 (beta caps, fresh payout address, wallet-derived key, model checking, a checkable build, the watcher) and Amendment 2 (no protocol fee during the beta) is built, and the end-to-end suite that runs all of it together on local test chains is green. **None of it has been audited and none of it has ever run on a live network**: no deployment, no real Tor, no real venue or bridge transaction, no real Monero outside a private regtest. It is an experimental system that passes its own tests and proofs; it is not ready to hold anyone's money.

## What is built

| Package | What it is | Recorded evidence |
| --- | --- | --- |
| `crates/escrow-logic` | The pure escrow rules (gates, payout plans, caps, fee, arithmetic, byte validators) shared by the reference model and the Solana program | Kani proofs (below) |
| `crates/swap-core` | Cryptography and encodings, the Monero sweep, the reference model, the vector generator | Vectors regenerate identically |
| `packages/core-wasm`, `packages/protocol` | The core for Node and browsers; types, constants, codecs | The wasm build matches the native results on every vector |
| `solana/` | The Solana program, calling `escrow-logic` for every rule | Replays every Solana row and sequence of the vectors with SOL and USDC, in-process; an invariant-3 walk under every switch |
| `ethereum/` | The Ethereum contract (one proxy, an implementation, two linked libraries) | Replays its vectors with no special cases; storage layout pinned; stateful invariants; an exit walk |
| `tools/svm-rpc` | Test-only JSON-RPC facade over an in-memory LiteSVM | Rust tests and a web3.js suite |
| `packages/sdk` | Chain clients, Monero verification, taker, maker and watcher flows, router, wallet-derived key | Unit suite replays the vectors; integration against the built program, contract and regtest |
| `packages/relay` | Tor relay and allow-listed Monero proxy | Unit tests against a fake SOCKS server |
| `packages/rebalancer` | Venue adapters and router; the wXMR bridge is the default venue | Unit tests against hand-written fixtures; the bridge's encoders checked against its IDL |
| `packages/daemon` | The maker daemon | Unit tests with a crash matrix; an API contract test; an integration test of full swaps |
| `packages/watcher` | The watcher service: view-only lock verification and one permitted call, `freeze` | Unit tests with the real program and contract; an integration run on regtest |
| `apps/console`, `apps/web` | The maker console and the taker web UI | Component tests; browser tests on Solana |
| `tests/e2e` | End-to-end suite, fourteen scenario files | `tests/e2e/COVERAGE.md` |
| `deploy`, `docs/self-hosting`, `releases/`, `scripts/` | Self-hosting bundle, release and verify tooling, release records, rootless Docker set-up | Acceptance test; a double build compared |

## Test counts

Counts from the integrator's own re-runs on 2026-12-01, on the commit that includes Amendment 2 and the fixes for BUG-8 and BUG-9. Where a suite was not re-run by the integrator, the figure is the package author's and is marked so.

| Package | Suite | Result |
| --- | --- | --- |
| `crates/swap-core` | `cargo test -p swap-core` | 136 pass; 27 vector files reproducible |
| `crates/escrow-logic` | `cargo test -p escrow-logic` | 6 pass |
| `crates/escrow-logic`, `crates/swap-core` | `cargo kani` (about 44 minutes) | 59 harnesses, 59 proved (author's figure; not re-run) |
| `solana` | in-process program tests | 139 pass |
| `ethereum` | `forge test` | 221 pass |
| `ethereum` | Halmos, `test/Symbolic.t.sol` (not in acceptance) | 15 of 17 proved, 2 solver timeouts (author's figure; not re-run) |
| `tools/svm-rpc` | TypeScript client tests | 13 pass; Rust tests not re-run |
| `packages/sdk` | unit | 344 pass |
| `packages/sdk` | integration (program, anvil, regtest) | 73 pass (author's figure; not re-run since Amendment 2) |
| `packages/relay` | unit | 73 pass |
| `packages/rebalancer` | unit, including the bridge IDL conformance suite | 231 pass |
| `packages/watcher` | unit, with the real program and contract | 119 pass |
| `packages/watcher` | integration (regtest) | 6 pass (author's figure; not re-run) |
| `packages/daemon` | acceptance | 275 pass; contract test 31 and integration 21 pass (author's figures) |
| `apps/console` | unit and build | 459 pass |
| `apps/web` | unit and build | 283 pass; browser 14 pass (author's figure) |
| `deploy` | acceptance | 119 pass |
| `deploy` | determinism (double builds, both program build methods) | reproduced for the last development snapshot (author's figure; not re-run) |
| `tests/e2e` | full system | 125 pass in 44.2 min, no known failures, nothing left running or in the temp directory. After the rename to ImmortalSwap a full run passed 124 of 125; the one failure was a test still expecting the old name in the tab title, corrected, and that scenario file then passed 10 of 10. The full suite was not run again after that one-line correction. |

## What is proven, and how

- **Both contracts implement the same state machine**: each replays the vectors generated from one reference model, row by row and in sequences, including deadline boundaries, parked payouts, caps, hostile switches and every fee case.
- **The cryptography agrees across implementations** (Rust, wasm, the Solana program, Solidity, viem, `cast`) on the shared vectors.
- **The SDK drives the real program and contract** with real XMR on a two-node regtest.
- **The whole system completes and unwinds swaps** end to end with the real daemon, relay, watcher service and both UIs in Chromium. Of the 31 scenario ids that predate Amendment 1: 19 covered, 9 partly, 2 package-only, 1 not covered. Of Amendment 1's 10: 8 covered, 2 partly.
- **The fee change at system level** (`13-fee`): no fee by default; a fee changed while swaps are open leaves each swap at the fee it opened with; a fee raised under a reviewing taker is refused and re-asked, never absorbed; an offer whose maker limit is below the fee is withdrawn and returns; the ceiling holds; after ownership is renounced the fee cannot change.
- **Model checking (Kani): 59 harnesses, 59 proved**, over `escrow-logic` and the model: conservation of the escrow; at most one party's secret-bearing call enabled at any instant; an exit for each party from every funded state; no admin or maker switch, caps or fee change alters any call but `lock` and `take`; the open value equals the sum of open swaps; a watcher can only freeze; the fee never exceeds the ceiling and a zero-fee claim pays the treasury nothing; no overflow. Bounds: every record the types admit (times within 2^40 s, amounts below 2^124); whole-run properties by induction with two steps by hand; arithmetic exactness only at narrow widths. Not covered: curve arithmetic, proofs of knowledge and DLEQ, account handling, token movement, the Solana runtime, Monero, and all Solidity.
- **Symbolic checks on Ethereum (Halmos):** 11 of 13 proved, two solver timeouts; the contract's gates are not checked symbolically.
- **Nine bugs found by the end-to-end suite, all fixed** (BUG-1 to BUG-9): an ignored refund request (SDK); a refused valid save (console); a refused valid operator instruction, two locks spending one Monero output, an offer refresh parked for good after a crash, and pass-order deciding between two pending locks (daemon); a delivery button that delivered nothing (taker UI); a pool's waiting state not shown (daemon and console); gas caps refusing valid calls (SDK).

## What is not proven

- **No audit** of the contracts, the core crates or anything else. The DLEQ library (`sigma_fun` 0.9.0) has no independent audit; the two-address key commitment on Ethereum is this project's own construction.
- **Never run on any live network.** No devnet, testnet or mainnet deployment; no real Tor; no Monero stagenet or mainnet; no real browser-wallet extension; the watcher never as a hosted service. Nothing here says the site is live.
- **The bridge, exactly as far as it got.** The wXMR bridge is the default refill venue. Its instruction encoders match the bridge's published IDL, and the read-only probe was exercised against right and wrong accounts on the test chain. **No DEX leg and no bridge instruction has ever executed**: the test chain has no bridge program, so an approved refill and an approved redemption both end `failed` there. The IDL describes an interface, not the deployed code. The other venues are tested against hand-written fixtures only.
- **Reproducibility on one machine only.** Release records are unsigned; nothing on-chain exists to compare a hash with.
- **End-to-end gaps:** oversized quotes on request; a dishonest maker on Ethereum; a lock replaced by a fork; the Ethereum timing scenario at depth 10; recovery combined with two key rotations; the watcher's wrong-freeze and maker-side scenarios on Ethereum; the wallet-derived key on Ethereum (not offered in the UI); two opens in one Solana slot; several console owner-key actions in a browser.
- One failure of the daemon's API contract test was seen once and never reproduced.

## Risks inherent in the design

- **Closed tab.** A taker paying SOL, ETH or USDC whose tab is closed between the refund cutoff and the maker's claim delay loses everything to a maker that posted a false notice. Mitigated only when the offer allows a pause long enough to add time, a watcher acknowledged the swap and does freeze, and the taker returns and refunds within the window (at most 72 hours). Offers have no window by default.
- **Maker downtime in the sell direction.** A daemon offline for roughly 45 minutes of a funded swap can lose its escrow to a false notice; the same conditions apply with the maker's own watcher.
- **The longer free option a freeze window gives** to whoever can pause.
- **False notice, then withhold:** the taker loses up to 5% (half after 60 days); the maker pays only in reputation. **The treasury still gains from unreleased withholds** even with the protocol fee at zero.
- **The fee is frozen with the configuration.** Whatever it is when the admin freezes, it stays; during the beta that is zero.
- **USDC freeze** by the issuer breaks atomicity.
- **Pool pricing and bridge custody.** A maker may price from a thin wXMR pool alone, and refills through the bridge leave value with the bridge operator while in transit.
- **The wallet-derived key's phishing exposure**: a signature over the same message obtained elsewhere opens every uncollected swap of that wallet.
- Also: shallow confirmation depth and Monero reorgs; a compromised browser page; a stolen operator key; late secrets; finality stalls; a hosted watcher learning each watched swap's Monero transaction; and, until frozen, trust in the admin and upgrade key.

## Owner decisions

The sign-off list in `docs/SPEC.md` was **accepted on 2026-11-30** at the defaults built, with caps of 1,000 USD per swap, the MIT licence and the bridge IDL in the repository. After it: no protocol fee during the beta (0.05% ceiling), the wXMR bridge as the default refill venue, and the site name `immortalswap.io`. Still genuinely open:

| Open item | What it blocks |
| --- | --- |
| Which exchange | Only the exchange refill venue, which stays off until one is named |
| The treasury address | Nothing while the fee is zero; the destination of the half of a deposit left unreleased after 60 days, and of any fee set later |

Decided by the owner on 2026-12-01 and built or recorded:

- **Domain.** The app is served from `immortalswap.io` itself, not a subdomain, which is what the wallet-derived key's site name already says.
- **Keys.** For the first deployment the project owner alone holds the admin, upgrade and Ethereum owner keys.
- **Freezing.** The contracts are not frozen for now, so the fee and caps stay adjustable. The long-term fee must be set before any freeze.
- **Caps.** 1,000 USD per swap and 10,000 USD open per asset stand.
- **Refills.** Approval of each refill stays the default; `mode = "auto"` is an allowed setting.
- **Name.** The product is ImmortalSwap in both interfaces and the documentation. Code identifiers keep the `xmrswap` prefix.
- **Design doc.** `docs/DESIGN.md` and its original were updated to match what was built.

## Before any real use

1. **External audit** of the Solana program, the Ethereum contract, `escrow-logic` and the core crate.
2. **A supervised first refill against the live bridge**: run the probe, read every line, then one small, test-transfer-sized refill watched to the end, and one small redemption.
3. **A trial on Solana devnet, an Ethereum testnet and Monero stagenet**, with real Tor, a real wallet extension and the watcher as a service.
4. **Deploy the Docker-built program binary** and record the release, so the published hash is the reproducible one.
5. **Set the caps and the long-term fee before freezing**; freezing fixes both for good.

Open follow-up work is under "Post-Amendment-2" in `docs/research/m1-followups.md`.
