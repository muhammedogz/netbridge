/**
 * Servers started with Bun.serve() and Deno.serve(). Their handlers take a
 * Request and give back a Response. What these two offer of Node's http module
 * comes by inbound.ts, as it does on Node.
 */
import { type Serve, bun, deno } from '../runtime';
import { toSend } from './bunfetch';
import { runInbound } from './context';
import { type Arrival, type Ending, newInbound, reportPort } from './inbound';
import { errorText, sanitizeHeaders, withoutCredentials } from './shared';

type Handler = (this: unknown, request: Request, ...rest: any[]) => unknown;
type Options = Record<string, unknown>;

const headersOf = ({ headers }: Request | Response) => Object.fromEntries(headers);

/** How a request ended. Without a response it has become a WebSocket. */
function endingWith(response: Response | undefined): Ending {
  if (!response) return { phase: 'end', status: 101 };
  const { status, statusText } = response;
  return { phase: 'end', status, statusText, resHeaders: sanitizeHeaders(headersOf(response)) };
}

/**
 * A handler that runs in the context of the request it is called for. It gives
 * back the very thing the app's does: both servers look at whether that is a
 * promise, and Bun sends a file or a text faster than what is read of it here.
 *
 * Deno tells when a response is out. Bun doesn't, so there a request is over
 * once it has been answered.
 */
function inContext(handler: Handler): Handler {
  return function (this: unknown, request, ...rest) {
    let seen: Arrival | undefined;
    const arrival = () => (seen ??= { method: request.method, url: withoutCredentials(request.url), headers: headersOf(request) });
    let ending: () => Ending = () => ({ phase: 'end' });
    const inbound = newInbound(arrival, () => ending());
    inbound.request = request;
    const failed = (err: unknown) => {
      ending = () => ({ phase: 'error', error: errorText(err) });
      inbound.close();
    };
    const answered = (response: unknown) => {
      // For calls that come after the response, when Deno has forgotten the request.
      arrival();
      ending = () => endingWith(response as Response | undefined);
      const sent: Promise<void> | undefined = deno && rest[0]?.completed;
      if (sent) sent.then(inbound.close, failed);
      else inbound.close();
    };
    let result: unknown;
    try {
      result = runInbound(inbound, () => toSend(handler.call(this, request, ...rest)));
    } catch (err) {
      failed(err);
      throw err;
    }
    if (result instanceof Promise) result.then(answered, failed);
    else answered(result);
    return result;
  };
}

/** A route of Bun's: a handler, some by their methods, or an answer that is always the same. */
function routeInContext(route: unknown): unknown {
  if (typeof route === 'function') return inContext(route as Handler);
  if (!route || Object.getPrototypeOf(route) !== Object.prototype) return route;
  return Object.fromEntries(
    Object.entries(route).map(([method, handler]) => [method, typeof handler === 'function' ? inContext(handler) : handler])
  );
}

/**
 * Call `use` while the handlers in there are ours. A copy wouldn't do: the
 * options can be an instance of a class, such as the app of a framework.
 */
function withHandlers<T>(options: unknown, use: (options: unknown) => T): T {
  if (!options || typeof options !== 'object') return use(options);
  const given = options as Options;
  const ours: Options = {};
  for (const name of ['fetch', 'handler']) if (typeof given[name] === 'function') ours[name] = inContext(given[name] as Handler);
  const { routes } = given;
  // The app of a framework can have a list of that name, which Bun passes over.
  if (routes && typeof routes === 'object' && !Array.isArray(routes)) {
    ours.routes = Object.fromEntries(Object.entries(routes).map(([path, route]) => [path, routeInContext(route)]));
  }
  if (Object.isFrozen(given)) return use({ ...given, ...ours });
  const before = Object.keys(ours).map((name) => [name, Object.getOwnPropertyDescriptor(given, name)] as const);
  try {
    for (const [name, value] of Object.entries(ours)) {
      Object.defineProperty(given, name, { value, configurable: true, enumerable: true, writable: true });
    }
    return use(given);
  } finally {
    for (const [name, property] of before) {
      if (property) Object.defineProperty(given, name, property);
      else delete given[name];
    }
  }
}

/** With `--hot` Bun gives back the server that is running already. */
const known = new WeakSet<object>();

function bunServe(original: Serve): Serve {
  return function serve(this: unknown, options, ...rest) {
    const server = withHandlers(options, (ours) => original.call(this, ours, ...rest));
    reportPort(server.port);
    if (!known.has(server)) {
      known.add(server);
      const { reload } = server;
      server.reload = (next: unknown) => withHandlers(next, (ours) => reload.call(server, ours));
    }
    return server;
  };
}

function denoServe(original: Serve): Serve {
  return function serve(this: unknown, ...args) {
    const ours = args.map((arg) => (typeof arg === 'function' ? inContext(arg) : arg));
    const server = withHandlers(ours[0], (first) => original.call(this, first, ...ours.slice(1)));
    reportPort(server.addr?.port);
    return server;
  };
}

export function patchServe(): void {
  if (bun?.serve) bun.serve = bunServe(bun.serve);
  if (deno?.serve) deno.serve = denoServe(deno.serve);
}
