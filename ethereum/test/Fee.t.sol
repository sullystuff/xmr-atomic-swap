// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IXmrSwap} from "xmrswap-interfaces/ethereum/IXmrSwap.sol";
import {XmrSwap} from "../src/XmrSwap.sol";
import {SwapMath} from "../src/lib/SwapMath.sol";
import {Base} from "./utils/Base.sol";
import {Receiver} from "./utils/Mocks.sol";

/// Amendment 2: the protocol fee is the owner's setting, at most 5 bps and zero on a fresh
/// deployment. `lock` and `take` copy the fee in force into the swap; the party that will pay it
/// (the claimer: the maker in A, the taker in B) states the highest fee it accepts. A fee of
/// zero is exact: nothing is accrued, written or sent for the treasury.
contract FeeTest is Base {
    // keccak256(abi.encode(uint256(keccak256("xmrswap.storage.v1")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant NAMESPACE = 0x72d7395cd54647fc1d07503abee35a2743d3fbf166f40f42b88abee6111c6600;
    string internal constant VECTORS = "../interfaces/vectors/fee.json";

    function _token(bool usdc_) internal view returns (address) {
        return usdc_ ? address(usdc) : ETH;
    }

    function _setFee(uint16 fee) internal {
        vm.prank(swap.owner());
        swap.setFeeBps(fee);
    }

    function sendOpen(Open memory o) external returns (bytes32) {
        return _send(o);
    }

    function _expectOpen(Open memory o, bytes4 err) internal {
        vm.expectRevert(err);
        this.sendOpen(o);
    }

    /// A default opening of 2 XMR with the payer's limit `maxFee` (A: in the quote; B: the taker's).
    function _std(uint8 direction, address token, uint16 maxFee) internal returns (Open memory o) {
        o = _open(direction, token, uint64(2 * ONE_XMR), _defaultPrice(token));
        if (direction == 0) {
            o.leafIndex = nextLeaf++ % uint32(POOL);
            o.q.maxFeeBps = maxFee;
            o.sig = _signQuote(o.q);
        } else {
            o.maxFee = maxFee;
        }
    }

    /// From PENDING to a claim through READY.
    function _complete(bytes32 id) internal {
        skip(12);
        _activate(id);
        skip(90);
        _notice(id);
        skip(600);
        _ready(id);
        _claim(id);
    }

    function _eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    // ------------------------------------------------------------------ the setting

    function test_freshDeployment_hasNoFee() public {
        XmrSwap fresh = XmrSwap(
            address(
                new ERC1967Proxy(address(impl), abi.encodeCall(XmrSwap.initialize, (owner, treasury, address(usdc))))
            )
        );
        assertEq(fresh.feeBps(), 0);
        assertEq(fresh.MAX_FEE_BPS(), 5);
        assertEq(SwapMath.MAX_FEE_BPS, 5);
    }

    function test_setFeeBps_ceiling_and_event() public {
        vm.startPrank(owner);
        for (uint16 fee; fee <= 5; ++fee) {
            uint16 old = swap.feeBps();
            vm.expectEmit(address(swap));
            emit IXmrSwap.FeeChanged(old, fee);
            swap.setFeeBps(fee);
            assertEq(swap.feeBps(), fee);
        }
        // Setting the current value again is accepted and emits.
        vm.expectEmit(address(swap));
        emit IXmrSwap.FeeChanged(5, 5);
        swap.setFeeBps(5);
        vm.expectRevert(IXmrSwap.FeeTooHigh.selector);
        swap.setFeeBps(6);
        vm.expectRevert(IXmrSwap.FeeTooHigh.selector);
        swap.setFeeBps(type(uint16).max);
        assertEq(swap.feeBps(), 5, "a refused call changes nothing");
        swap.setFeeBps(0);
        vm.stopPrank();
        assertEq(swap.feeBps(), 0);
    }

    function testFuzz_setFeeBps_neverAboveTheCeiling(uint16 fee, address caller) public {
        uint16 before = swap.feeBps();
        vm.prank(caller);
        try swap.setFeeBps(fee) {
            assertEq(caller, owner, "only the owner");
            assertLe(fee, 5);
            assertEq(swap.feeBps(), fee);
        } catch {
            assertEq(swap.feeBps(), before);
        }
        assertLe(swap.feeBps(), swap.MAX_FEE_BPS());
    }

    /// Only the owner; the caller is checked before the ceiling.
    function test_setFeeBps_onlyTheOwner() public {
        address[6] memory others = [anyone, treasury, makerOwner, operator, taker, payout];
        for (uint256 i; i < 6; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(IXmrSwap.Unauthorized.selector);
            swap.setFeeBps(0);
            vm.expectRevert(IXmrSwap.Unauthorized.selector);
            swap.setFeeBps(6);
            vm.stopPrank();
        }
        assertEq(swap.feeBps(), 5);
    }

    /// During an ownership transfer the fee is the current owner's until the new one accepts.
    function test_setFeeBps_duringAnOwnershipTransfer() public {
        address next = makeAddr("next owner");
        vm.prank(owner);
        swap.transferOwnership(next);
        vm.prank(next);
        vm.expectRevert(IXmrSwap.Unauthorized.selector);
        swap.setFeeBps(1);
        _setFee(2);
        vm.prank(next);
        swap.acceptOwnership();
        vm.prank(owner);
        vm.expectRevert(IXmrSwap.Unauthorized.selector);
        swap.setFeeBps(3);
        vm.prank(next);
        swap.setFeeBps(4);
        assertEq(swap.feeBps(), 4);
    }

    /// After `renounceOwnership` nobody can set the fee: it stays what it was, for good, and new
    /// swaps keep opening at it. The owner must set the intended long-term fee before freezing.
    function test_renounceOwnership_fixesTheFeeForGood(uint16 fee, bool usdc_, bool directionB) public {
        fee = uint16(bound(fee, 0, 5));
        _setFee(fee);
        vm.prank(owner);
        swap.renounceOwnership();
        assertEq(swap.owner(), address(0));
        address[4] memory callers = [owner, anyone, treasury, makeAddr("next owner")];
        for (uint256 i; i < 4; ++i) {
            for (uint16 f; f <= 6; ++f) {
                vm.prank(callers[i]);
                vm.expectRevert(IXmrSwap.Unauthorized.selector);
                swap.setFeeBps(f);
            }
        }
        assertEq(swap.feeBps(), fee);
        address token = _token(usdc_);
        bytes32 id = _send(_std(directionB ? 1 : 0, token, fee));
        assertEq(_get(id).feeBps, fee);
        _complete(id);
        assertEq(swap.treasuryAccrued(token), _get(id).amount * fee / 10_000);
    }

    // ------------------------------------------------------------------ fee.json

    function test_feeVectors() public {
        string memory json = vm.readFile(VECTORS);
        assertEq(vm.parseJsonUint(json, ".max_fee_bps"), swap.MAX_FEE_BPS());
        uint256[3] memory seen;
        for (uint256 i;; ++i) {
            string memory c = string.concat(".cases[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, c)) break;
            string memory op = vm.parseJsonString(json, string.concat(c, ".input.op"));
            uint256 snap = vm.snapshotState();
            if (_eq(op, "set_fee")) {
                _vectorSetFee(json, c);
                seen[0]++;
            } else if (_eq(op, "fee")) {
                _vectorFee(json, c);
                seen[1]++;
            } else {
                assertEq(op, "accept");
                _vectorAccept(json, c);
                seen[2]++;
            }
            vm.revertToState(snap);
        }
        assertEq(seen[0], 11, "set_fee");
        assertEq(seen[1], 11, "fee of a claim");
        assertEq(seen[2], 7, "the binding");
    }

    function _vectorSetFee(string memory json, string memory c) internal {
        string memory name = vm.parseJsonString(json, string.concat(c, ".name"));
        string memory who = vm.parseJsonString(json, string.concat(c, ".input.caller"));
        uint16 before = uint16(vm.parseJsonUint(json, string.concat(c, ".input.fee_bps")));
        uint16 next = uint16(vm.parseJsonUint(json, string.concat(c, ".input.new_fee_bps")));
        _setFee(before);
        // "Ethereum: the owner." The treasury address has no say over the fee.
        address caller = _eq(who, "admin")
            ? owner
            : (_eq(who, "treasury_authority") ? treasury : (_eq(who, "operator") ? operator : anyone));
        vm.prank(caller);
        if (vm.parseJsonBool(json, string.concat(c, ".valid"))) {
            vm.expectEmit(address(swap));
            emit IXmrSwap.FeeChanged(
                uint16(vm.parseJsonUint(json, string.concat(c, ".output.event.old"))),
                uint16(vm.parseJsonUint(json, string.concat(c, ".output.event.new")))
            );
            swap.setFeeBps(next);
            assertEq(swap.feeBps(), vm.parseJsonUint(json, string.concat(c, ".output.fee_bps")), name);
        } else {
            vm.expectRevert(_selector(vm.parseJsonString(json, string.concat(c, ".error"))));
            swap.setFeeBps(next);
            assertEq(swap.feeBps(), before, name);
        }
    }

    /// The fee of a claim, by the library and through a real direction-A claim of that amount.
    function _vectorFee(string memory json, string memory c) internal {
        string memory name = vm.parseJsonString(json, string.concat(c, ".name"));
        uint256 amount = vm.parseJsonUint(json, string.concat(c, ".input.amount"));
        uint16 fee = uint16(vm.parseJsonUint(json, string.concat(c, ".input.fee_bps")));
        uint256 wantFee = vm.parseJsonUint(json, string.concat(c, ".output.fee"));
        uint256 toClaimer = vm.parseJsonUint(json, string.concat(c, ".output.to_claimer"));
        assertEq(SwapMath.bpsOf(amount, fee), wantFee, name);
        assertEq(vm.parseJsonBool(json, string.concat(c, ".output.treasury_payout")), wantFee != 0, name);

        _setFee(fee);
        vm.deal(taker, amount);
        Open memory o = _open(0, ETH, uint64(ONE_XMR), amount);
        o.q.depositBps = 0;
        o.sig = _signQuote(o.q);
        bytes32 id = _send(o);
        assertEq(_get(id).amount, amount, name);
        // The fee in force moves on; the swap does not.
        _setFee(fee == 0 ? 5 : 0);
        uint256 before = payout.balance;
        _complete(id);
        assertEq(payout.balance - before, toClaimer, name);
        assertEq(swap.treasuryAccrued(ETH), wantFee, name);
        assertEq(address(swap).balance, wantFee, name);
    }

    /// The binding rule, at `lock` (the quote's limit) and at `take` (the taker's).
    function _vectorAccept(string memory json, string memory c) internal {
        string memory name = vm.parseJsonString(json, string.concat(c, ".name"));
        uint16 fee = uint16(vm.parseJsonUint(json, string.concat(c, ".input.fee_bps")));
        uint16 maxFee = uint16(vm.parseJsonUint(json, string.concat(c, ".input.max_fee_bps")));
        bool valid = vm.parseJsonBool(json, string.concat(c, ".valid"));
        _setFee(fee);
        for (uint8 direction; direction < 2; ++direction) {
            Open memory o = _std(direction, ETH, maxFee);
            if (valid) {
                bytes32 id = _send(o);
                assertEq(_get(id).feeBps, vm.parseJsonUint(json, string.concat(c, ".output.swap_fee_bps")), name);
            } else {
                _expectOpen(o, _selector(vm.parseJsonString(json, string.concat(c, ".error"))));
            }
        }
    }

    // ------------------------------------------------------------------ the binding rule

    /// The fee is raised between the maker signing its quote and the taker's lock: the quote's
    /// limit refuses the lock; lowered again, the same quote opens.
    function test_feeAboveMax_raisedBetweenSigningAndLock(bool usdc_) public {
        address token = _token(usdc_);
        _setFee(2);
        Open memory o = _std(0, token, 2); // the maker accepts what it saw
        _setFee(3);
        _expectOpen(o, IXmrSwap.FeeAboveMax.selector);
        assertEq(_bal(token, address(swap)), 0);
        _setFee(1);
        bytes32 id = _send(o);
        assertEq(_get(id).feeBps, 1, "a lowered fee is accepted and pinned");
    }

    /// Direction B: the taker's own limit decides; the quote's limit is not read.
    function test_feeAboveMax_directionB_theTakersLimit(bool usdc_) public {
        address token = _token(usdc_);
        _setFee(4);
        Open memory o = _std(1, token, 3);
        _expectOpen(o, IXmrSwap.FeeAboveMax.selector);
        o.maxFee = 4;
        // The maker's quote accepting no fee at all changes nothing: the maker does not pay here.
        o.q.maxFeeBps = 0;
        o.sig = _signQuote(o.q);
        bytes32 id = _send(o);
        assertEq(_get(id).feeBps, 4);
    }

    /// Direction A: the quote's limit decides. The limit is signed: a taker cannot raise it.
    function test_feeAboveMax_directionA_theQuotesLimit(bool usdc_) public {
        address token = _token(usdc_);
        Open memory o = _std(0, token, 0); // this maker accepts no protocol fee
        _expectOpen(o, IXmrSwap.FeeAboveMax.selector);
        o.q.maxFeeBps = 5;
        _expectOpen(o, IXmrSwap.BadSigner.selector);
        _setFee(0);
        o.q.maxFeeBps = 0;
        bytes32 id = _send(o);
        assertEq(_get(id).feeBps, 0);
    }

    function testFuzz_open_pinsTheFeeInForce_orIsRefused(bool usdc_, bool directionB, uint16 fee, uint16 maxFee)
        public
    {
        fee = uint16(bound(fee, 0, 5));
        _setFee(fee);
        Open memory o = _std(directionB ? 1 : 0, _token(usdc_), maxFee);
        if (fee > maxFee) {
            _expectOpen(o, IXmrSwap.FeeAboveMax.selector);
        } else {
            // A limit above the ceiling means "any fee"; the ceiling still holds.
            bytes32 id = _send(o);
            assertEq(_get(id).feeBps, fee);
            assertLe(_get(id).feeBps, 5);
        }
    }

    /// An advance approval does not bind the fee: it admits the taker, nothing more.
    function test_approvals_doNotBindTheFee() public {
        Open memory o = _std(0, ETH, 2);
        o.q.approvalMode = 2;
        o.sig = _signQuote(o.q);
        o.a = _approval(taker);
        o.approvalSig = _signApproval(o.a);
        _expectOpen(o, IXmrSwap.FeeAboveMax.selector); // the fee in force is 5
        _setFee(2);
        assertEq(_get(_send(o)).feeBps, 2);
    }

    // ------------------------------------------------------------------ pinned per swap

    /// Opened at 0, at 5 and at anything between, in both directions; the fee is then raised or
    /// lowered while the swap is open. The claim takes the fee the swap opened with, and the
    /// treasury accrues exactly that.
    function test_pinnedFee_honouredAcrossAChange(bool usdc_, bool directionB, uint16 atOpen, uint16 later) public {
        atOpen = uint16(bound(atOpen, 0, 5));
        later = uint16(bound(later, 0, 5));
        address token = _token(usdc_);
        _setFee(atOpen);
        bytes32 id = _send(_std(directionB ? 1 : 0, token, atOpen));
        IXmrSwap.Swap memory s = _get(id);
        assertEq(s.feeBps, atOpen);
        skip(12);
        _activate(id);
        _setFee(later);
        skip(90);
        _notice(id);
        skip(600);
        _ready(id);
        _setFee(uint16((later + 3) % 6));
        assertEq(_get(id).feeBps, atOpen, "no call changes the fee a swap opened with");

        address to = directionB ? taker : payout;
        uint256 before = _bal(token, to);
        uint256 fee = s.amount * atOpen / 10_000;
        vm.expectEmit(address(swap));
        emit IXmrSwap.Claimed(id, makerOwner, 8, _claimerSecret(id), s.amount - fee + (directionB ? s.deposit : 0), fee);
        _claim(id);
        assertEq(_bal(token, to) - before, s.amount - fee + (directionB ? s.deposit : 0));
        assertEq(swap.treasuryAccrued(token), fee, "exactly the pinned fee");
        assertEq(_bal(token, address(swap)), fee);
        assertEq(_get(id).feeBps, atOpen);
    }

    function test_pinnedFee_zeroThenFive_andFiveThenZero(bool usdc_, bool directionB) public {
        address token = _token(usdc_);
        uint8 direction = directionB ? 1 : 0;
        _setFee(0);
        bytes32 free = _send(_std(direction, token, 0));
        _setFee(5);
        bytes32 paying = _send(_std(direction, token, 5));
        _setFee(0);
        uint256 amount = _get(paying).amount;
        assertEq(_get(free).feeBps, 0);
        assertEq(_get(paying).feeBps, 5);
        skip(12);
        _activate(free);
        _activate(paying);
        skip(90);
        _notice(free);
        _notice(paying);
        skip(600);
        _ready(free);
        _ready(paying);
        _claim(free);
        assertEq(swap.treasuryAccrued(token), 0, "opened at zero: nothing, although the fee was 5 for a while");
        _claim(paying);
        assertEq(swap.treasuryAccrued(token), amount * 5 / 10_000, "opened at 5: 5 bps, although the fee is 0 now");
    }

    /// The treasury accrues exactly the pinned fee of every claim, whatever the fee does meanwhile.
    function testFuzz_treasuryAccruesExactlyThePinnedFees(bool usdc_, uint256 seed) public {
        address token = _token(usdc_);
        bytes32[4] memory ids;
        uint256 want;
        for (uint256 i; i < 4; ++i) {
            uint16 fee = uint16((seed >> (i * 8)) % 6);
            _setFee(fee);
            uint8 direction = uint8((seed >> (40 + i)) & 1);
            takerSecret = _share(string.concat("taker ", vm.toString(i)));
            Open memory o =
                _open(direction, token, uint64(bound(seed >> (60 + 20 * i), 1e9, 1e14)), _defaultPrice(token));
            o.leafIndex = uint32(i);
            ids[i] = _send(o);
            want += _get(ids[i]).amount * fee / 10_000;
            skip(1);
        }
        for (uint256 i; i < 4; ++i) {
            _setFee(uint16((seed >> (100 + i * 8)) % 6));
            takerSecret = _share(string.concat("taker ", vm.toString(i)));
            _activate(ids[i]);
            _notice(ids[i]);
        }
        skip(600);
        uint256 paidOut;
        for (uint256 i; i < 4; ++i) {
            _setFee(uint16((seed >> (140 + i * 8)) % 6));
            takerSecret = _share(string.concat("taker ", vm.toString(i)));
            _ready(ids[i]);
            uint256 escrowBefore = _bal(token, address(swap));
            _claim(ids[i]);
            paidOut += escrowBefore - _bal(token, address(swap));
        }
        assertEq(swap.treasuryAccrued(token), want);
        assertEq(_bal(token, address(swap)), want, "everything but the fees left the escrow");
        vm.prank(treasury);
        if (want == 0) vm.expectRevert(IXmrSwap.NothingOwed.selector);
        swap.withdrawTreasury(token, treasury);
        assertEq(_bal(token, treasury), want);
    }

    // ------------------------------------------------------------------ zero is exact

    function _breakTreasury(address token, uint8 how) internal {
        if (token != ETH) {
            usdc.setBlacklisted(treasury, true);
        } else {
            vm.etch(treasury, address(new Receiver()).code);
            Receiver(payable(treasury)).set(how == 0 ? Receiver.Mode.Reject : Receiver.Mode.BurnGas, address(0), "");
        }
    }

    /// A claim at a fee of zero with a treasury that reverts on receive (ETH), burns all gas (ETH)
    /// or is blacklisted (USDC): the claim succeeds, pays the claimer's side everything, writes
    /// nothing to `treasuryAccrued`, parks nothing, defers nothing and emits `Claimed` with a
    /// fee of zero and nothing else. No code path touches the treasury.
    function test_zeroFee_claim_neverTouchesTheTreasury(bool usdc_, bool directionB, uint8 how, uint8 row) public {
        address token = _token(usdc_);
        how = uint8(bound(how, 0, 1));
        row = uint8(bound(row, 0, 2));
        _setFee(0);
        bytes32 id = _send(_std(directionB ? 1 : 0, token, 0));
        // The fee in force is the ceiling again while the swap runs; it opened at zero.
        _setFee(5);
        skip(12);
        _activate(id);
        skip(90);
        _notice(id);
        if (row == 0) {
            skip(600);
            _ready(id);
        } else if (row == 1) {
            vm.warp(_get(id).tClaimOpen);
        } else {
            vm.warp(_get(id).tFinal);
        }
        _breakTreasury(token, how);
        IXmrSwap.Swap memory s = _get(id);
        address to = directionB ? taker : payout;
        uint256 before = _bal(token, to);
        uint256 secret = _claimerSecret(id);
        bytes32 accruedSlot = keccak256(abi.encode(token, uint256(NAMESPACE) + 7));

        vm.record();
        vm.recordLogs();
        vm.prank(anyone);
        uint256 gasBefore = gasleft();
        swap.claim(id, secret);
        assertLt(gasBefore - gasleft(), 300_000);

        // No write, and not even a read, of the treasury's accrual; no call to the treasury.
        (bytes32[] memory reads, bytes32[] memory writes) = vm.accesses(address(swap));
        for (uint256 i; i < reads.length; ++i) {
            assertTrue(reads[i] != accruedSlot, "treasuryAccrued was touched at a fee of zero");
        }
        for (uint256 i; i < writes.length; ++i) {
            assertTrue(writes[i] != accruedSlot);
        }
        (bytes32[] memory treasuryReads,) = vm.accesses(treasury);
        assertEq(treasuryReads.length, 0, "the treasury account was not entered");
        // One event of the contract: Claimed, with a fee of zero. No PayoutDeferred.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 fromSwap;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(swap)) continue;
            fromSwap++;
            assertEq(logs[i].topics[0], IXmrSwap.Claimed.selector);
            (, uint256 revealed, uint256 paid, uint256 fee) =
                abi.decode(logs[i].data, (uint8, uint256, uint256, uint256));
            assertEq(revealed, secret);
            assertEq(paid, s.amount + (directionB ? s.deposit : 0));
            assertEq(fee, 0);
        }
        assertEq(fromSwap, 1);

        assertEq(_get(id).state, DONE);
        assertEq(_bal(token, to) - before, s.amount + (directionB ? s.deposit : 0), "the claimer's side gets it all");
        assertEq(swap.treasuryAccrued(token), 0);
        assertEq(swap.owedOf(token, treasury), 0);
        assertEq(_bal(token, address(swap)), 0, "nothing stays behind for a fee");
        assertEq(_bal(token, treasury), 0);
        vm.prank(treasury);
        vm.expectRevert(IXmrSwap.NothingOwed.selector);
        swap.withdrawTreasury(token, makeAddr("vault"));
    }

    /// The same treasury with a fee: the fee only accrues (it is never pushed), so the claim still
    /// cannot be blocked, and the treasury pulls to an address that can receive.
    function test_nonZeroFee_brokenTreasury_stillCannotBlockAClaim(bool usdc_, bool directionB) public {
        address token = _token(usdc_);
        bytes32 id = _swapIn(directionB ? 1 : 0, token, READY);
        _breakTreasury(token, 0);
        _claim(id);
        uint256 fee = _get(id).amount * 5 / 10_000;
        assertEq(swap.treasuryAccrued(token), fee);
        address vault = makeAddr("vault");
        vm.prank(treasury);
        swap.withdrawTreasury(token, vault);
        assertEq(_bal(token, vault), fee);
    }

    /// The 60-day split is not the protocol fee: at a fee of zero the treasury still gets
    /// floor(D/2) of a withheld deposit.
    function test_zeroFee_theSplitIsUnchanged(bool usdc_, bool directionB) public {
        address token = _token(usdc_);
        _setFee(0);
        bytes32 id = _send(_std(directionB ? 1 : 0, token, 0));
        skip(12);
        _activate(id);
        skip(90);
        _notice(id);
        if (directionB) vm.warp(_get(id).tCut);
        _refund(id);
        IXmrSwap.Swap memory s = _get(id);
        assertEq(s.state, HOLD);
        vm.prank(operator);
        swap.withhold(id, directionB ? bytes32(0) : TXID, directionB ? bytes32(0) : _claimerView());
        skip(5_184_000);
        swap.splitDeposit(id);
        assertEq(swap.treasuryAccrued(token), s.deposit / 2);
        assertGt(s.deposit / 2, 0);
    }

    /// One swap, any path to its end, the fee changing at random before every call: nothing is
    /// created or lost, and the fee taken is the pinned one or none.
    function testFuzz_conservation_acrossRandomFeeChanges(bool usdc_, bool directionB, uint256 seed) public {
        address token = _token(usdc_);
        address[4] memory who = [taker, payout, operator, makerOwner];
        uint256 total;
        for (uint256 i; i < 4; ++i) {
            total += _bal(token, who[i]);
        }
        uint16 atOpen = uint16(seed % 6);
        _setFee(atOpen);
        bytes32 id = _send(_std(directionB ? 1 : 0, token, 5));
        _setFee(uint16((seed >> 8) % 6));
        skip(12);
        _activate(id);
        _setFee(uint16((seed >> 16) % 6));
        skip(90);
        _notice(id);
        _setFee(uint16((seed >> 24) % 6));
        bool claimed = (seed >> 32) & 1 == 0;
        if (claimed) {
            vm.warp(_get(id).tClaimOpen);
            _claim(id);
        } else {
            _refund(id);
            _setFee(uint16((seed >> 40) % 6));
            if (_get(id).state == HOLD) {
                skip(1800);
                swap.releaseDeposit(id);
            }
        }
        IXmrSwap.Swap memory s = _get(id);
        assertEq(s.state, DONE);
        assertEq(s.feeBps, atOpen);
        uint256 fee = claimed ? s.amount * atOpen / 10_000 : 0;
        assertEq(swap.treasuryAccrued(token), fee, "the pinned fee on a claim, nothing on a refund");
        uint256 nowTotal = fee;
        for (uint256 i; i < 4; ++i) {
            nowTotal += _bal(token, who[i]);
        }
        assertEq(nowTotal, total);
        assertEq(_bal(token, address(swap)), fee);
    }
}
