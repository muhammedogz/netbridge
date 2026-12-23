/**
 * Bun's fetch, where it has ways of its own.
 *
 * Bun.write(), HTMLRewriter, a static route and others take a response as it
 * is, past all that JavaScript sees of it, and don't get along with one that
 * is made of a stream. So the app gets the very one that came whenever its
 * body is there already, which goes for most.
 *
 * Before Bun 1.4.5 even Bun.write() waits forever for a stream. There the app
 * gets the one that came with a body still on its way too. It is copied from
 * the moment JavaScript asks for that body. When Bun reads it by itself, all
 * there is to see is that it did.
 */
import { bun } from '../runtime';
import { later } from './clock';
import type { Watcher, passThrough } from './fetch';
import { errorText } from './shared';

/** Whether this is Bun, of that version or later. */
const since = (version: string) => bun !== undefined && bun.semver.order(bun.version, version) >= 0;
const takesStreams = !bun || since('1.4.5');

/** Whether that is the body, by what Bun prints. No other way to find out leaves the body as it is. */
const hasBody = (kind: 'Blob' | 'ReadableStream', of: Request | Response) =>
  new RegExp(`^\\s+${kind} [({]`, 'm').test(bun!.inspect(of));

/** Whether all of the body is there. */
const isWhole = (response: Response) => hasBody('Blob', response);

/** Bun sends the length of a body that it goes on to load after the headers, once all of it is there. */
export const sendsLengthOfWhole = since('1.4.5');

/** Bun tells what it sends, on the channels that undici has for that on Node. */
export const tellsWhatItSends = since('1.5.0');

/**
 * Bun 1.4.5 sends the length of a stream whose content is there, and only a
 * clone() finds that out. Before that, Bun has made a Blob of such a stream by
 * the time it is in a Request.
 */
const onlyCloneTells = since('1.4.5') && !tellsWhatItSends;

/** Whether the body of a request is a stream that has to stay the way it is. */
export const isStreaming = (request: Request) => !onlyCloneTells && hasBody('ReadableStream', request);

const rests = new WeakMap<object, ReadableStream>();

/**
 * What a clone() has left of a stream of the app's. It may send that once more
 * when the connection never came about.
 */
export const restOf = (given: unknown) => rests.get(given as object);

/** A copy of the body of a request, which `given` was made into. */
export function copyOf(request: Request, given: unknown): ReadableStream<Uint8Array> | null {
  const { body } = request.clone();
  if (onlyCloneTells && given && hasBody('ReadableStream', request)) rests.set(given as object, request.body!);
  return body;
}

/**
 * The Request that fetch would make. Bun 1.3 never sends the stream of one that
 * is made of another Request and options, so that one is made of its parts.
 */
export function bunRequest(Own: typeof Request, input: RequestInfo | URL, init: RequestInit): Request {
  if (takesStreams || init.body || !(input instanceof Own) || !isStreaming(input)) return new Own(input, init);
  const { url, method, headers, signal, redirect, body } = input;
  return new Own(url, { method, headers, signal, redirect, ...init, body, duplex: 'half' } as RequestInit);
}

/** Record a body that is there. A clone() takes nothing from it. */
function readWhole(response: Response, { onData, finish }: Watcher): void {
  const bytes = response.clone().arrayBuffer();
  bytes.then(
    (all) => {
      if (all.byteLength) onData(new Uint8Array(all));
      finish({ phase: 'end' });
    },
    (err) => finish({ phase: 'error', error: errorText(err) })
  );
}

// Not on Node, which would load all of undici for it.
const Own = (bun && globalThis.Response) as typeof Response;
const METHODS = ['text', 'json', 'arrayBuffer', 'bytes', 'blob', 'formData', 'clone'] as const;

/** A response whose body the app hasn't asked for, or has by now. */
interface Loan {
  copy?: Response;
  read(): Response;
}

const loans = new WeakMap<object, Loan>();

/** Leave it all to Bun again. */
function giveBack(response: Response): Response {
  loans.delete(response);
  for (const name of [...METHODS, 'body', 'bodyUsed'] as const) delete (response as Partial<Response>)[name];
  return response;
}

function lend(response: Response, watcher: Watcher, copy: typeof passThrough): Response {
  const loan: Loan = {
    read() {
      if (loan.copy) return loan.copy;
      const { signal } = watcher.request;
      if (signal?.aborted) watcher.finish({ phase: 'error', error: errorText(signal.reason) });
      // Of one that was given up Bun has an error for the app, but no longer a body.
      const source = signal?.aborted ? null : Reflect.get(Own.prototype, 'body', response);
      return (loan.copy = copy(source ? response : giveBack(response), source, watcher));
    },
  };
  const define = (name: string, property: PropertyDescriptor) =>
    Object.defineProperty(response, name, { ...property, configurable: true });
  for (const name of METHODS) define(name, { value: () => (loan.read() as any)[name](), writable: true });
  define('body', { get: () => loan.read().body });
  define('bodyUsed', { get: () => loan.copy?.bodyUsed ?? Reflect.get(Own.prototype, 'bodyUsed', response) });
  loans.set(response, loan);
  lookAfter(new WeakRef(response), watcher);
  return response;
}

/** End the entry of a response that JavaScript never asked for the body of. */
function lookAfter(ref: WeakRef<Response>, watcher: Watcher, wait = 50): void {
  const timer = later(() => {
    const response = ref.deref();
    const { signal } = watcher.request;
    if (!response) watcher.finish({ phase: 'end', cancelled: true });
    else if (loans.get(response)?.copy) return;
    else if (signal?.aborted) watcher.finish({ phase: 'error', error: errorText(signal.reason) });
    else if (response.bodyUsed) watcher.finish({ phase: 'end' });
    else if (isWhole(response)) readWhole(giveBack(response), watcher);
    else lookAfter(ref, watcher, Math.min(wait * 2, 1000));
  }, wait);
  timer.unref?.();
}

/** Up to Bun 1.4.5 the blob() of a response that is made of a stream has no type. */
export function typeBlob(response: Response, headers: Headers): void {
  const { blob } = response;
  const value = async () => {
    const read = await blob.call(response);
    const type = headers.get('content-type');
    if (read.type || !type) return read;
    const named = await new Own('', { headers: { 'content-type': type } }).blob();
    return new Blob([read], { type: named.type });
  };
  Object.defineProperty(response, 'blob', { value, configurable: true, writable: true });
}

/** The response as it came, or undefined when the app is to get a copy. */
export function asItCame(response: Response, watcher: Watcher, copy: typeof passThrough): Response | undefined {
  if (!(response instanceof Own)) return undefined; // from a fetch that a preload of the app made
  if (!isWhole(response)) return takesStreams ? undefined : lend(response, watcher, copy);
  readWhole(response, watcher);
  return response;
}

/** What a handler answered, or will, for the server to send: one on loan is copied on its way out. */
export function toSend(answer: unknown): unknown {
  if (takesStreams) return answer;
  if (answer instanceof Promise) return answer.then(toSend);
  return loans.get(answer as Response)?.read() ?? answer;
}
