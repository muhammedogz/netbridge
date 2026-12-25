/** Calls with the fetch of Expo, by its own name: it is only the global one from SDK 56 on. */
const { ORIGIN } = globalThis;

Object.assign(globalThis.moreSteps, {
  async expoFetch() {
    const { fetch } = require('expo/fetch');
    const res = await fetch(`${ORIGIN}/json?n=20`);
    return [res.status, await res.json()];
  },
  async expoStream() {
    const { fetch } = require('expo/fetch');
    const reader = (await fetch(`${ORIGIN}/slow?times=6`)).body.getReader();
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return length;
      length += value.length;
    }
  },
});
