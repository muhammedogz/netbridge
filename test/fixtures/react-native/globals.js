/**
 * What React Native sets up before the app runs, as far as netbridge has to
 * do with it: the same names, the same order of events, and the same calls
 * from native code. The real thing is in Libraries/Network and Libraries/Blob.
 */
const { nativeModules, RN$registerCallableModule } = globalThis;

const listeners = new Map();
RN$registerCallableModule('RCTDeviceEventEmitter', () => ({
  emit(name, value) {
    for (const fn of [...(listeners.get(name) ?? [])]) fn(value);
  },
}));
function listen(name, fn) {
  if (!listeners.has(name)) listeners.set(name, new Set());
  listeners.get(name).add(fn);
  return () => listeners.get(name).delete(fn);
}

class Blob {
  constructor(data) {
    this.data = data;
  }
  get size() {
    return this.data.size;
  }
  slice() {
    throw new Error('not safe in older versions');
  }
}

class FileReader {
  readAsDataURL({ data }) {
    nativeModules.FileReaderModule.readAsDataURL(data).then((text) => this.end(text));
  }
  readAsText({ data }) {
    nativeModules.FileReaderModule.readAsText(data).then((text) => this.end(text));
  }
  end(text) {
    this.result = text;
    this.onloadend?.();
  }
}

class FormData {
  _parts = [];
  append(name, value) {
    this._parts.push([name, value]);
  }
}

let lastId = 0;
class XMLHttpRequest {
  constructor() {
    this._reset();
  }
  _reset() {
    Object.assign(this, { readyState: 0, status: 0, responseHeaders: null, _requestId: null, _response: '', _cached: undefined, _hasError: false, _timedOut: false, _headers: {}, _sent: false });
    this._responseType ??= '';
    delete this.responseURL;
    for (const off of this._off ?? []) off();
    this._off = [];
  }
  set responseType(type) {
    this._responseType = type;
  }
  get responseText() {
    return this._response;
  }
  get response() {
    if (this._responseType === '') return this._response;
    if (this.readyState !== 4) return null;
    this._cached ??= this._responseType === 'blob' ? new Blob(this._response) : Uint8Array.from(atob(this._response), (c) => c.charCodeAt(0)).buffer;
    return this._cached;
  }
  getResponseHeader(name) {
    return this.responseHeaders?.[name] ?? null;
  }
  setRequestHeader(name, value) {
    this._headers[name.toLowerCase()] = String(value);
  }
  open(method, url) {
    if (this.readyState !== 0) throw new Error('Cannot open, already sending');
    this._method = method.toUpperCase();
    this._url = url;
    this._aborted = false;
    this.setReadyState(1);
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('Request has not been opened');
    this._sent = true;
    const on = (name, method) => this._off.push(listen(name, (args) => this[method](...args)));
    on('didReceiveNetworkResponse', '__didReceiveResponse');
    on('didReceiveNetworkData', '__didReceiveData');
    on('didReceiveNetworkIncrementalData', '__didReceiveIncrementalData');
    on('didCompleteNetworkResponse', '__didCompleteResponse');
    const id = ++lastId;
    let body = {};
    if (typeof data === 'string') body = { string: data };
    else if (data instanceof Blob) body = { blob: data.data };
    else if (data instanceof FormData) body = { formData: data._parts.map(([name, string]) => ({ string, headers: [['content-disposition', `form-data; name="${name}"`]] })) };
    else if (data) body = { base64: btoa(String.fromCharCode(...data)) };
    const type = { blob: 'blob', arraybuffer: 'base64' }[this._responseType] ?? 'text';
    nativeModules.Networking.sendRequest(this._method, this._url, id, Object.entries(this._headers), body, type, Boolean(this.onprogress), this.timeout ?? 0, true);
    this._requestId = id;
  }
  __didReceiveResponse(id, status, headers, url) {
    if (id !== this._requestId) return;
    Object.assign(this, { status, responseHeaders: headers, responseURL: url });
    this.setReadyState(2);
  }
  __didReceiveData(id, data) {
    if (id !== this._requestId) return;
    this._response = data;
    this.setReadyState(3);
  }
  __didReceiveIncrementalData(id, text, _progress, _total) {
    if (id !== this._requestId) return;
    this._response += text;
    this.setReadyState(3);
    this.onprogress?.();
  }
  __didCompleteResponse(id, error, timedOut) {
    if (id !== this._requestId) return;
    if (error) {
      if (this._responseType === '') this._response = error;
      this._hasError = true;
      this._timedOut = timedOut;
    }
    for (const off of this._off.splice(0)) off();
    this._requestId = null;
    this.setReadyState(4);
  }
  abort() {
    this._aborted = true;
    if (this._requestId) nativeModules.Networking.abortRequest(this._requestId);
    if (this._sent && this.readyState !== 4) {
      this._reset();
      this.setReadyState(4);
    }
    this._reset();
  }
  setReadyState(state) {
    this.readyState = state;
    if (state !== 4) return;
    if (this._aborted) this.onabort?.();
    else if (this._hasError) this._timedOut ? this.ontimeout?.() : this.onerror?.();
    else this.onload?.();
    this.onloadend?.();
  }
}

/** The one that comes with React Native: built on a request for a blob. */
function fetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.onload = () => {
      const { status, responseURL, response: blob, responseHeaders } = xhr;
      const read = (how) =>
        new Promise((done) => {
          const reader = new FileReader();
          reader.onloadend = () => done(reader.result);
          reader[how](blob);
        });
      const text = () => read('readAsText');
      resolve({
        status,
        ok: status < 300,
        url: responseURL,
        headers: { get: (name) => responseHeaders[name] ?? null },
        text,
        arrayBuffer: async () => Uint8Array.from(atob((await read('readAsDataURL')).split(',')[1]), (c) => c.charCodeAt(0)).buffer,
      });
    };
    xhr.onerror = xhr.ontimeout = () => setTimeout(() => reject(new TypeError('Network request failed')));
    xhr.onabort = () => setTimeout(() => reject(new Error('Aborted')));
    xhr.open(method, url);
    xhr.responseType = 'blob';
    for (const name of Object.keys(headers)) xhr.setRequestHeader(name, headers[name]);
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(body);
  });
}

let lastSocket = 0;
class WebSocket {
  constructor(url) {
    const id = lastSocket++;
    this.id = id;
    const on = (name, fn) => listen(name, (event) => event.id === id && fn(event));
    on('websocketOpen', () => this.onopen?.({}));
    on('websocketMessage', ({ data }) => this.onmessage?.({ data }));
    on('websocketClosed', () => this.onclose?.({}));
    on('websocketFailed', () => {
      this.onerror?.({});
      this.onclose?.({});
    });
    nativeModules.WebSocketModule.connect(url, null, {}, id);
  }
  send(text) {
    nativeModules.WebSocketModule.send(text, this.id);
  }
}

Object.assign(globalThis, { XMLHttpRequest, FormData, Blob, FileReader, WebSocket, fetch });
// Break one of the things that netbridge needs: the app doesn't use them, or not in that way.
globalThis.breakIt?.();
