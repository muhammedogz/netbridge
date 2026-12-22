// The same first call from the main thread and two workers, which share its pid.
import { Worker, isMainThread } from 'worker_threads';

await (await fetch(`${process.env.TARGET_ORIGIN}/json?thread`)).text();
if (isMainThread) {
  const ended = [1, 2].map(() => new Promise((resolve) => new Worker(new URL(import.meta.url)).on('exit', resolve)));
  await Promise.all(ended);
}
