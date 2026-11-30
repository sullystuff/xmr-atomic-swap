# Storage layout of XmrSwap

Recorded by work package 3 after the swap record was packed (M1 follow-up 5) and updated for Amendment 1 (record slots 24 and 25, root slots 13 and 14, all appended; nothing existing moved) and for Amendment 2 (the protocol fee: two fields in spare bytes of existing slots, no new slot). **This layout must not change once a proxy is deployed**: an upgrade keeps the proxy's storage, so a new implementation may only append fields at the end of `SwapStore.Layout`, or after the last field of a record that is reached through a mapping, and may never reorder, resize or remove one.

## Where the state lives

All of the contract's own state is one ERC-7201 namespaced struct, `SwapStore.Layout`, namespace `xmrswap.storage.v1`, at

```
S = keccak256(abi.encode(uint256(keccak256("xmrswap.storage.v1")) - 1)) & ~bytes32(uint256(0xff))
  = 0x72d7395cd54647fc1d07503abee35a2743d3fbf166f40f42b88abee6111c6600
```

`XmrSwap` and its two linked libraries reach it through `SwapStore.layout()`. The contract declares no state variables, so `forge inspect XmrSwap storage-layout` prints an empty table; that is expected and is itself part of the record (nothing may be added there). The OpenZeppelin bases keep their state in their own ERC-7201 namespaces (`Initializable`, `OwnableUpgradeable`, `Ownable2StepUpgradeable`, `EIP712Upgradeable`), the implementation address in the ERC-1967 slot, and the reentrancy guard in transient storage.

The tables below are the output of

```sh
forge inspect StorageLayoutProbe storage-layout
```

`StorageLayoutProbe` (`test/utils/Mocks.sol`) declares one state variable of each namespaced type so that the compiler prints their packing. Slots are relative to the start of each struct; offsets are bytes from the low end of the slot.

- A swap's record starts at `keccak256(abi.encode(swapId, uint256(S) + 1))`.
- A maker's record starts at `keccak256(abi.encode(maker, uint256(S)))`.

`test/Packing.t.sol` pins the swap record against raw storage slot by slot (`test_layout_isTheRecordedOne`, `test_layout_amendmentSlots`, `test_layout_capsSlots`, which also pins the fee in slot 14), checks which slots `lock` and `take` write, and round-trips every field at its extremes through `getSwap`.

## The packed swap record

`getSwap` returns the frozen `IXmrSwap.Swap`; in storage the same fields are packed into 26 slots (24 before Amendment 1). `lock` writes slots 0 to 16, 17 fresh slots instead of 22. `take` writes 13 and leaves slots 7, 11, 12 and 15 and the address half of slot 6 for `fund`.

- `amount`, `deposit` and `price` are `uint128`. `lock` and `take` refuse anything above `2^128 − 1` with `AmountOutOfRange` (`SwapStore._u128`); nothing is truncated.
- Slot 2 is the status slot: every transition writes `state` there, and the transition that settles the swap writes `outcome` and `tSettled` in the same slot.
- Slots 24 and 25 (Amendment 1): slot 24 holds the payout address (written by `take` only when it is not the taker's own; `getSwap` returns the taker otherwise), `tFreeze` (written by `freeze`) and `freezeSecs` (written by `lock`/`take` only when the quote's `freezeWindow` is not zero); slot 25 holds the watcher (written by `lock` or `fund` only when one is named). A swap with the default payout, no freeze window and no watcher writes neither.
- `flags` value 32 = counted in the asset's open value; `state` 10 = FROZEN.
- Amendment 2: `feeBps` at slot 6, offset 30 (the two bytes that were spare after `depBps`) is the protocol fee in force when the swap opened. `lock` and `take` write it in the write that stores `depBps`; nothing writes it again (`fund` and `approve` write other fields of slot 6 and keep it), and a claim takes `floor(amount × feeBps / 10^4)` whatever the fee in force is by then.
- Slot 17 is first written by the notice, slot 18 by a keyed refund, slots 19 and 20 (and the four data slots of the 104-byte ciphertext at `keccak256(slot 20)`) by the notice, 21 and 22 by evidence, 23 by the call that reveals a secret.

### Fields

