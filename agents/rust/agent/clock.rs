//! The clock of tokio, which a test can stop. It then goes on by itself whenever
//! the runtime has nothing to do, to where the next timer is. A runtime doesn't
//! know of the threads in here, so waiting for one would set off the timeouts of
//! the app. With the clock stopped, a call therefore blocks its thread instead.

/// Whether the clock of this runtime stands still.
#[cfg(all(feature = "test-util", feature = "time", feature = "rt"))]
pub fn is_paused() -> bool {
    let before = crate::time::Instant::now();
    let start = std::time::Instant::now();
    while start.elapsed().as_nanos() < 1000 {
        std::hint::spin_loop();
    }
    crate::time::Instant::now() == before
}

#[cfg(not(all(feature = "test-util", feature = "time", feature = "rt")))]
pub fn is_paused() -> bool {
    false
}
