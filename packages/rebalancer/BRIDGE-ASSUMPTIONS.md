# wXMR bridge: what the IDL confirms and what is still assumed

The bridge's IDL is in the repository at `vendor/wxmr_bridge.json` since 2026-11-30. It was
fetched from the IDL account the bridge publishes on its program
(`EzBkC8P5wxab9kwrtV5hRdynHAfB5w3UPcPXNgMseVA8`) and is identical in content to the operator's
source copy.

The adapter now **reads** its interface from that file (`src/bridge/idl.ts`): discriminators,
instruction arguments, account order and flags, account and event layouts, enum order and PDA
seed constants. None of those is written by hand in `src/`.

**The adapter has never been run against the live bridge.** An IDL says what the interface
looks like; it does not show that the deployed program behaves that way. Run
`WxmrBridgeAdapter.probe()` (read-only) and then one small real refill before trusting it.

## How drift is caught

| Check | Where |
| --- | --- |
| The vendored IDL still says what the adapter was built against: an independent, hand-written table of every row below is compared with the file and with what the code derived from it | `test/bridge-idl.test.ts` |
| The file is missing | A failure, with the file named: the conformance suite fails, and so does loading the package |
| The IDL loses an instruction, account, event or enum the adapter uses, changes a seed's shape, or gives an argument type the encoder cannot write | `src/bridge/idl.ts` throws at load |
| Golden bytes for the three instructions, account order and flags, PDA addresses | `test/bridge-program.test.ts` |
| Decoders against hand-encoded accounts, and against accounts encoded from the IDL layout (the two encodings are compared byte for byte) | `test/bridge-program.test.ts`, `test/bridge-probe.test.ts` |

## Confirmed by the IDL

| Item | Value | Where in the IDL |
| --- | --- | --- |
| Program id | `EzBkC8P5wxab9kwrtV5hRdynHAfB5w3UPcPXNgMseVA8` | `address` |
| `request_withdrawal` discriminator | `fb5579cd38c90cb1` | `instructions[].discriminator` (equals `sha256("global:request_withdrawal")[..8]`) |
| `cancel_withdrawal` discriminator | `b768b5fa1c80d246` | same |
| `create_deposit_account` discriminator | `19d952cf16967ab5` | same |
| `request_withdrawal` arguments | `nonce: u64`, `amount: u64`, `xmr_address: string`, `exact_out: bool` | `instructions[].args` |
| `cancel_withdrawal`, `create_deposit_account` arguments | none | same |
| Account order and flags of all three instructions | table below | `instructions[].accounts` |
| Token, associated-token and system program addresses | the standard ones | `accounts[].address` |
| `cancel_withdrawal.user_token_account` is the owner's associated token account | seeds `user`, token program, `wxmr_mint` under the ATA program | `accounts[].pda` |
| Account discriminators and layouts: `BridgeConfig`, `FeeOverride`, `DepositRecord`, `WithdrawalRecord`, `UserWithdrawalState`, `Heartbeat`, `HeartbeatPage`, `AuditRecord` | table below | `accounts`, `types` |
| Event discriminators and layouts: `WithdrawCompletedEvent`, `WithdrawRevertedEvent` | table below | `events`, `types` |
| Enum order: `DepositStatus` = Pending, Active, Closed; `WithdrawalStatus` = Pending, Sending, Completed | | `types` |
| PDA seeds: config `"config"`; fee treasury `"fee_treasury"`; fee override `"fee_override"`, user; deposit `"deposit"`, user; withdrawal `"withdrawal"`, user, `nonce`; watermark `"withdrawal_state"`, user; heartbeat `"heartbeat"`; audit `"audit"`, `epoch` | | `accounts[].pda.seeds` |
| The `nonce` and `epoch` seeds are u64 arguments (Anchor serialises them little-endian) | | `args[].type` |
| `exact_out = false`: `amount` is the total debit, the fee comes out of it, net = `amount - fee` | | doc text of `request_withdrawal` and of `WithdrawalRecord.amount` |
| `BridgeConfig.fee_bps` is last, so an older, shorter config reads as no fee | | doc text of the field |
| The nonce must exceed the stored `last_nonce`; the watermark account is created on first use | | doc text of `withdrawal_state`; error `NonceNotIncreasing` (6017) |
| Minimum 0.1 XMR for deposits and withdrawals | | error text of `DepositTooSmall` (6009), `WithdrawalTooSmall` (6013) |
| A `Pending` redemption can be cancelled by its owner after five minutes, without the authority; a `Sending` one never; the fee is kept | | doc text of `cancel_withdrawal`; error `WithdrawalCancellationTooEarly` (6018) |
| The fee cannot exceed 10,000 bps | | error `InvalidFeeBps` (6015) |

