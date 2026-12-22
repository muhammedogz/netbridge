/**
 * The real clock and timers, saved before the app runs: a test suite that
 * installs fake ones must not stop the capture or bend its timings.
 */
export const now = Date.now;
export const { setTimeout: later, clearTimeout: cancelLater, setImmediate: nextRound } = globalThis;
export const { nextTick: soon } = process;
