# M1 follow-ups: implementation changes owed after the M1 merge

2026-11-21. Written by the architect while folding the M1 deviation files into `docs/SPEC.md`. Each row is a place where the implementation, not the specification, is to change. No code was edited. Everything else in the deviation files was accepted and SPEC.md now matches it.

None of these changes an API that the daemon, console or taker UI call, except where "API" says so.

## By package

| # | Package | Source | What must change | Why |
| --- | --- | --- | --- | --- |
| 1 | `crates/swap-core` (model, vectors) | solana V5, ethereum 13 | The reference model refuses a swap whose `amount` or `xmr` is zero with `AmountOutOfRange`; `transitions.json` and `amounts.json` gain the cases; regenerate. | The two chains must agree. A direction-B dust take that rounds to zero locks the taker's XMR against nothing. The contract's rule is the right one (SPEC 3.1). |
| 2 | `solana/program` | solana V5 | `lock` and `take` refuse `amount == 0` or `xmr == 0` with `AmountOutOfRange`; `post_quote` likewise. | Same. Depends on 1 for the vectors. |
| 3 | `crates/swap-core` (model, vectors) | ethereum 15, 16 | `ChainConsts` gains the caller rules of SPEC 3.13: on Ethereum no "lock/take by someone else" rows are generated (the taker is `msg.sender`), and `withdraw_owed` by an account that is owed nothing expects `NothingOwed`. Regenerate the Ethereum rows and the two sequences. | Vectors must carry chain-specific expectations so that no replay special-cases anything. The vectors are already per chain. |
| 4 | `ethereum` | ethereum 15, 16 | Remove the eight special cases (`foreignOpens`, `foreignPulls`) from the replay once 3 lands; the replay then compares every row as written. | "Each contract MUST replay every row … with no special cases." |
| 5 | `ethereum` | ethereum 4 | Pack the stored swap: an internal storage struct of about 17 slots (`amount` and `deposit` as `uint128` in one slot, small fields beside the addresses), with `getSwap` still returning the frozen interface struct. Re-measure gas. | About 110,000 gas (18%) off every `lock`. A layout cannot change under a live proxy, so it must be done before any deployment. The ABI is unchanged. |
| 6 | `crates/swap-core`, `packages/core-wasm` | sdk D2, D3 | Export `modelApply`, `modelEnabled` and `tierValue` through wasm (API addition). | One implementation of the state machine and of tier lookup. |
| 7 | `packages/sdk` | sdk D2, D3 | Once 6 lands, `apply`, `enabled` and `tierValue` call the core; delete `src/machine/model.ts`'s port and the copy in `registry/pricing.ts`. Exported names and types stay. Update the port for 1 and 3 in the meantime. | SPEC 2: TypeScript does not re-implement the protocol. |
| 8 | `packages/sdk` | sdk F9, P2, P4, D10 | Finish M2: fill in `test:integration` against the built program (`svm-rpc`), the contract (anvil) and regtest; measure per-call gas and replace the 150,000 placeholder in `ethSessionBudget`; run the v0 lookup-table transaction; confirm the `bytes32` / `revealed` byte-order assumption with the contract; add the 10,000-lamport fee of approval transactions to fee budgeting. | The SDK has not yet been run against anything real. A wrong session budget is a lost automatic refund. |
| 9 | `packages/sdk` | sdk F7 | Derive past identity links from `LinkChanged` events (both chains) in addition to the client-side `LinkMemory`. | DESIGN: a maker cannot shed a bad record by unlinking. A fresh client currently sees only current links. |
| 10 | `packages/protocol` | relay R2, R8 | Add the relay error shape and code list (`RelayError`), and export the pinned development program id (from `interfaces/solana/program-id.txt`) and, per release, the contract address (API addition). | The UI must tell "relay refused" from "maker refused"; the relay, the UI and the self-hosting bundle need one source for the program id. |
| 11 | `crates/swap-core` (vectors) | solana T7 | Each `amounts.json` case carries a `chains` field; the seven cases above `u64` are marked Ethereum-only. | So the Solana replay skips by data, not by a count in test code. |
| 12 | `packages/rebalancer` | rebalancer A3 | The settings schema accepts `[rebalance.venues.exchange.withdraw_keys]` (address to key name) and passes it to the Kraken driver. | The schema rejects unknown keys, and SPEC 7.2 now defines this one. |
| 13 | `tests/monero-regtest` (WP1) or `tests/e2e` (WP11) | wp1 C13 | Produce a real duplicate-one-time-key transaction on regtest (a small builder with a chosen tx private key) for scenario N-2. | The recorded vector is synthetic. |