Doc and error text are the program author's own words carried in the IDL. They confirm intent;
they are weaker evidence than a layout, and the constants behind them are not machine-readable.

### Instruction accounts (confirmed)

`w` = writable, `s` = signer.

| # | `request_withdrawal` | `cancel_withdrawal` | `create_deposit_account` |
| --- | --- | --- | --- |
| 1 | `config` | `config` | `config` |
| 2 | `withdrawal` w | `withdrawal` w | `deposit` w |
| 3 | `wxmr_mint` w | `wxmr_mint` w | `user` w s |
| 4 | `user_token_account` w | `user_token_account` w | `system_program` |
| 5 | `fee_treasury` w | `user` w s | |
| 6 | `fee_override` | `authority` w | |
| 7 | `user` w s | `withdrawal_state` w | |
| 8 | `token_program` | `token_program` | |
| 9 | `system_program` | `associated_token_program` | |
| 10 | `withdrawal_state` w | `system_program` | |

### Account and event layouts (confirmed; after the 8-byte discriminator)

| Name | Discriminator | Fields, in order |
| --- | --- | --- |
| `BridgeConfig` | `28ce33e9f628b255` | `authority: pubkey`, `wxmr_mint: pubkey`, `total_deposits: u64`, `total_withdrawals: u64`, `bump: u8`, `fee_bps: u16` |
| `FeeOverride` | `2d2129f8fdecef55` | `user: pubkey`, `fee_bps: u16`, `bump: u8` |
| `DepositRecord` | `53e80a1ffb31bda7` | `owner: pubkey`, `xmr_deposit_address: string`, `total_deposited: u64`, `status: DepositStatus`, `bump: u8`, `created_at: i64` |
| `WithdrawalRecord` | `583b9acad8d2d3ed` | `user: pubkey`, `nonce: u64`, `amount: u64`, `xmr_address: string`, `exact_out: bool`, `status: WithdrawalStatus`, `bump: u8`, `created_at: i64`, `fee: u64` |
| `UserWithdrawalState` | `ce5d3f6a2292e7e6` | `user: pubkey`, `last_nonce: u64`, `bump: u8` |
| `Heartbeat` | `6ab4d833b0744331` | `generation: u64`, `updated_at: i64`, `page_count: u16`, `digest: [u8; 32]` |
| `HeartbeatPage` | `46c9691be07a33f9` | `generation: u64`, `index: u16`, `data: bytes` |
| `AuditRecord` | `1785fa0c553c408b` | `epoch: u64`, `timestamp: i64`, `circulating_supply: u64`, `spendable_balance: u64`, `unconfirmed_balance: u64`, `data: string`, `bump: u8` |
| `WithdrawCompletedEvent` | `c0a228c5535ec642` | `withdrawal_pda: pubkey`, `user: pubkey`, `amount: u64`, `xmr_address: string`, `xmr_tx_hash: string`, `xmr_tx_key: string` |
| `WithdrawRevertedEvent` | `295eba2138188550` | `withdrawal_pda: pubkey`, `user: pubkey`, `amount: u64`, `fee: u64`, `reason: string` |

## NOT confirmed by the IDL: still resting on the operator's source or docs

Source for each: `docs/research/local-assets.md` section 3 (a read of the operator's program
source and frontend) unless stated.

