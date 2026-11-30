//! Group `fee` (Amendment 2): the fee never exceeds the ceiling; a swap's fee is the fee in
//! force when it opened; conservation holds at fee 0 and at the ceiling; no fee change disables
//! or alters an exit.

use crate::{
  bounds::MAX_FEE_BPS,
  fee::{set_fee, FeeError, INITIAL_FEE_BPS},
  machine::*,
};

use super::*;

/// `set_fee`: only the admin, never above the ceiling. Over any eight calls by any callers with
/// any values, starting from a fresh deployment, the fee in force stays within the ceiling, and
/// it changes only when the admin says so.
#[kani::proof]
#[kani::unwind(9)]
fn the_fee_in_force_never_exceeds_the_ceiling() {
  assert!(INITIAL_FEE_BPS == 0 && MAX_FEE_BPS == 5);
  assert!(crate::bounds::SOLANA.max_fee_bps == MAX_FEE_BPS && crate::bounds::ETHEREUM.max_fee_bps == MAX_FEE_BPS);
  let mut fee = INITIAL_FEE_BPS;
  let mut i = 0;
  while i < 8 {
    i += 1;
    let is_admin: bool = kani::any();
    let new: u16 = kani::any();
    match set_fee(is_admin, new) {
      Ok(v) => {
        assert!(is_admin && v == new && v <= MAX_FEE_BPS);
        fee = v;
      }
      Err(FeeError::Unauthorized) => assert!(!is_admin),
      Err(FeeError::FeeTooHigh) => assert!(is_admin && new > MAX_FEE_BPS),
    }
    assert!(fee <= MAX_FEE_BPS);
  }
}

/// `lock` and `take` copy the fee in force into the swap, and only when the party that pays it
/// accepts it: an accepted open has `fee_bps == fee in force <= max_fee_bps` and within the
/// ceiling; a fee in force above the stated maximum is always refused; `FeeAboveMax` is given
/// for nothing else. For any arguments, caller, time and environment.
#[kani::proof]
#[kani::stub(crate::amounts::deposit_of, super::any_share)]
fn an_open_pins_the_fee_in_force() {
  let c = any_consts();
  let args: OpenArgs = kani::any();
  let env = any_env();
  match open(&Swap::NONE, &args, kani::any(), any_time(), &env, c) {
    Ok(fx) => {
      assert!(fx.state.fee_bps == env.fee_bps);
      assert!(env.fee_bps <= args.max_fee_bps && env.fee_bps <= c.max_fee_bps && env.fee_bps <= MAX_FEE_BPS);
    }
    Err(e) => {
      if matches!(e, GateError::FeeAboveMax) {
        assert!(env.fee_bps > args.max_fee_bps);
      }
      if matches!(e, GateError::FeeTooHigh) {
        assert!(env.fee_bps > c.max_fee_bps);
      }
    }
  }
  if env.fee_bps > args.max_fee_bps || env.fee_bps > c.max_fee_bps {
    assert!(open(&Swap::NONE, &args, kani::any(), any_time(), &env, c).is_err());
  }
  // A fee of zero is acceptable to everyone: it never refuses an open.
  if env.fee_bps == 0 {
    assert!(!matches!(open(&Swap::NONE, &args, kani::any(), any_time(), &env, c), Err(GateError::FeeAboveMax) | Err(GateError::FeeTooHigh)));
  }
}

/// A swap's fee never changes after the open, and the fee in force is no input of any later
/// call: for every record, call, caller and time, and any two fees in force (the environment
/// otherwise the same), the decision is the same and the swap keeps the fee it opened with.
/// Together with `an_open_pins_the_fee_in_force`: a swap's fee is the fee in force when it
/// opened, whatever the admin does afterwards.
#[kani::proof]
#[kani::unwind(3)]
#[kani::stub(crate::amounts::fee_of, super::any_share)]
fn no_call_changes_the_fee_a_swap_opened_with() {
  let c = any_consts();
  let s = any_swap(c);
  let call = any_call();
  let caller: Role = kani::any();
  let now = any_time();
  let e1 = any_env();
  let mut e2 = e1;
  e2.fee_bps = kani::any();
  let r1 = apply(&s, &call, caller, now, &e1, c);
  let r2 = apply(&s, &call, caller, now, &e2, c);
  assert!(r1.is_ok() == r2.is_ok() && r1.is_ok() == gate(&s, &call, caller, now, c).is_ok());
  if let (Ok(a), Ok(b)) = (r1, r2) {
    assert!(a.state.fee_bps == s.fee_bps && b.state.fee_bps == s.fee_bps);
    assert!(a.state.state == b.state.state && a.counter == b.counter && a.open_value_after == b.open_value_after);
  }
}

/// No fee change alters how a row is carried out: for every record, row and payout plan, the
/// result under any two fees in force is identical (state, payouts paid and parked, counters,
/// open value). The plan itself reads the swap's own pinned fee and nothing of the environment
/// (`plan(&Swap, Row)` takes none).
#[kani::proof]
#[kani::unwind(3)]
fn a_fee_change_alters_no_exit() {
  let c = any_consts();
  let s = any_swap(c);
  let row = any_row();
  let plan = any_plan();
  let now = any_time();
  let e1 = any_env();
  let mut e2 = e1;
  e2.fee_bps = kani::any();
  assert!(execute_plan(&s, row, &plan, now, &e1, c) == execute_plan(&s, row, &plan, now, &e2, c));
}

fn claim_with_the_real_fee(fee_bps: u16) {
  let c = any_consts();
  let mut s = any_swap(c);
  s.fee_bps = fee_bps;
  let env = any_env();
  let secret_ok: bool = kani::any();
  if let Ok(fx) = apply(&s, &Call::Claim { secret_ok }, kani::any(), any_time(), &env, c) {
    let n = fx.state;
    let out = fx.payouts.total_for(Party::Taker) + fx.payouts.total_for(Party::Maker) + fx.payouts.total_for(Party::Treasury) + fx.payouts.total_for(Party::Payout);
    // Everything the swap held leaves, to the claimer's side and the treasury, and nothing more.
    assert!(stake(&s) == out && stake(&n) == 0 && matches!(n.state, State::Done));
    let treasury = fx.payouts.total_for(Party::Treasury);
    assert!(treasury <= s.amount);
    if fee_bps == 0 {
      // Exactly zero: nothing is paid or parked for the treasury, whether or not it could
      // receive, and no payout names it at all.
      assert!(treasury == 0 && n.owed_treasury == s.owed_treasury);
      let mut i = 0;
      while i < fx.payouts.len() {
        assert!(!matches!(fx.payouts.as_slice()[i].to, Party::Treasury));
        i += 1;
      }
    }
  }
}

/// A claim at a fee of **zero**, with the real fee arithmetic (no stand-in): the claimer's side
/// receives the whole escrow, no payout names the treasury, and nothing is paid or parked for
/// the treasury even when the treasury cannot receive.
#[kani::proof]
#[kani::unwind(3)]
fn a_claim_at_zero_fee_pays_nothing_to_the_treasury() {
  claim_with_the_real_fee(0);
}

/// A claim at the **ceiling** (5 bps), with the real fee arithmetic: what leaves is exactly what
/// the swap held, split between the claimer's side and the treasury.
#[kani::proof]
#[kani::unwind(3)]
fn a_claim_at_the_ceiling_conserves_the_escrow() {
  claim_with_the_real_fee(MAX_FEE_BPS);
}