| Slot | Offset | Bytes | Field | Type |
| --- | --- | --- | --- | --- |
| 0 | 0 | 20 | `taker` | `address` |
| 0 | 20 | 8 | `tLock` | `uint64` |
| 0 | 28 | 4 | `noticeWindow` | `uint32` |
| 1 | 0 | 20 | `maker` | `address` |
| 1 | 20 | 8 | `xmr` | `uint64` |
| 1 | 28 | 4 | `claimDelay` | `uint32` |
| 2 | 0 | 20 | `token` | `address` |
| 2 | 20 | 8 | `tSettled` | `uint64` |
| 2 | 28 | 1 | `state` | `uint8` |
| 2 | 29 | 1 | `outcome` | `uint8` |
| 2 | 30 | 1 | `depositState` | `uint8` |
| 2 | 31 | 1 | `flags` | `uint8` |
| 3 | 0 | 20 | `sessionKey` | `address` |
| 3 | 20 | 8 | `tFinal` | `uint64` |
| 3 | 28 | 4 | `claimWindow` | `uint32` |
| 4 | 0 | 20 | `takerKey` | `address` |
| 4 | 20 | 8 | `tPendingDeadline` | `uint64` |
| 4 | 28 | 4 | `makerEncVersion` | `uint32` |
| 5 | 0 | 20 | `takerKey2` | `address` |
| 5 | 20 | 8 | `tActive` | `uint64` |
| 5 | 28 | 1 | `direction` | `uint8` |
| 5 | 29 | 1 | `mode` | `uint8` |
| 5 | 30 | 1 | `depth` | `uint8` |
| 6 | 0 | 20 | `makerKey` | `address` |
| 6 | 20 | 8 | `tNoteDeadline` | `uint64` |
| 6 | 28 | 2 | `depBps` | `uint16` |
| 6 | 30 | 2 | `feeBps` | `uint16` |
| 7 | 0 | 20 | `makerKey2` | `address` |
| 7 | 20 | 8 | `tClaimDeadline` | `uint64` |
| 8 | 0 | 16 | `amount` | `uint128` |
| 8 | 16 | 16 | `deposit` | `uint128` |
| 9 | 0 | 16 | `price` | `uint128` |
| 9 | 16 | 16 | `swapNonce` | `bytes16` |
| 10 | 0 | 32 | `takerSpendPub` | `bytes32` |
| 11 | 0 | 32 | `makerSpendPub` | `bytes32` |
| 12 | 0 | 32 | `lockerView` | `bytes32` |
| 13 | 0 | 32 | `takerEncKey` | `bytes32` |
| 14 | 0 | 32 | `makerEncKey` | `bytes32` |
| 15 | 0 | 32 | `keyLeaf` | `bytes32` |
| 16 | 0 | 32 | `openHash` | `bytes32` |
| 17 | 0 | 8 | `tNotice` | `uint64` |
| 17 | 8 | 8 | `tCut` | `uint64` |
| 17 | 16 | 8 | `tClaimOpen` | `uint64` |
| 17 | 24 | 8 | `tReady` | `uint64` |
| 18 | 0 | 8 | `tRefund` | `uint64` |
| 19 | 0 | 32 | `noticeCommitment` | `bytes32` |
| 20 | 0 | 32 | `noticeCiphertext` | `bytes` |
| 21 | 0 | 32 | `evidenceTxid` | `bytes32` |
| 22 | 0 | 32 | `evidenceView` | `bytes32` |
| 23 | 0 | 32 | `revealed` | `uint256` |
| 24 | 0 | 20 | `payout` | `address` |
| 24 | 20 | 8 | `tFreeze` | `uint64` |
| 24 | 28 | 4 | `freezeSecs` | `uint32` |
| 25 | 0 | 20 | `watcher` | `address` |

26 slots.

## The maker record (`IXmrSwap.Maker`, unchanged)

| Slot | Offset | Bytes | Field | Type |
| --- | --- | --- | --- | --- |
| 0 | 0 | 20 | `operator` | `address` |
| 1 | 0 | 20 | `payout` | `address` |
| 1 | 20 | 4 | `quoteEpoch` | `uint32` |
| 1 | 24 | 4 | `approvalEpoch` | `uint32` |
| 1 | 28 | 1 | `paused` | `bool` |
| 2 | 0 | 8 | `registeredAt` | `uint64` |
| 3 | 0 | 32 | `solanaOwner` | `bytes32` |
| 4 | 0 | 32 | `solanaOwnerNext` | `bytes32` |
| 5 | 0 | 8 | `solanaOwnerNextAt` | `uint64` |
| 5 | 8 | 2 | `openPending` | `uint16` |
| 5 | 10 | 8 | `responseSecsSum` | `uint64` |
| 6 | 0 | 160 | `counters` | `uint32[40]` |

11 slots.

## The namespaced root (`SwapStore.Layout`)

| Slot | Offset | Bytes | Field | Type |
| --- | --- | --- | --- | --- |
| 0 | 0 | 32 | `makers` | `mapping(address => struct IXmrSwap.Maker)` |
| 1 | 0 | 32 | `swaps` | `mapping(bytes32 => struct SwapStore.Record)` |
| 2 | 0 | 32 | `keyUsed` | `mapping(address => mapping(address => bool))` |
| 3 | 0 | 32 | `swapsByTaker` | `mapping(address => bytes32[])` |
| 4 | 0 | 32 | `quoteCancelled` | `mapping(address => mapping(uint64 => bool))` |
| 5 | 0 | 32 | `approvalRevoked` | `mapping(bytes32 => bool)` |
| 6 | 0 | 32 | `owed` | `mapping(address => mapping(address => uint256))` |
| 7 | 0 | 32 | `treasuryAccrued` | `mapping(address => uint256)` |
| 8 | 0 | 32 | `volume` | `mapping(address => mapping(address => uint128))` |
| 9 | 0 | 32 | `withheldVolume` | `mapping(address => mapping(address => uint128))` |
| 10 | 0 | 20 | `treasury` | `address` |
| 11 | 0 | 20 | `usdc` | `address` |
| 12 | 0 | 32 | `makerOfOperator` | `mapping(address => address)` |
| 13 | 0 | 32 | `caps` | `mapping(address => struct SwapStore.Cap)` |
| 14 | 0 | 1 | `capsOn` | `bool` |
| 14 | 1 | 2 | `feeBps` | `uint16` |