## For the project owner (not code)

| # | Item | Source |
| --- | --- | --- |
| O1 | Place the current wXMR bridge IDL at `packages/rebalancer/vendor/wxmr_bridge.json`; confirm the deployed bridge matches its source. | rebalancer A1, `BRIDGE-ASSUMPTIONS.md` |
| O2 | The rulings listed as items 26 to 32 of "Interpretations pending owner sign-off" in `docs/SPEC.md`. | several |

## Order

1, 3, 11 (one regeneration of the vectors) → 2, 4, and the SDK port update in 7 → 6 → 7. Item 5 is independent. Items 8 and 10 should land early in M3: the daemon and UIs build on the SDK and need the program id and relay error types.

## Status of the M1 items (2026-11-23)

All thirteen are done.

| # | Status |
| --- | --- |
| 1 | done (`50029d1`) |
| 2 | done (`c5b8788`) |
| 3 | done (`50029d1`) |
| 4 | done (`209384a`) |
| 5 | done (`530747d`; layout in `ethereum/STORAGE.md`) |
| 6 | done (`13f3cf9`) |
| 7 | done (`b4ad507`) |
| 8 | done (`b4ad507`; session gas 271,000 per call) |
| 9 | done (`b4ad507`) |
| 10 | done (`bc79781`) |
| 11 | done (`50029d1`) |
| 12 | done (`85abcaa`) |
| 13 | done (`tests/e2e/tools/dupkey`, scenario N-2) |

Owner items: O1 (bridge IDL) is **open**; O2 is superseded by the sign-off list in `docs/SPEC.md`, now 40 rows, all **open**.

## Post-M4

Found while folding the M3 and M4 deviation files into the specification. None blocks the test suites; all should be settled before any real use.

| # | Package | Source | What should change | Why |
| --- | --- | --- | --- | --- |
| P1 | `tests/e2e` | COVERAGE.md | Add the missing system-level scenarios: M-3 (oversized quotes from the live daemon, all four markets), M-4 (needs a daemon test hook), X-2 at depth 10, a dishonest maker on Ethereum, a lock replaced by a fork, V-1 with two key rotations, and the console's owner-key, rotation, rebalancing and split actions in a browser. | Each is proven only in package tests or not at all. |
| P2 | `packages/daemon` | daemon M3 | Opposite-side flow as an automatic deviation change (with a mode), and the measured refill cost fed into the offer deviation. | DESIGN lists both; today they are an alert and an unused figure. |
| P3 | `packages/daemon`, `packages/protocol` | console requests 1, 2, 4 | Swap detail carries the parked amount and, on Ethereum, the address that must sign the withdrawal; a field reports held wXMR. | The console offers "Withdraw parked payout" everywhere and cannot check the signing account. |
| P4 | `packages/relay` | deploy Q1, D3 | A separate budget for the Monero proxy (or an exemption for loopback clients). | The bundle has to raise the relay's limits a hundredfold for one page's lock checks. |
| P5 | `packages/protocol`, `apps/web` | web W11 | Export the protocol lookup-table address once a deployment exists; the large-swap tool then opens two USDC legs per transaction. | Optimisation, already proven in `svm-rpc`. |
| P6 | `tools/svm-rpc` | web hand-over | `startSvmRpc` skips ports browsers refuse (6000, 6665 to 6669, …). | An intermittent `bad port` failure in browser tests. |
| P7 | `tests/monero-regtest` | sdk I11 | `ensureFunded` mines to 720 blocks, not 160, before anything sweeps through swap-core. | Decoy selection fails intermittently on a short chain. |
| P8 | `deploy` | deploy D10, D11 | Build and run the compose file and Dockerfiles once on a machine with Docker; compare the Rust-to-wasm build across machines; add signing when the owner has a key and a publication channel. | Never built; reproducibility observed on one machine only. |
| P9 | `apps/console` | console 6 | Test owner signing with real wallet extensions on both chains. | Fake wallets only so far. |
| P10 | `apps/web` | BUGS.md O1, O2 | Do not show "2 of 2 confirmations on every node" while a node is failing; retry the automatic next wave when offers were stale. | Wording claims more than is known; a manual click is needed today. |
| P11 | `packages/daemon` | daemon BUG-4 notes | Move proof generation to a worker thread (one proof still stalls the loop for about 0.2 s; the proof at `fund` is inline). | Latency of the maker endpoint. |
| P12 | `packages/rebalancer` | rebalancer A1, A2, A10 | Check the bridge adapter against the owner's IDL in the repository; record real fixtures for each venue with the owner's keys; verify the Kraken driver against the live API. | Everything venue-side is tested against hand-written fixtures. |

