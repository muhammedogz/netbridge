/**
 * Stands in for a running netbridge, so that the real UI works on a plain web page: it plays back what was
 * captured once from the demo shop (traffic.json, see shop/record.js). build.mjs puts it ahead of the UI's own
 * code. Nothing is sent anywhere.
 */
(() => {
  const recording = fetch('../traffic.json').then((res) => res.json());

  /** The streams that are open: one, unless the UI connects again. */
  const streams = new Set();
  const tell = (name, data) => {
    for (const stream of streams) stream.tell(name, data);
  };

  window.EventSource = class extends EventTarget {
    static CLOSED = 2;
    readyState = 1;

    constructor() {
      super();
      recording.then(
        ({ entries }) => {
          streams.add(this);
          this.onopen?.();
          this.tell('snapshot', entries);
        },
        () => this.onerror?.()
      );
    }

    tell(name, data) {
      const event = new MessageEvent(name, { data: JSON.stringify(data) });
      this[`on${name}`]?.(event);
      this.dispatchEvent(event);
    }

    close() {
      this.readyState = 2;
      streams.delete(this);
    }
  };

  let timers = [];
  const later = (at, event) => timers.push(setTimeout(tell, at - Date.now(), 'message', event));

  /** The same traffic once more, as it happened: someone uses the shop again. */
  async function play() {
    timers.forEach(clearTimeout);
    timers = [];
    const { entries } = await recording;
    const started = (entry) => entry.ts - entry.durationMs;
    const shift = Date.now() + 1200 - Math.min(...entries.map(started));
    for (const { state, ...entry } of entries) {
      const { id, pid, source, method, url, parentId, reqHeaders, reqBody, stack } = entry;
      const start = started(entry) + shift;
      later(start, { id, pid, source, method, url, parentId, reqHeaders, reqBody, stack, phase: 'start', ts: start });
      later(entry.ts + shift, { ...entry, phase: state === 'error' ? 'error' : 'end', ts: entry.ts + shift });
    }
  }

  const answer = (status, body) => new Response(body && JSON.stringify(body), { status });

  const { fetch: realFetch } = window;
  window.fetch = async (url, init) => {
    if (url === '/api/config') return answer(200, (await recording).config);
    if (url === '/api/clear') {
      // Like a new run of netbridge: after a mere `clear`, the UI doesn't let the same ids in again.
      for (const stream of streams) stream.onopen?.();
      tell('snapshot', []);
      play();
      return answer(204);
    }
    if (String(url).startsWith('/api/'))
      return answer(501, { error: 'this page plays a recording. Run npx netbridge in your project to try it on your own calls.' });
    return realFetch(url, init);
  };

  // The UI keeps the address in step with what is open. The page around the demo goes by that, too.
  const { replaceState } = history;
  history.replaceState = function (...args) {
    replaceState.apply(this, args);
    parent.postMessage({ opened: decodeURIComponent(location.hash.slice(1)) }, '*');
  };

  // The page wears the theme and the colours that are picked in the settings here.
  const html = document.documentElement;
  const wear = () => parent.postMessage({ look: { ...html.dataset } }, '*');
  new MutationObserver(wear).observe(html, { attributeFilter: ['data-theme', 'data-palette'] });

  // The UI moves the focus to what it opens. That must not take it away from the page around the demo.
  const { focus } = HTMLElement.prototype;
  HTMLElement.prototype.focus = function (options) {
    if (document.hasFocus()) focus.call(this, options);
  };

  // Each visit starts with all of the calls, whatever was typed into the filter box the last time.
  try {
    localStorage.removeItem('netbridge-filter');
  } catch {
    /* blocked, so nothing was kept either */
  }
})();
