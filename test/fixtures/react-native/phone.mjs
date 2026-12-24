/**
 * A stand-in for a phone: loads a bundle from Metro the way that React Native
 * does and runs it, with the native code that its JavaScript calls played by
 * Node. Prints what the app reports, a line of JSON for each, and ends when
 * the app is done.
 *
 *   node phone.mjs <url of the bundle> <url of the origin> [multipart]
 */
import { createHash, randomBytes } from 'crypto';
import http from 'http';
import vm from 'vm';
import zlib from 'zlib';

// The app gets this process for itself, and puts its own in place of these.
const { setTimeout, clearTimeout, process, console, Buffer, URL } = globalThis;
const [, , bundleUrl, ORIGIN, isMultipart] = process.argv;
const later = (fn, ms = 0) => setTimeout(fn, ms);

// ---------------------------------------------------------------------------
// The bundle
// ---------------------------------------------------------------------------

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    }).on('error', reject);
  });
}

/** The last part, which has the bundle. The length that its headers tell has to be right. */
function lastPart({ headers, body }) {
  const boundary = /boundary="(.*)"/.exec(headers['content-type'])[1];
  const parts = body.toString('latin1').split(`\r\n--${boundary}`);
  const part = parts[parts.length - 2];
  const at = part.indexOf('\r\n\r\n');
  const text = part.slice(at + 4);
  const length = Number(/content-length: (\d+)/i.exec(part.slice(0, at))[1]);
  if (length !== text.length) throw new Error(`the part has ${text.length} bytes, and says ${length}`);
  return Buffer.from(text, 'latin1');
}

const answer = await get(bundleUrl, isMultipart ? { accept: 'multipart/mixed' } : { 'accept-encoding': 'gzip' });
const encoded = isMultipart ? lastPart(answer) : answer.body;
const bundle = (answer.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(encoded) : encoded).toString();
if (answer.status !== 200) throw new Error(`Metro says ${answer.status}: ${bundle.slice(0, 1000)}`);

// ---------------------------------------------------------------------------
// Native code
// ---------------------------------------------------------------------------

const callables = {};
/** Native code tells JavaScript something. Never in the middle of something else. */
const emit = (name, value) => later(() => callables.RCTDeviceEventEmitter().emit(name, value));

const blobs = new Map();
function keep(bytes) {
  const blobId = randomBytes(8).toString('hex');
  blobs.set(blobId, bytes);
  return { blobId, offset: 0, size: bytes.length, type: '' };
}
function bytesOf({ blobId, offset = 0, size }) {
  const bytes = blobs.get(blobId);
  if (!bytes) throw new Error('The specified blob is invalid');
  return bytes.subarray(offset, offset + (size ?? bytes.length));
}

/** Make a request, and follow where it leads. */
function request({ method, url, headers, body, timeout }, on) {
  let isOver = false;
  let current;
  const end = (error, isTimeout = false) => {
    if (isOver) return;
    isOver = true;
    clearTimeout(timer);
    current?.destroy();
    on.end(error, isTimeout);
  };
  const timer = timeout > 0 ? later(() => end('timeout', true), timeout) : undefined;
  const go = (to, times) => {
    current = http.request(to, { method, headers: { 'accept-encoding': 'gzip', 'user-agent': 'okhttp/4', ...headers }, agent: false }, (res) => {
      if (res.statusCode === 302 && times < 5) {
        res.resume();
        go(new URL(res.headers.location, to).href, times + 1);
        return;
      }
      const isZipped = res.headers['content-encoding'] === 'gzip';
      const known = Object.fromEntries(Object.entries(res.headers).filter(([name]) => !isZipped || !/^content-(encoding|length)$/.test(name)));
      if (isOver) return;
      on.response(res.statusCode, res.statusMessage, known, to);
      const stream = isZipped ? res.pipe(zlib.createGunzip()) : res;
      stream.on('data', (chunk) => !isOver && on.data(chunk));
      stream.on('end', () => end(null));
      res.on('error', (err) => end(err.message));
    });
    current.on('error', (err) => end(`Failed to connect: ${err.message}`));
    current.end(body);
  };
  go(url, 0);
  return () => {
    isOver = true;
    clearTimeout(timer);
    current?.destroy();
  };
}