| Item | What the adapter assumes | Why the IDL cannot confirm it | What would |
| --- | --- | --- | --- |
| **The deployed program matches the IDL's behaviour** | It does | An IDL is published by the program's authority and describes an interface, not the code that runs. `local-assets.md` notes the operator's local build output was older than the source. | `probe()` for the accounts; a small real redemption and a real cancel for the behaviour |
| **Heartbeat page PDA seeds** | `"heartbeat-page"`, one byte `generation % 2`, page index as u16 LE | `write_heartbeat_page` lists the page account with no seed metadata | `probe()`: the pages are found at these addresses and their bytes hash to the root's digest, or the heartbeat check fails |
| **wXMR mint address and decimals** | `WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp`, classic SPL Token, 12 decimals | The mint is an account argument, not a constant in the IDL | `probe()`: compares `config.wxmr_mint`, the mint's owner program, decimals and mint authority |
| **Fee arithmetic** | `fee = amount * bps / 10000`, rounded down | Only described in doc text; rounding is not stated | A real redemption: `WithdrawalRecord.amount` and `.fee` against the request |
| **Expected fee** | 10 bps | A value in an account, not in the IDL | `probe()` reads it; the adapter always uses the value on chain, and the per-user override when one exists |
| **Deposit fee** | 10 bps of the gross XMR credited | A program constant | A real deposit |
| **Cancel delay** | 300 s, by the Solana clock, from `created_at` | Error text says "five minutes"; the constant and which clock are not in the IDL | A real cancel |
| **Minimum amounts as numbers** | 100,000,000,000 piconero each way, checked against `amount` as passed | Error text says "0.1 XMR"; the constant is not in the IDL | A request just below it |
| **Config authority** | `Ds4prSZNwyxTz4PZmHXoHDXFzLZ1c8MkfhUwGtqvAvpK`; it can change the fee and reverse `Pending` redemptions | A value in an account | `probe()` compares it and warns on a difference; the adapter reads it from chain for the cancel instruction either way |
| **Upgrade authority** | Unknown | Not part of an IDL | `probe()` and `authorities()` read it from the loader's ProgramData account |
| **Heartbeat payload** | gzip of JSON `wxmr-heartbeat-v1` with `observedAt`, `moneroHeight`, `balanceAtomic`, `unlockedAtomic`, `latestReserve { account, id }`; root digest = SHA-256 of the concatenated compressed pages; pages of at most 700 bytes | The IDL gives the accounts, not what the bytes inside mean | `probe()` decodes and verifies the digest |
| **Heartbeat staleness rule** | Offline when `updated_at` or `observedAt` is more than 360 s old (published every 5 minutes) | The rule lives in the operator's frontend | Nothing on chain; it is the bridge's own convention |
| **`unlockedAtomic` is what the bridge can pay now** | Used as a capacity check before a refill | Semantics of a JSON field | A redemption of that size |
| **Reserve record** | JSON `wxmr-reserve-v1` in `AuditRecord.data`; `message` is exactly `JSON.stringify({format, id, address, monero, solana, scope})`; `proof` starts `ReserveProofV2`; the audit id is in milliseconds | The IDL only says `data: string` | `probe()` checks the structure; the proof itself is verified only by the maker's own Monero node (`check_reserve_proof`) |
| **Reserve-proof verification** | A good proof with unspent >= the bound supply and >= the refill | It is Monero cryptography, outside Solana | The maker's node, through the injected `ReserveProofVerifier` |
| **A closed withdrawal's outcome is in an event in its PDA's signature history** | The newest 20 signatures are scanned for `WithdrawCompletedEvent` or `WithdrawRevertedEvent` | Event layouts are confirmed; where and when they are emitted is behaviour | A real completed redemption |
| **A closed record with the watermark at or past its nonce means the request landed** | Used to decide not to re-send | Behaviour | Follows from the nonce rule, which the doc text states |
| **`cancel_withdrawal` re-mints the net amount to the owner's token account** | What `status` reports after a cancel | Doc text says "refunds the burned net amount" | A real cancel |
| **`total_deposited` grows by the gross XMR when a deposit is minted** | Detecting the mint on the reverse path | Behaviour | A real deposit |
| **10 Monero confirmations before a mint** | Only used in status text | Backend constant | A real deposit |
| **`request_withdrawal.user_token_account`** | The wallet's associated token account | The IDL puts no constraint on it (any account of the right mint and owner is accepted, per the source) | Nothing needed: the ATA satisfies the constraint |

## Read at run time, never assumed

The withdrawal fee, the per-user fee override, the config authority and the program's upgrade
authority.
