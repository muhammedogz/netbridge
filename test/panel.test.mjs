/**
 * The DevTools panel of the browser extension (extension/panel.js): which
 * collector it shows, and when it lets go of it. Runs the script with a
 * stand-in for the few browser APIs it uses.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { ROOT, waitFor } from './helpers.mjs';

const SCRIPT = fs.readFileSync(path.join(ROOT, 'extension', 'panel.js'), 'utf8');

/** Open the panel on a page of an app at `pagePort`; `collectors`: port → { ports, delay }. */
function openPanel(collectors, pagePort) {
  const elements = {};
  const element = (id) => (elements[id] ??= { hidden: id === 'ui', src: '', value: '', textContent: '', addEventListener() {} });
  let tick;
  const stored = new Map();
  vm.runInNewContext(SCRIPT, {
    document: { getElementById: element },
    localStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) },
    chrome: {
      devtools: {
        inspectedWindow: { eval: (_code, done) => done(String(pagePort)) },
        network: { onNavigated: { addListener() {} } },
      },
    },
    AbortController,
    setTimeout,
    clearTimeout,
    // The watchdog runs when a test wants it to.
    setInterval: (fn) => (tick = fn),
    fetch: (url, { signal }) =>
      new Promise((resolve, reject) => {
        const collector = collectors.get(Number(new URL(url).port));
        if (!collector) return reject(new TypeError('Failed to fetch'));
        const health = { app: 'netbridge', ports: collector.ports };
        const timer = setTimeout(() => resolve({ ok: true, json: async () => health }), collector.delay ?? 0);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(signal.reason);
        });
      }),
  });
  return {
    /** The port of the UI on show, if there is one. */
    shown: () => (elements.ui.hidden ? null : Number(new URL(elements.ui.src).port)),
    tick: () => tick(),
  };
}

describe('the DevTools panel', () => {
  it('shows the collector whose app serves the page, else the first one', async () => {
    const running = new Map([[4500, { ports: [3000] }], [4518, { ports: [3001] }]]);
    for (const [pagePort, port] of [[3001, 4518], [3000, 4500], [80, 4500]]) {
      const panel = openPanel(running, pagePort);
      await waitFor(() => panel.shown(), { label: 'a UI', intervalMs: 5 });
      assert.equal(panel.shown(), port, `for a page of ${pagePort}`);
    }
  });

  it('stays with one that is busy, and lets go of one that is gone', async () => {
    const collector = { ports: [3000] };
    const running = new Map([[4499, collector]]);
    const panel = openPanel(running, 3000);
    await waitFor(() => panel.shown(), { label: 'a UI', intervalMs: 5 });
    // Longer than it would wait for one it has yet to find.
    collector.delay = 600;
    await panel.tick();
    assert.equal(panel.shown(), 4499);
    running.clear();
    await panel.tick();
    assert.equal(panel.shown(), null);
    // It comes back when the app is started again.
    running.set(4501, { ports: [3000] });
    await panel.tick();
    await waitFor(() => panel.shown() === 4501, { label: 'the new one', intervalMs: 5 });
  });
});