15 slots.

Slots 13 and 14 were appended by Amendment 1 (SPEC 11.1, 11.8). A token's caps are at `keccak256(abi.encode(token, uint256(S) + 13))`:

| Slot | Offset | Bytes | Field | Type |
| --- | --- | --- | --- | --- |
| 0 | 0 | 16 | `maxSwap` | `uint128` |
| 0 | 16 | 16 | `maxOpen` | `uint128` |
| 1 | 0 | 16 | `openValue` | `uint128` |

**The protocol fee (Amendment 2)** is `feeBps` at slot 14, offset 1, beside `capsOn`: the fee in force, in basis points, at most `MAX_FEE_BPS` = 5 (a constant of the code, no storage) and **zero after `initialize`**. Only the owner sets it (`setFeeBps`), only `lock` and `take` read it (they already read slot 14 for the cap switch). **After `renounceOwnership` nobody can set it: the fee in force is fixed forever at whatever it was**, as the caps are, so the owner must set the intended long-term fee before renouncing.

`capsOn` is true after `initialize` and every cap is zero: a fresh deployment is fail-closed. `openValue` is the sum of `amount` (direction A) or `amount + deposit` (direction B) over the swaps in an open state; the add at `lock`/`take` is exact and the one subtraction, on entering HOLD or DONE, saturates.

`volume` and `withheldVolume` saturate at `2^128 − 1`. `makerOfOperator` is the operator index (DEVIATIONS.md, row 5).

## Gas

A whole transaction (`forge test --isolate --match-contract GasTest -vv`), ETH / USDC. "Unpacked" is the first version (the interface struct as the storage struct), "packed" the 24-slot record, "Amendment 1" with caps, payout address and freeze, "Amendment 2" the contract as it is now with the fee in force at 5 bps; the last three are measured with another swap of the asset open, as in steady state.

| Call | Unpacked | Packed | Amendment 1 | Amendment 2 (5 bps) |
| --- | --- | --- | --- | --- |
| `lock` (A) | 617,071 / 672,712 | 528,905 / 564,646 | 541,315 / 577,044 | 542,368 / 578,097 |
| `take` (B) | 499,142 / 554,771 | 432,390 / 468,119 | 445,089 / 480,818 | 445,001 / 480,730 |
| `approve` (A) | 93,424 | 98,293 | 98,246 | 98,301 |
| `fund` (B) | 193,832 / 220,511 | 176,819 / 203,498 | 178,083 / 204,774 | 178,160 / 204,851 |
| `claim` (A) | 113,174 / 132,834 | 110,584 / 130,244 | 116,734 / 136,394 | 116,946 / 136,606 |
| `claim` (B) | 115,259 / 134,919 | 110,474 / 130,134 | 118,869 / 138,529 | 121,081 / 140,741 |
| `refund` (A, READY after T_cd) | 109,124 / 128,784 | 126,291 / 145,951 | 132,509 / 152,169 | 132,564 / 152,224 |
| `refund` (B, READY after T_cd) | 125,940 / 145,600 | 143,157 / 162,817 | 149,404 / 169,064 | 149,459 / 169,119 |

Packing: two calls cost more than unpacked. `approve` writes three already-used slots instead of two (about 5,000 gas). A keyed refund writes `tRefund` into a slot of its own (about 17,000 gas): the eight address slots have room for eight of the thirteen 64-bit fields, four more share slot 17, and the one left over is the refund time, which only the uncommon path writes.

Amendment 1: an open reads the cap switch and the asset's caps and adds to the open value (about 12,500 gas with other swaps open; about 17,000 more when the asset's open value was zero, since the slot is then set from zero), and the transition that takes the swap out of the open states subtracts from it (about 6,000 gas). A swap with a freeze window, a watcher or another payout address writes slot 24 or 25 for the first time (about 22,000 gas each). No other call reads or writes anything new.

Amendment 2: the fee costs no storage access at an open (it is read from slot 14 with the cap switch and written into slot 6 with `depBps`); `lock` grows by about 1,000 gas for the one more word of the quote in calldata and in the EIP-712 hash, `take` is unchanged. A claim reads the swap's fee from slot 6: nothing more in direction A (the slot is read for the maker's key anyway), about 2,200 gas in direction B. **At a fee of zero a claim writes nothing for the treasury and costs about 5,200 gas less**: `claim` (A, ETH) 111,778; `claim` (B, USDC) 135,573; `lock` and `take` cost the same at any fee.