## Status of the Post-M4 items (2026-11-29)

| # | Status |
| --- | --- |
| P1 | **Open** in part: M-3, M-4, X-2 at depth 10, a dishonest maker on Ethereum, a fork-replaced lock, V-1 with rotations and the console's owner-key pages are still not run at system level |
| P2 | **Open** (opposite-side flow and refill-cost feedback) |
| P3 | Closed for parked payouts (`parked[]` with amount, account and action; `deliver-owed`). **Open** for a held-wXMR figure |
| P4 | **Open** (relay budget for the Monero proxy) |
| P5 | **Open** (lookup-table address needs a deployment) |
| P6 | **Open** (see N7 below) |
| P7 | **Open** unless the harness was changed; the SDK and e2e harnesses mine to 720 themselves |
| P8 | Closed in part: the compose file was built once with rootless Docker and the program's Docker build compared across two directories. **Open**: cross-machine comparison, signing |
| P9 | **Open** (real wallet extensions) |
| P10 | **Open** (two UI wording items) |
| P11 | Closed in part: the Ethereum key pool is generated in the background. **Open**: a worker thread (N8) |
| P12 | **Open** (bridge IDL, real fixtures, Kraken) |

Amendment 1 itself (work packages A1 to A10) is done; the watch-request format and the notice-key functions moved into the core.

## Post-Amendment-1

