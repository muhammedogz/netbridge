/**
 * An app's calls, and what it gets to see of them. The same file is run in a
 * bundle of the real Metro and in the one of the stand-in (see metro.js).
 */
const { ORIGIN, report, done } = globalThis;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** All that an XMLHttpRequest tells, in order. */
function viaXhr(method, path, { body, headers = {}, type = '', timeout = 0, stream = false, abortAfter } = {}) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    const seen = [];
    xhr.open(method, ORIGIN + path);
    for (const name of Object.keys(headers)) xhr.setRequestHeader(name, headers[name]);
    xhr.responseType = type;
    xhr.timeout = timeout;
    if (stream) xhr.onprogress = () => seen.push('progress');
    for (const name of ['load', 'error', 'timeout', 'abort']) xhr[`on${name}`] = () => seen.push(name);
    xhr.onloadend = () => {
      const text = type === '' && !seen.includes('error') ? xhr.responseText : undefined;
      const size = type === 'arraybuffer' ? xhr.response?.byteLength : undefined;
      resolve({ seen: seen.filter((one, i) => one !== seen[i - 1]), status: xhr.status, url: xhr.responseURL?.replace(ORIGIN, ''), type: xhr.getResponseHeader('content-type'), text, size });
    };
    xhr.send(body);
    if (abortAfter !== undefined) setTimeout(() => xhr.abort(), abortAfter);
  });
}

async function viaFetch(path, init, read = 'text') {
  try {
    const res = await fetch(path.startsWith('http') ? path : ORIGIN + path, init);
    let body = await res[read]();
    if (read === 'arrayBuffer') body = body.byteLength;
    return { status: res.status, ok: res.ok, url: res.url.replace(ORIGIN, ''), type: res.headers.get('content-type'), body };
  } catch (err) {
    return { failed: err.name, message: err.message };
  }
}

const steps = {
  async getProducts() {
    return viaFetch('/json?n=1');
  },
  async postOrder() {
    return viaFetch('/echo?n=2', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer abc.def' }, body: JSON.stringify({ name: 'Zoë ✓' }) });
  },
  zipped: () => viaFetch('/gzip'),
  bytes: () => viaFetch('/big?kb=3', {}, 'arrayBuffer'),
  redirect: () => viaFetch('/moved?n=3'),
  missing: () => viaFetch('/nothing'),
  refused: () => viaFetch('/boom'),
  form() {
    const form = new FormData();
    form.append('title', 'a form');
    return viaXhr('POST', '/echo?n=4', { body: form });
  },
  xhrText: () => viaXhr('GET', '/json?n=5', { headers: { 'X-One': '1' } }),
  xhrBytes: () => viaXhr('GET', '/big?kb=2', { type: 'arraybuffer' }),
  xhrBinary: () => viaXhr('POST', '/echo?n=6', { body: new Uint8Array([104, 105]) }),
  xhrStream: () => viaXhr('GET', '/slow?times=4', { stream: true }),
  xhrTimeout: () => viaXhr('GET', '/slow?times=30', { timeout: 300 }),
  xhrAbort: () => viaXhr('GET', '/slow?times=31', { abortAfter: 250, stream: true }),
  async abortedFetch() {
    const { signal, abort } = new Aborter();
    setTimeout(abort, 200);
    return viaFetch('/slow?times=32', { signal });
  },
  async sameRequestTwice() {
    const xhr = new XMLHttpRequest();
    const out = [];
    for (const n of [7, 8]) {
      await new Promise((resolve) => {
        xhr.onloadend = resolve;
        xhr.open('GET', `${ORIGIN}/json?n=${n}`);
        xhr.send();
      });
      out.push(xhr.status, xhr.responseText);
      xhr.abort();
    }
    return out;
  },
  big: () => viaFetch('/big?kb=300').then((res) => ({ ...res, body: res.body.length })),
  mocked: () => viaFetch('/mocked?n=1'),
  mockedXhr: () => viaXhr('GET', '/mocked?n=2'),
  failing: () => viaFetch('/failing?n=1'),
  failingXhr: () => viaXhr('GET', '/failing?n=2'),
  async late() {
    const start = Date.now();
    const res = await viaFetch('/late?n=1');
    return { ...res, isLate: Date.now() - start >= 390 };
  },
  lateTimeout: () => viaXhr('GET', '/late?n=2', { timeout: 100 }),
  unread: async () => (await fetch(`${ORIGIN}/json?n=9`)).status,
  looks: () => [
    XMLHttpRequest.prototype.send.name,
    XMLHttpRequest.prototype.send.length,
    XMLHttpRequest.prototype.__didReceiveResponse.length,
    Object.keys(globalThis).filter((name) => /bridge/i.test(name) && !/^(RN\$|__fb)/.test(name)),
  ],
};
/** The way that expo/fetch goes about it, for the bundle that has no Expo. Its number is that in metro/src/Server.js. */
if (globalThis.nativeModules && !globalThis.moreSteps) {
  const viaExpo = async (path, init, read) => {
    const { ExpoFetchModule } = globalThis.__r(2);
    const response = new ExpoFetchModule.NativeResponse();
    const request = new ExpoFetchModule.NativeRequest(response);
    await undefined;
    try {
      await request.start(ORIGIN + path, { method: 'GET', headers: [], ...init }, init?.body ? new TextEncoder().encode(init.body) : null);
      return [response.status, response.url.replace(ORIGIN, ''), await read(response, request)];
    } catch (err) {
      return err.message;
    }
  };
  Object.assign(steps, {
    expoText: () => viaExpo('/json?n=20', {}, (res) => res.text()),
    expoPost: () => viaExpo('/echo?n=21', { method: 'POST', headers: [['X-One', '1']], body: 'Zoë' }, (res) => res.arrayBuffer().then((data) => data.byteLength)),
    expoStream: () =>
      viaExpo('/slow?times=5', {}, (res) => new Promise((resolve) => {
        let size = 0;
        res.addListener('didReceiveResponseData', (data) => (size += data.length));
        res.addListener('didComplete', () => resolve(size));
        res.startStreaming();
      })),
    expoCancel: () => viaExpo('/slow?times=33', {}, (res, req) => {
      setTimeout(() => req.cancel(), 50);
      return res.text();
    }),
    expoRefused: () => viaExpo('/boom?n=1', {}, () => 'no'),
    expoMocked: () => viaExpo('/mocked?n=3', { method: 'POST', body: 'x' }, (res) => res.text()),
    expoFailing: () => viaExpo('/failing?n=3', {}, () => 'answered'),
    expoLate: async () => {
      const start = Date.now();
      return [await viaExpo('/late?n=3', {}, (res) => res.text()), Date.now() - start >= 390];
    },
  });
}

// Those with libraries, which only a bundle of Metro's has (see libraries.js).
Object.assign(steps, globalThis.moreSteps);

function Aborter() {
  const controller = new AbortController();
  return { signal: controller.signal, abort: () => controller.abort() };
}

async function run() {
  const only = globalThis.STEPS;
  for (const name of Object.keys(steps)) {
    if (only && !only.includes(name)) continue;
    let value;
    try {
      value = await steps[name]();
    } catch (err) {
      value = `threw ${err}`;
    }
    report(name, value);
  }
  await sleep(50);
  done();
}
run();
