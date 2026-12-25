//! The part of netbridge that runs inside a Rust app. It becomes a module of
//! tokio, as all that is patched but ureq and curl depends on that one. These two
//! get their own. A crate of its own wouldn't do: cargo doesn't tell rustc and
//! rustdoc where to look for it.
//!
//! - The app must not notice. So nothing in here may panic: with `panic = "abort"`
//!   that would end the app. No indexing, no unwrap(), no RefCell::borrow_mut().
//! - Without NETBRIDGE_PORT it does nothing. An app that was built under
//!   netbridge may be started without it.
#![allow(clippy::all)]

mod call;
mod clock;
mod context;
mod grpc;
mod json;
mod link;
mod mock;
mod stack;

pub use call::{Action, Call, Carried, CarriedWatch, Outgoing, Shape, Single, Watch};
pub use clock::is_paused;
pub use context::{carry, carry_fn, enter, now, request, Context, Guard, Scoped};
pub use json::latin1;
pub use link::{is_active, listening, unseen};
pub use mock::{Answer, Offload};

/// Runs a part of the agent. If that fails, the app goes on with `otherwise`.
pub(crate) fn quiet<T>(name: &str, otherwise: T, part: impl FnOnce() -> T) -> T {
    let run = std::panic::AssertUnwindSafe(|| {
        fault(name);
        part()
    });
    std::panic::catch_unwind(run).unwrap_or(otherwise)
}

/// For the tests: has the part fail that NETBRIDGE_RUST_FAULT names. Such a
/// panic says nothing on stderr.
#[cfg(netbridge_faults)]
fn fault(name: &str) {
    if std::env::var("NETBRIDGE_RUST_FAULT").map_or(false, |wanted| wanted == name) {
        std::panic::resume_unwind(Box::new(()));
    }
}

#[cfg(not(netbridge_faults))]
#[inline(always)]
fn fault(_: &str) {}