const running = new Map();
const Networking = {
  addListener() {},
  removeListeners() {},
  sendRequest(method, url, id, headerList, data, responseType, incremental, timeout) {
    const headers = Object.fromEntries(headerList);
    let body;
    if (typeof data?.string === 'string') body = data.string;
    else if (data?.base64) body = Buffer.from(data.base64, 'base64');
    else if (data?.blob) body = bytesOf(data.blob);
    else if (data?.formData) {
      headers['content-type'] = 'multipart/form-data; boundary=native';
      body = data.formData.map((part) => `--native\r\n${part.headers.map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n${part.string}\r\n`).join('') + '--native--\r\n';
    }
    const chunks = [];
    const cancel = request({ method, url, headers, body, timeout }, {
      response: (status, _, known, at) => emit('didReceiveNetworkResponse', [id, status, known, at]),
      data(chunk) {
        if (incremental && responseType === 'text') emit('didReceiveNetworkIncrementalData', [id, chunk.toString(), 0, -1]);
        else chunks.push(chunk);
      },
      end(error, isTimeout) {
        const all = Buffer.concat(chunks);
        if (!error && !(incremental && responseType === 'text')) {
          emit('didReceiveNetworkData', [id, responseType === 'blob' ? keep(all) : all.toString(responseType === 'base64' ? 'base64' : 'utf8')]);
        }
        emit('didCompleteNetworkResponse', [id, error, isTimeout]);
        running.delete(id);
      },
    });
    running.set(id, cancel);
  },
  abortRequest(id) {
    running.get(id)?.();
    running.delete(id);
  },
  clearCookies() {},
};

