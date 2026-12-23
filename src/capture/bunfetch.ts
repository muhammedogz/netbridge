/**
 * The responses of Bun's fetch. Bun.write(), HTMLRewriter, a static route and
 * others take one as it is, past all that JavaScript sees of it, and don't get
 * along with one that is made of a stream. So the app gets the very one that
 * came whenever its body is there already, which goes for most.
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

const takesStreams = !bun || bun.semver.order(bun.version, '1.4.5') >= 0;

/** Whether all of the body is there. No other way to find out leaves the body as it is. */
const isWhole = (response: Response) => /^\s+Blob \(/m.test(bun!.inspect(response));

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