| # | Package | Source | What should change | Why |
| --- | --- | --- | --- | --- |
| N1 | `apps/web` | e2e report | Say when an offer's size is limited by the protocol cap. Once the daemon has shrunk an offer to fit the cap, the page presents the smaller size as the offer's own and the cap wording shows only briefly. | The user cannot tell a maker's limit from the protocol's. The daemon already publishes `capacity_limit` and `cap_reached`; the on-chain offer carries only a capacity. |
| N2 | `apps/web`, `packages/sdk` | e2e report | An associated token account given as a payout is refused as "not an address"; it should be refused as a token account, with the hint to give the wallet that owns it. | Wrong reason shown. |
| N3 | `tests/e2e` | COVERAGE.md | Run at system level: Z-2 and Z-3 on Ethereum; the wallet-key mode on Ethereum (needs N4); a watcher reached through `allowed_origins`; an actual venue refill; plus everything still open under P1. | Unproven beyond package tests. |
| N4 | `apps/web` | web A9 | Offer the wallet-derived key for Ethereum wallets (the SDK and core implement it), or record the owner's decision not to (sign-off 51). | Half of section 11.3 is unreachable from the UI. |
| N5 | `packages/daemon`, `packages/protocol` | console requests | `SwapDetail.last_error` is free text; give it a code beside the sentence, as the other refusals have. | The console cannot act on it. |
| N6 | `packages/core-wasm` | deploy Q6 | Pass `--remap-path-prefix` for the workspace root and the cargo home in the package's own build script. | Today only builds made through `run release` / `run verify` are comparable; an ordinary web build differs per directory and user. |
| N7 | `tools/svm-rpc` and test helpers | web hand-over, e2e | Port-0 binds can land on ports that `fetch` and Chromium refuse; skip them in the helper. | Intermittent test failures. |
| N8 | `packages/daemon` | daemon notes | A worker thread for DLEQ proof generation (one proof still stalls the loop for about 0.2 s; the proof at `fund` is inline). | Maker endpoint latency. |
| N9 | `solana/` layout or `deploy` | deploy E14, E15 | Make the program buildable by stock `solana-verify` (for example by vendoring `escrow-logic` into the program's tree at release time, or a workspace layout the tool accepts), so a third party can verify from the repository without the project's script; and remove the path dependence of the local build. | Third-party verification is the point of a published hash. |
| N10 | `crates/escrow-logic` | KANI.md | Decide on an SMT back end for the arithmetic-exactness and long-sequence harnesses; have the solver do the two induction steps now done by hand, if one can. | Sign-off 53. |
| N11 | `ethereum/` | ethereum A10 | Resolve the two Halmos timeouts (split the checks or change solver); consider symbolic checks of the gates. | 11 of 13 is not 13. |
| N12 | `packages/watcher`, `deploy` | watcher and deploy notes | Run the watcher as a real service on a test network: funded keys, a public reverse proxy, alerting on `window_missed`. | Never done. |
| N13 | `docs/DESIGN.md` | daemon price-source note | The Decisions table still says a wXMR pool is a cross-check only; the owner changed that on 2026-11-26. | DESIGN and the build disagree. |

## Status of the Post-Amendment-1 items (2026-12-01)

None is recorded as closed in the repository's history since they were listed, except N13, which is now three places (D1 to D3 below). N1 to N12 are **open**. The Post-M4 item P3's remainder (a held-wXMR figure) is still open as C1 below; `redeem-held` itself is built.

Amendment 2 (the protocol fee as configuration), the bridge as the default venue, the site name, and the fixes for BUG-8 and BUG-9 are done.

## Post-Amendment-2

| # | Package | What is open | Why |
| --- | --- | --- | --- |
| B1 | `packages/rebalancer`, `packages/daemon`, owner | **The bridge's DEX leg and every bridge instruction have never executed.** The test chain has no bridge program: an approved refill and an approved redemption both end `failed` there. The first real refill must be supervised, small (test-transfer-sized), against the live bridge, after running the probe and reading every line; then one small redemption. | The default refill venue is the least-proven path in the system. |
| B2 | `packages/rebalancer` | Confirm against the live bridge what the IDL cannot: that the deployed program behaves as its IDL says, the heartbeat page seeds, the mint and decimals, the fee arithmetic and rounding (`BRIDGE-ASSUMPTIONS.md`). | An IDL describes an interface, not the deployed code. |
| S1 | `packages/daemon`, `tests/e2e` | Two opens in one Solana slot: contention is ordered by slot and then by swap reference, not by position in the slot; the case cannot be produced on `svm-rpc`. Read the transaction's position, or prove the fallback harmless on a real cluster. | BUG-9's stated limit. |
| C1 | `packages/daemon`, `packages/protocol` | Console request: report how much wXMR the wallet holds. | The console cannot show what `redeem-held` would redeem. |
| C2 | `packages/daemon`, `packages/protocol` | Console request: the rebalancer's warnings are not in the API. | The console cannot show them. |
| C3 | `packages/daemon`, `packages/protocol` | `SwapDetail.last_error` is still free text (N5). | The console cannot act on it. |
| T1 | `packages/daemon` | One intermittent failure of the API contract test: seen once, not reproduced in about 50 reruns, never seen in the end-to-end suite. Unexplained. | An unexplained failure in the package that holds the keys. |
| D1 (done 2026-12-01) | `docs/DESIGN.md` (owner) | Decisions row "Price sources: a wXMR pool is a cross-check only" → the maker chooses its price sources (2026-11-26). | The design doc differs from what was built. |
| D2 (done 2026-12-01) | `docs/DESIGN.md` (owner) | Decisions row "Protocol fee: 0.05% of each completed swap" and the two-chain table → 0.05% is the ceiling; no fee during the beta; admin-set, pinned per swap (2026-11-30). | Same. |
| D3 (done 2026-12-01) | `docs/DESIGN.md` (owner) | "Liquidity rebalancing": venues listed with none preferred and the example's `mode`/venue list → the wXMR bridge is the default venue, in `approve` mode (2026-11-30). | Same. |
| F1 | owner, at deployment | Set the long-term fee and the caps before `freeze_config` / `renounceOwnership`; both are fixed for good afterwards. | Cannot be undone. |

Still open from before: P1, P2, P4, P5, P6 (= N7), P7, P8 (cross-machine comparison, signing), P9, P10, P11 (= N8), P12 (real venue fixtures, Kraken), and N1 to N12.