/** Just enough of a client: whole messages, and none from Metro that comes in parts. */
const sockets = new Map();
const WebSocketModule = {
  addListener() {},
  removeListeners() {},
  connect(url, _protocols, _options, id) {
    const { host, origin } = new URL(url.replace(/^ws/, 'http'));
    const key = randomBytes(16).toString('base64');
    const req = http.request(url.replace(/^ws/, 'http'), {
      agent: false,
      headers: { host, origin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': key, 'sec-websocket-version': '13' },
    });
    const fail = () => emit('websocketFailed', { id, message: 'failed' });
    req.on('error', fail).on('response', (res) => {
      res.resume();
      fail();
    });
    req.on('upgrade', (res, socket, head) => {
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (res.headers['sec-websocket-accept'] !== accept) return fail();
      sockets.set(id, socket);
      emit('websocketOpen', { id, protocol: '' });
      let data = head;
      const read = () => {
        for (;;) {
          if (data.length < 2) return;
          let at = 2;
          let length = data[1] & 0x7f;
          if (length === 126) [length, at] = [data.length < 4 ? Infinity : data.readUInt16BE(2), 4];
          else if (length === 127) [length, at] = [data.length < 10 ? Infinity : Number(data.readBigUInt64BE(2)), 10];
          if (data.length < at + length) return;
          if ((data[0] & 15) === 1) emit('websocketMessage', { id, type: 'text', data: data.subarray(at, at + length).toString() });
          data = data.subarray(at + length);
        }
      };
      read();
      socket.on('data', (chunk) => {
        data = Buffer.concat([data, chunk]);
        read();
      });
      socket.on('error', () => {});
      socket.on('close', () => emit('websocketClosed', { id, code: 1006, reason: '' }));
      return undefined;
    });
    req.end();
  },
  send(text, id) {
    const data = Buffer.from(text);
    const { length } = data;
    const head = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
    head[0] = 0x81;
    head[1] = 0x80 | (length < 126 ? length : length < 65536 ? 126 : 127);
    if (length >= 65536) head.writeBigUInt64BE(BigInt(length), 2);
    else if (length >= 126) head.writeUInt16BE(length, 2);
    const mask = randomBytes(4);
    for (let i = 0; i < length; i++) data[i] ^= mask[i & 3];
    sockets.get(id)?.write(Buffer.concat([head, mask, data]));
  },
  close(_code, _reason, id) {
    sockets.get(id)?.destroy();
  },
};

/** The classes behind expo/fetch, by what expo/android/.../fetch does. */
class Emitter {
  #listeners = new Map();
  addListener(name, fn) {
    this.#listeners.set(name, [...(this.#listeners.get(name) ?? []), fn]);
    return { remove: () => this.removeListener(name, fn) };
  }
  removeListener(name, fn) {
    this.#listeners.set(name, (this.#listeners.get(name) ?? []).filter((one) => one !== fn));
  }
  removeAllListeners(name) {
    this.#listeners.delete(name);
  }
  emit(name, ...args) {
    for (const fn of this.#listeners.get(name) ?? []) fn.apply(this, args);
  }
}

const NATIVE = Symbol('what native code knows');
class NativeResponse extends Emitter {
  constructor() {
    super();
    this[NATIVE] = { chunks: [], state: 'new', waiting: [] };
  }
  get status() { return this[NATIVE].status ?? -1; }
  get statusText() { return this[NATIVE].statusText ?? ''; }
  get _rawHeaders() { return this[NATIVE].headers ?? []; }
  get url() { return this[NATIVE].url ?? ''; }
  get redirected() { return false; }
  get bodyUsed() { return false; }
  #whole(make) {
    const native = this[NATIVE];
    return new Promise((resolve, reject) => {
      const settle = () => (native.error ? reject(new Error(native.error)) : resolve(make(Buffer.concat(native.chunks))));
      if (native.isOver) settle();
      else native.waiting.push(settle);
    });
  }
  text() { return this.#whole((bytes) => bytes.toString()); }
  arrayBuffer() { return this.#whole((bytes) => Uint8Array.from(bytes).buffer); }
  async startStreaming() {
    const native = this[NATIVE];
    const queued = Uint8Array.from(Buffer.concat(native.chunks));
    if (native.isOver) return queued;
    native.isStream = true;
    this.emit('didReceiveResponseData', queued);
    return null;
  }
  async cancelStreaming() { this[NATIVE].isStream = false; }
}
class NativeRequest extends Emitter {
  constructor(response) {
    super();
    this[NATIVE] = { response };
  }
  start(url, init, body) {
    const { response } = this[NATIVE];
    const native = response[NATIVE];
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        native.isOver = true;
        native.error = error;
        if (native.isStream) error ? response.emit('didFailWithError', error) : response.emit('didComplete');
        for (const settle of native.waiting) settle();
        reject(new Error(error ?? 'over'));
        response.emit('readyForJSFinalization');
      };
      const stop = request({ method: init.method, url, headers: Object.fromEntries(init.headers), body }, {
        response(status, statusText, headers, at) {
          Object.assign(native, { status, statusText, headers: Object.entries(headers), url: at });
          resolve();
        },
        data: (chunk) => (native.isStream ? response.emit('didReceiveResponseData', Uint8Array.from(chunk)) : native.chunks.push(chunk)),
        end: finish,
      });
      this[NATIVE].cancel = () => {
        stop();
        if (!native.isOver) finish('Fetch request has been canceled');
      };
    });
  }
  async cancel() { this[NATIVE].cancel?.(); }
}
class SharedObject extends Emitter {}
class NativeModule extends Emitter {}

