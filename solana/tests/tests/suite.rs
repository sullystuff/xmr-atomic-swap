//! The whole LiteSVM suite is one test binary (see Cargo.toml).
#[path = "suite/common.rs"]
mod common;
#[path = "suite/happy.rs"]
mod happy;
#[path = "suite/replay.rs"]
mod replay;
#[path = "suite/approval.rs"]
mod approval;
#[path = "suite/crypto.rs"]
mod crypto;
#[path = "suite/refund_table.rs"]
mod refund_table;
#[path = "suite/deposits.rs"]
mod deposits;
#[path = "suite/binding.rs"]
mod binding;
#[path = "suite/fees.rs"]
mod fees;
#[path = "suite/deadlines.rs"]
mod deadlines;
#[path = "suite/session.rs"]
mod session;
#[path = "suite/park.rs"]
mod park;
#[path = "suite/sizes.rs"]
mod sizes;
#[path = "suite/registry.rs"]
mod registry;
#[path = "suite/invariant3.rs"]
mod invariant3;
#[path = "suite/caps.rs"]
mod caps;
#[path = "suite/payout.rs"]
mod payout;
#[path = "suite/freeze.rs"]
mod freeze;
#[path = "suite/fee.rs"]
mod fee;
