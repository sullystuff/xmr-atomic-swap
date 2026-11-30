//! Amendment 2: the protocol fee is configuration, not a constant.
//!
//! * The fee in force, `fee_bps`, is set by the admin (the authority that sets the caps) with a
//!   dedicated call and can never exceed [`MAX_FEE_BPS`]. A fresh deployment starts at
//!   [`INITIAL_FEE_BPS`] = 0.
//! * `lock` and `take` copy the fee in force into the swap; it never changes for that swap, so
//!   a fee change cannot block, delay or alter any exit (invariant 3).
//! * The party that pays the fee is the claimer: the maker in direction A, the taker in
//!   direction B. An open states the highest fee that party accepts (`max_fee_bps`: in A from
//!   the maker's offer or quote, in B from the taker's `take`) and is refused with `FeeAboveMax`
//!   when the fee in force is higher.
//! * A fee of zero is exact: `fee_of(amount, 0) == 0`, and a payout of zero is not a payout, so
//!   a claim at 0 bps neither pays nor parks anything for the treasury.

pub use crate::bounds::MAX_FEE_BPS;

/// The fee of a fresh deployment.
pub const INITIAL_FEE_BPS: u16 = 0;

/// Why `set_fee` is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeeError {
  /// Not the admin (Solana: `Config.admin`; Ethereum: the owner).
  Unauthorized,
  /// Above [`MAX_FEE_BPS`].
  FeeTooHigh,
}
impl FeeError {
  pub fn name(self) -> &'static str {
    match self {
      FeeError::Unauthorized => "Unauthorized",
      FeeError::FeeTooHigh => "FeeTooHigh",
    }
  }
}

/// `set_fee(fee_bps)`: the new fee in force. Raising and lowering are both allowed, up to the
/// ceiling. Check order: caller, then the ceiling.
pub fn set_fee(is_admin: bool, new_fee_bps: u16) -> Result<u16, FeeError> {
  if !is_admin {
    return Err(FeeError::Unauthorized);
  }
  if new_fee_bps > MAX_FEE_BPS {
    return Err(FeeError::FeeTooHigh);
  }
  Ok(new_fee_bps)
}

/// Whether an open at `fee_in_force` is acceptable to the party that pays the fee.
pub fn fee_accepted(fee_in_force: u16, max_fee_bps: u16) -> bool {
  fee_in_force <= max_fee_bps
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_ceiling_holds() {
    assert_eq!(MAX_FEE_BPS, 5);
    assert_eq!(INITIAL_FEE_BPS, 0);
    for fee in 0..=5 {
      assert_eq!(set_fee(true, fee), Ok(fee));
    }
    assert_eq!(set_fee(true, 6), Err(FeeError::FeeTooHigh));
    assert_eq!(set_fee(true, u16::MAX), Err(FeeError::FeeTooHigh));
    assert_eq!(set_fee(false, 0), Err(FeeError::Unauthorized));
    assert_eq!(set_fee(false, 6), Err(FeeError::Unauthorized));
    assert!(fee_accepted(5, 5) && fee_accepted(0, 0) && !fee_accepted(1, 0) && !fee_accepted(5, 4));
  }
}