const noop = () => {};
const modules = {
  Networking,
  WebSocketModule,
  BlobModule: {
    getConstants: () => ({ BLOB_URI_SCHEME: 'content', BLOB_URI_HOST: null }),
    addNetworkingHandler: noop,
    addWebSocketHandler: noop,
    removeWebSocketHandler: noop,
    sendOverSocket: noop,
    createFromParts(parts, id) {
      blobs.set(id, Buffer.concat(parts.map(({ type, data }) => (type === 'string' ? Buffer.from(data) : bytesOf(data)))));
    },
    release: (id) => blobs.delete(id),
  },
  FileReaderModule: {
    readAsDataURL: async (blob) => `data:application/octet-stream;base64,${bytesOf(blob).toString('base64')}`,
    readAsText: async (blob) => bytesOf(blob).toString(),
  },
  PlatformConstants: {
    getConstants: () => ({ isTesting: false, reactNativeVersion: { major: 0, minor: Number(process.env.PHONE_RN ?? 88), patch: 0, prerelease: null }, Version: 35, Release: '15', Serial: '', Fingerprint: '', Model: 'stand-in', Brand: '', Manufacturer: '', uiMode: 'normal', forceTouchAvailable: false, osVersion: '18', systemName: 'iOS', interfaceIdiom: 'phone', isMacCatalyst: false }),
  },
  SourceCode: { getConstants: () => ({ scriptURL: bundleUrl }) },
  ExceptionsManager: { reportException: ({ message, stack }) => console.error(message, stack?.slice(0, 4)), updateExceptionMessage: noop, dismissRedbox: noop },
  DeviceInfo: { getConstants: () => ({ Dimensions: { windowPhysicalPixels: { width: 1, height: 1, scale: 1, fontScale: 1, densityDpi: 1 }, screenPhysicalPixels: { width: 1, height: 1, scale: 1, fontScale: 1, densityDpi: 1 } } }) },
  DevSettings: { addMenuItem: noop, reload: noop, addListener: noop, removeListeners: noop },
  NativeMicrotasksCxx: { queueMicrotask: globalThis.queueMicrotask },
  LogBox: { show: noop, hide: noop },
  // Up to 0.76 the timers need to be told that these two are on.
  NativeReactNativeFeatureFlagsCxx: { enableMicrotasks: () => true, useModernRuntimeScheduler: () => true },
  // Only older versions ask for this one without looking whether it answers.
  NativePerformanceObserverCxx: { getSupportedPerformanceEntryTypes: () => [] },
};

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------

const { env } = process;
const quiet = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug', 'trace'].map((name) => [name, (...args) => env.PHONE_DEBUG && console.error(...args)]));
const app = {
  ORIGIN,
  STEPS: process.env.PHONE_STEPS?.split(','),
  /** Some code of a test's, for what netbridge needs to fail. */
  breakIt: process.env.PHONE_BREAK && (() => vm.runInThisContext(process.env.PHONE_BREAK)),
  report: (name, value) => process.stdout.write(`${JSON.stringify([name, value])}\n`),
  done: () => later(() => process.exit(0), Number(process.env.PHONE_STAYS ?? 300)),
  console: { ...quiet, assert: noop },
  requestAnimationFrame: later,
  cancelAnimationFrame: clearTimeout,
  HermesInternal: { hasPromise: () => true, getRuntimeProperties: () => ({}), enablePromiseRejectionTracker: noop },
  __nativeComponentRegistry__hasComponent: () => false,
  RN$Bridgeless: true,
  RN$registerCallableModule: (name, make) => {
    callables[name] = make;
  },
  // Any other is one that does nothing: React Native has a long list of them.
  __turboModuleProxy: (name) => (modules[name] ??= new Proxy({}, { get: (_, key) => (key === 'getConstants' ? () => ({}) : noop) })),
  nativeModuleProxy: {},
  // It draws nothing.
  nativeFabricUIManager: new Proxy({}, { get: () => noop }),
  nativeModules: modules,
  nativePerformanceNow: () => performance.now(),
  expo: { modules: { ExpoFetchModule: { NativeRequest, NativeResponse }, ExpoAsset: {} }, EventEmitter: Emitter, SharedObject, SharedRef: SharedObject, NativeModule, expoModulesCoreVersion: { version: '58.0.0', major: 58, minor: 0, patch: 0 }, uuidv4: () => randomBytes(16).toString('hex'), uuidv5: () => '', getViewConfig: () => null, reloadAppAsync: noop },
};
// What no engine of a phone brings along.
for (const name of ['fetch', 'Headers', 'Request', 'Response', 'FormData', 'WebSocket', 'EventSource', 'Blob', 'File', 'navigator', 'process', 'Buffer']) delete globalThis[name];
for (const [name, value] of Object.entries(app)) Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
// Hermes has them all.
Error.stackTraceLimit = 100;
process.on('uncaughtException', (err) => {
  console.error('the app failed:', err);
  process.exit(1);
});
// What the native side passes on for the name of the code.
vm.runInThisContext(bundle, { filename: bundleUrl.replace('?', '//&') });
