//! What a call belongs to: the request that the app is handling. Rust has
//! nothing that follows a task around, so it is set for as long as the future
//! of a request is polled, and handed on to the tasks that are spawned in there.

use super::stack::Stack;
use std::cell::RefCell;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{self, Poll};

pub struct Inner {
    /// The id of the request.
    pub(crate) parent: Option<Arc<str>>,
    /// Where the app made the call, if that was on another thread.
    pub(crate) stack: Option<Stack>,
}

pub type Context = Option<Arc<Inner>>;

thread_local! {
    static CURRENT: RefCell<Context> = const { RefCell::new(None) };
}

/// What this thread is doing at the moment.
pub fn now() -> Context {
    CURRENT.try_with(|current| current.try_borrow().ok().and_then(|c| c.clone())).ok().flatten()
}

fn swap(context: Context) -> Context {
    let before = CURRENT.try_with(|current| match current.try_borrow_mut() {
        Ok(mut current) => std::mem::replace(&mut *current, context),
        Err(_) => None,
    });
    before.ok().flatten()
}

/// The request that the thread works for, without the lines of a call that it is making.
pub fn request() -> Context {
    let parent = now()?.parent.clone()?;
    Some(Arc::new(Inner { parent: Some(parent), stack: None }))
}

/// As long as this exists, the thread works for that request.
pub struct Guard {
    before: Context,
}

/// Also without a request: what the thread did before may be for another one.
pub fn enter(context: &Context) -> Guard {
    Guard { before: swap(context.clone()) }
}

impl Drop for Guard {
    fn drop(&mut self) {
        swap(self.before.take());
    }
}

/// A future that is polled in the context it was made in.
pub struct Scoped<F> {
    context: Context,
    future: F,
}

pub fn carry<F>(future: F) -> Scoped<F> {
    Scoped { context: now(), future }
}

impl<F: Future> Future for Scoped<F> {
    type Output = F::Output;

    #[inline]
    fn poll(self: Pin<&mut Self>, cx: &mut task::Context<'_>) -> Poll<F::Output> {
        // Safety: the future is never moved out of here, and Scoped is only Unpin if it is.
        let this = unsafe { self.get_unchecked_mut() };
        let _guard = enter(&this.context);
        unsafe { Pin::new_unchecked(&mut this.future) }.poll(cx)
    }
}

/// A function that runs in the context it was made in.
pub fn carry_fn<R>(function: impl FnOnce() -> R) -> impl FnOnce() -> R {
    let context = now();
    move || {
        let _guard = enter(&context);
        function()
    }
}
