# Amendment 2, step 1: the protocol fee becomes configuration

Owner decision, 2026-11-30: **no protocol fee while the protocol is in beta.** This file is the design and the full interface delta as built in `crates/`, `interfaces/`, `packages/core-wasm` and `packages/protocol`. The architect folds it into `docs/SPEC.md`; nothing here edits the spec.

"Choice" = the decision text left it open and the smallest sound reading was taken. "Note" = built as decided, but the next package needs to know.

## 1. The rule

| | |
| --- | --- |
| Fee in force | `fee_bps`, set by the admin (the authority that sets the caps: Solana `Config.admin`, Ethereum the owner) with a dedicated call. Raising and lowering are both allowed. |
| Ceiling | `MAX_FEE_BPS = 5` (0.05%), a constant of the code on both chains. A call above it is refused with `FeeTooHigh`. Proved (section 7). |
| Fresh deployment | `fee_bps = 0` (`INITIAL_FEE_BPS`). |
| Pinned per swap | `lock` and `take` copy the fee in force into the swap (`Swap.fee_bps` / `Swap.feeBps`). No later call reads the configuration: a claim takes `floor(amount × swap.fee_bps / 10^4)`. |
| Invariant 3, extended | A fee change cannot block, delay or alter any call on an open swap. Only `lock` and `take` read the fee in force. |
| Zero is exact | `fee_of(amount, 0) = 0` for every amount. A zero payout is not a payout: a claim at 0 bps has one payout (the claimer's side) and nothing is transferred to, accrued for or parked for the treasury. |
| 60-day split | **Unchanged.** `split_deposit` still pays the treasury `floor(D/2)` of a withheld deposit. That is not the protocol fee, does not read `fee_bps`, and still happens at a fee of zero. |

Model: `escrow_logic::fee` (`MAX_FEE_BPS`, `INITIAL_FEE_BPS`, `set_fee`, `fee_accepted`), `ChainConsts::max_fee_bps` (was `fee_bps`), `Env::fee_bps`, `OpenArgs::max_fee_bps`, `GateError::{FeeAboveMax, FeeTooHigh}`.

## 2. Who pays, and the binding rule

The fee is deducted from the claimer's payout, so the claimer pays it:

| Direction | Claimer = payer | Opens the swap | Where the payer states its limit |
| --- | --- | --- | --- |
| A (taker pays the chain asset) | **maker** | taker (`lock`) | in what the maker publishes or signs: Solana `Offer.max_fee_bps` / `Quote.max_fee_bps`; Ethereum `Quote.maxFeeBps` |
| B (taker pays XMR) | **taker** | taker (`take`) | an argument of `take`: Solana `TakeArgs.max_fee_bps`; Ethereum `take(..., uint16 maxFeeBps)` |

**Rule: the payer states the highest fee it accepts, `max_fee_bps`; an open while `fee in force > max_fee_bps` is refused with `FeeAboveMax`.** Checked in the open's own transaction against the configuration at that instant, so a fee raised earlier in the same block cannot be imposed on an open that was already signed.

Why a maximum and not the exact fee: a fee *lowered* between reading and opening would refuse an open the payer is happy with. A payer that wants "exactly what I saw" passes what it saw.

Why this is the smallest change that protects the payer:

1. **Direction B needs a taker argument.** The taker is the payer and the signer; nothing it already signs binds the fee in force. `min_receive` is compared with the gross amount and stays so (changing its meaning would mix slippage with the fee and give no distinct error). One `u16` appended to `take`.
2. **Direction A cannot use an argument of `lock`.** The payer (maker) does not sign the open. Its limit must be in what it published: the offer or quote. On Solana the terms hash preimage already has a fee field (the program wrote the constant 5 there). That field now carries `Offer.max_fee_bps`. So `expected_terms_hash`, which the taker already passes, also fixes the maker's limit, and **an offer that accepts up to the ceiling hashes exactly as before** (`terms.json` is unchanged). `LockArgs` is unchanged.
3. **Ethereum direction A: the signed quote gains `maxFeeBps`.** A signed quote is the only thing the maker has said. This changes the EIP-712 `Quote` type hash and lengthens the compact quote by two bytes (section 4). The alternative, a per-maker on-chain setting, costs a storage field, a call and an event, defaults every maker to "refuse" after the first raise, and leaves the limit out of the thing the taker actually holds. Rejected.
4. **Advance approvals do not bind the fee and are unchanged** (Solana 190-byte approval, Ethereum `Approval`). An approval admits a taker to an offer or quote; the fee limit is a term of that offer or quote.
5. In direction B the offer's or quote's `max_fee_bps` is **not** checked (the maker does not pay); in direction A there is no taker limit (the taker does not pay). One limit per open: the payer's.

A value of `max_fee_bps` above the ceiling is accepted and means "any fee" (the ceiling still holds).

Check order at an open (Choice): state, caller, `Paused`, mode, `ApprovalRequired`, bounds, `MathOverflow`, `AmountOutOfRange`, `PayoutInvalid`, `WatcherNotAllowed`, **`FeeAboveMax`**, caps (`SwapCapExceeded`, `OpenCapExceeded`), `TooManyPending`. (`FeeTooHigh` at an open is unreachable: the configuration never exceeds the ceiling. The model keeps the check.)

`set_fee` check order: caller (`Unauthorized`), then the ceiling (`FeeTooHigh`). Setting the current value again is accepted and emits the event.

## 3. Solana: interface delta (`interfaces/solana/xmr_swap.idl.json`)

Nothing existing is renumbered or reordered. No existing instruction's account list changed. No event changed.

| Kind | Item | Detail |
| --- | --- | --- |
| Instruction (new) | `set_fee(fee_bps: u16)` | accounts `[admin (signer), config (writable, PDA "config")]`, the list of `set_caps`. Discriminator `sha256("global:set_fee")[..8]`. `Unauthorized`, `ConfigFrozen` after `freeze_config` (Choice: as `set_caps`; a frozen configuration keeps its fee for good), `FeeTooHigh` above 5. Emits `FeeChanged`. |
| Constant (new) | `MAX_FEE_BPS: u16 = 5` | `#[constant]`; in the IDL's `constants`. `check-idl.mjs` now compares constants by name, type and value. |
| Account field | `Config.fee_bps: u16` at **offset 188** | the first two bytes of `reserved`; `reserved` is now `[u8; 66]` at 190. Size 256 unchanged. Zero after `initialize`. |
| Account field | `Offer.max_fee_bps: u16` at **offset 738** | from `reserved`, now `[u8; 28]` at 740. Size 768 unchanged. |
| Account field | `Quote.max_fee_bps: u16` at **offset 166** | from `reserved`, now `[u8; 24]` at 168. Size 192 unchanged. |
| Argument struct | `OfferTerms.max_fee_bps: u16` | appended (`set_offer` data grows by 2). |
| Argument struct | `QuoteTerms.max_fee_bps: u16` | appended (`post_quote` data grows by 2). |
| Argument struct | `TakeArgs.max_fee_bps: u16` | appended (214+32+2 bytes without an approval). |
| Argument, type | `set_eth_quote.quote`, `EthQuoteSlot.quote`: `[u8; 255]` → `[u8; 257]` | consequence of the Ethereum quote's new field. A slot is 331 bytes; `EthBoard` uses 1,365 of its 1,408. Opaque to the program. |
| Errors (appended) | `6055 FeeTooHigh`, `6056 FeeAboveMax` | 57 errors. |
| Event (new) | `FeeChanged { old: u16, new: u16, at: i64 }` | |
| Unchanged | `LockArgs`, `Swap` (it already has `fee_bps` at 232), `SwapOpened`, `Claimed`, every account list | UIs read a swap's fee from `Swap.fee_bps`. |

Terms hash (`swap_core::solana::terms_hash`, 58-byte preimage): the `u16` after `dep_bps` is `Offer.max_fee_bps`, where the constant `FEE_BPS` was.

What the program's owner must add (handler bodies are theirs):

1. `set_fee` with the checks above; `#[constant] MAX_FEE_BPS`; `Config.fee_bps`; `FeeChanged`; the two errors, appended in this order.
2. `set_offer` / `post_quote`: store `max_fee_bps`; the terms hash uses `offer.max_fee_bps` in place of `FEE_BPS`.
3. `lock`: `require!(config.fee_bps <= offer.max_fee_bps)` (or the quote's) else `FeeAboveMax`; `swap.fee_bps = config.fee_bps`.
4. `take`: `require!(config.fee_bps <= args.max_fee_bps)` else `FeeAboveMax`; `swap.fee_bps = config.fee_bps`. The offer's limit is not checked.
5. `claim`: the fee is `fee_of(amount, swap.fee_bps)` (it already reads the swap's field if it goes through `escrow_logic::machine::plan`). **When the fee is 0: no transfer or CPI to the treasury, no park, and no check of `treasury_vault`** (a USDC claim with `treasury_vault = None`, or with an account that is not a valid token account, must succeed at a fee of zero). The account list is unchanged: `treasury` stays in it, is the fixed PDA created by `initialize`, and is not written at a fee of zero.
6. Remove the constant `FEE_BPS` from the claim and open paths (`solana/program/src/constants.rs`, `state.rs`).

Upgrade note: on an already-initialised deployment the new fields read 0 from the old reserved bytes: fee 0 (the fresh value), and offers and quotes that accept only a fee of 0 until re-posted. Offers posted before the upgrade also carry a terms hash computed with 5; they must be re-posted. There is no production deployment.

## 4. Ethereum: interface delta (`interfaces/ethereum/IXmrSwap.sol`, ABI regenerated)

| Kind | Item | Detail |
| --- | --- | --- |
| Function (new) | `setFeeBps(uint16 newFeeBps)` | owner only (`Unauthorized`), `FeeTooHigh` above 5. Emits `FeeChanged`. |
| View (new) | `feeBps() returns (uint16)` | the fee in force. |
| View (new) | `MAX_FEE_BPS() returns (uint16)` | the ceiling, 5: a public constant. |
| Event (new) | `FeeChanged(uint16 oldFeeBps, uint16 newFeeBps)` | |
| Errors (appended) | `FeeTooHigh()`, `FeeAboveMax()` | 43 errors. |
| Struct field | `Quote.maxFeeBps: uint16`, appended | EIP-712 type string ends `...,uint64 quoteId,uint32 freezeWindow,uint16 maxFeeBps)`; type hash `0xe3271e61fd7ddc4e11400cf167c3d9abc15605298a795dc9c404de08da03d83e` (`cast keccak`). Compact form: `maxFeeBps` (u16 LE) at 255..257; 257 bytes, 322 signed; the old lengths are refused. |
| Function signature | `take(..., address payout, uint16 maxFeeBps)` | one argument appended; the selector changes. `lock` is unchanged (the limit is `q.maxFeeBps`). |
| View struct | `Swap.feeBps: uint16`, appended after `tFreeze` | `getSwap` returns the fee the swap opened with. |
| Unchanged | every other function, every existing event (`Claimed(..., paid, fee)` reports 0 at a fee of zero), `Approval` | 53 functions, 31 events. |

Storage (for `ethereum/STORAGE.md`, which its owner edits): **no new slot.**

* Root (`SwapStore.Layout`): `uint16 feeBps` at **slot 14, offset 1** (2 bytes), packed after `bool capsOn` (slot 14, offset 0). Declare it immediately after `capsOn`. An open already reads slot 14 for the cap switch, so reading the fee costs no extra `SLOAD`. Zero after `initialize`.
* Swap record (`SwapStore.Record`): `uint16 feeBps` at **slot 6, offset 30** (2 bytes), the two spare bytes after `depBps` (`makerKey` 20 + `tNoteDeadline` 8 + `depBps` 2). Written by `lock`/`take` in the write that already stores `depBps` (no extra `SSTORE`); `fund`, which later writes the address half of slot 6 in direction B, keeps it as it keeps `depBps`. Still 26 slots.
* `MAX_FEE_BPS` is a constant: no storage.

What the contract's owner must do:

1. `setFeeBps`, `feeBps`, `MAX_FEE_BPS`, the event and the two errors; the two storage fields at the positions above; `Packing.t.sol` pins them.
2. `Quote.maxFeeBps` in the struct hash (`QUOTE_TYPEHASH` above) and in whatever reads the compact form.
3. `lock`: `if (feeBps > q.maxFeeBps) revert FeeAboveMax();` `take`: `if (feeBps > maxFeeBps) revert FeeAboveMax();` (the quote's limit is not checked). Both: `record.feeBps = feeBps`.
4. `SwapSettle` claim: `fee = bpsOf(amount, record.feeBps)` in place of `SwapMath.FEE_BPS`; **when `fee == 0`, do not touch `treasuryAccrued`** (no `SSTORE`, no event beyond `Claimed` with `fee = 0`). The split path (`treasuryAccrued += toTreasury`) is unchanged.
5. Replay `transitions.json` with `env.fee_bps` (absent = 5) as the configured fee and `args.max_fee_bps` (absent = 5) as the payer's limit; replay `fee.json`.

Upgrade note: a record written before the upgrade reads `feeBps = 0` and would settle with no fee. There is no production deployment.

## 5. Vectors (one regeneration; 27 files)

Every row and sequence that existed keeps 5 bps as its environment and is **byte for byte what it was**. To make that checkable, the two new keys are written only when they differ from 5: an absent `env.fee_bps` means 5, an absent `args.max_fee_bps` means 5.

| File | Change |
| --- | --- |
| `transitions.json` | All 1,198 existing rows are unchanged and keep their index; all 649 sequences and 4 multi-sequences are unchanged. Added at the end of `rows`: 28 fee rows (7 per chain and direction). Added: 98 sequences `fee/...`, 4 multi-sequences. `summary` and two `how_to_replay` texts updated. |
| `fee.json` | New: 29 cases (`set_fee` 11, fee of a claim 11, the binding 7) and the rules. |
| `deadlines.json` | One key renamed per chain in `constants`: `FEE_BPS` → `MAX_FEE_BPS` (value 5). No case changed. |
| `eip712.json` | The `Quote` type gained `maxFeeBps`: every quote digest, signature and compact form changed (unavoidable); two quotes added (`maxFeeBps` 0 and 2). Approvals, swap ids, open hashes unchanged. |
| `envelope.json` | One case: the largest quote response is 4 base64 characters longer. |
| the other 22 | Unchanged, `terms.json` and `wallet_seed.json` included. |

New rows (each chain, each direction): opened at a fee of zero; fee in force exactly the limit; one above (`FeeAboveMax`); limit 0 at fee 0, at fee 1 and at the ceiling (`FeeAboveMax` twice); a limit above the ceiling.

New sequences (each chain, each direction):

* `fee/<dir>/opened-at-zero-claims-with-no-fee`: the claim has one payout, with `treasury_can_receive = false`: nothing is paid or parked.
* `fee/<dir>/raised-while-open` (0 → 5 after the open): settles at 0.
* `fee/<dir>/lowered-while-open` (5 → 0 after the open): settles at 5 bps.
* `fee/<dir>/opened-at-2-bps` (later 4): pays `floor(amount × 2 / 10^4)`.
* `fee/<dir>/changed-after-open/<exit>`: every exit sequence of Amendment 1 with the fee set to 0 right after the open; the generator asserts each step's result equals the unchanged run.
* Multi-swap `fee/<dir>/each-swap-keeps-the-fee-it-opened-with`: three swaps open at 0, 5 and 3 bps (one open with limit 0 is refused at 5), the fee is then 1, and each claim pays the treasury its own swap's fee (nothing, 5 bps, 3 bps).

`set_fee` cases: at the ceiling, one above and far above (`FeeTooHigh`), to zero, lowered, raised, unchanged, and by the treasury authority, an operator and a stranger (`Unauthorized`, also when above the ceiling).

## 6. Packages

`@xmrswap/core-wasm`: `maxFeeBps()`, `initialFeeBps()`, `setFee(isAdmin, newFeeBps)`, `feeAccepted(feeBps, maxFeeBps)`; `EthQuote.maxFeeBps` (required); `TermsHashFields.maxFeeBps` (`feeBps` kept as the old name; default 5); `ModelEnv.fee_bps`, `ModelOpenArgs.max_fee_bps`.

`@xmrswap/protocol`:

* `MAX_FEE_BPS = 5`, `INITIAL_FEE_BPS = 0`, `ProtocolFee`, `feePayer(direction)`, `feeRefusal(feeBps, maxFeeBps)`, `feeOfClaim(amount, feeBps)`.
* `ChainConsts.feeBps` is **removed**; `ChainConsts.maxFeeBps` replaces it. A caller that used the constant no longer compiles and must read the chain.
* `OFFSET.config.feeBps = 188`, `OFFSET.offer.maxFeeBps = 738`, `OFFSET.quote.maxFeeBps = 166`; `COMPACT_QUOTE_LEN = 257`, `COMPACT_QUOTE_SIGNED_LEN = 322`.
* Generated codecs: `Config.feeBps`, `Offer.maxFeeBps`, `Quote.maxFeeBps`, `OfferTerms`/`QuoteTerms`/`TakeArgs.maxFeeBps`, instruction `setFee`, event `FeeChanged`, errors.
* `EIP712_TYPES.Quote`, `EIP712_TYPE_STRINGS.Quote`, `EthQuote.maxFeeBps`; `ETH_ERROR_NAMES` (43).
* Daemon API: `StatusResponse.fees: ChainFee[]` (`fee_bps`, `max_fee_bps`, `accepted_max_fee_bps` per chain), `SwapSummary.fee_bps`.

## 7. Proofs (Kani)

New group `fee` (`crates/escrow-logic/src/proofs/fee.rs`); results and times are in `crates/escrow-logic/KANI.md`.

| Harness | Property |
| --- | --- |
| `the_fee_in_force_never_exceeds_the_ceiling` | From a fresh deployment, over any 8 `set_fee` calls by any callers with any values, the fee stays within 5 and changes only by the admin. |
| `an_open_pins_the_fee_in_force` | An accepted `lock`/`take` has `swap.fee_bps == fee in force <= max_fee_bps <=` ceiling; a fee above the payer's limit is always refused; a fee of 0 never refuses. |
| `no_call_changes_the_fee_a_swap_opened_with` | For every record, call, caller and instant and any two fees in force: same decision, and the swap keeps its fee. |
| `a_fee_change_alters_no_exit` | Carrying out any row with any payout plan gives the identical result under any two fees in force. |
| `a_claim_at_zero_fee_pays_nothing_to_the_treasury` | Real arithmetic, fee 0: everything held leaves to the claimer's side; no payout names the treasury; nothing is parked for it, whether or not it can receive. |
| `a_claim_at_the_ceiling_conserves_the_escrow` | Real arithmetic, fee 5: what leaves is exactly what was held. |

Changed: `sane()` (the assumption of every "every record" harness) now admits any `fee_bps` up to the ceiling instead of exactly 5, so every existing conservation, window, exit and switch proof now covers every fee. `fee_and_deposit_never_exceed_the_amount` reads `max_fee_bps`.

## 8. What the other owners must do

* **Solana program**: section 3, items 1 to 6; then `check-idl` passes again.
* **Ethereum contract**: section 4, items 1 to 5; `STORAGE.md`; `check-abi`.
* **SDK**: read the fee (`Config.fee_bps` / `feeBps()`) and never assume 5. Solana `take`: pass `max_fee_bps`. Ethereum `take`: pass `maxFeeBps`. Terms hash: use the offer's `max_fee_bps`. Quotes: `maxFeeBps` in the typed data and the 257-byte compact form. Quote the taker's receive amount in B net of the fee in force and pass that fee as the limit (Choice for the SDK owner: exactly the fee shown, so a raise is refused, not absorbed). Map `FeeAboveMax` to "the protocol fee changed; review and retry".
* **Daemon**: a setting for the highest fee its offers and quotes accept (`max_fee_bps`); report `fees` in the status; price direction A with the fee in force; use `swap.fee_bps` in accounting; `set_offer`/`post_quote`/Ethereum quotes carry the limit.
* **UIs**: show "protocol fee: X% (maximum 0.05%)" from the chain; for an open swap show the swap's own fee; show who pays (maker in A, taker in B); admin page: `set_fee` / `setFeeBps`.
* **Deploy**: a fresh deployment needs no fee step (0). Changing it later is one admin call per chain.
