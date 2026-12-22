/**
 * Calls that Next.js answers without sending them. It puts a fetch of its own
 * over ours, which looks into its cache, gives equal calls of one render the
 * same response, and asks ours only for the rest. This is one more layer, on
 * top of that one: it sees every call the app makes, and records those that
 * never got to ours.
 *
 * It also takes the stack of all of them. Ours is asked only after Next.js
 * has waited for its cache, when the app's lines are no longer on it.
 */
import type { NetbridgeEvent } from '../protocol';
import { callSite } from './callsite';
import { now } from './clock';
import { type CallAbove, currentParent, newCallAbove, runAbove, wentOut } from './context';
import { type Fetch, describe, record } from './fetch';
import { isOwnTraffic, withoutCredentials } from './shared';

/** What Next.js keeps about each fetch of a render, for its log. */
interface FetchMetric {
  url: string;
  cacheStatus?: string;
  cacheReason?: string;
}

/** The fetch of Next.js, and what it hangs on it. */
type NextFetch = Fetch & {
  __nextPatched?: boolean;
  __nextGetStaticStore?(): { getStore?(): { fetchMetrics?: FetchMetric[] } | undefined } | undefined;
};

function metricsOf(next: NextFetch): FetchMetric[] {
  return next.__nextGetStaticStore?.()?.getStore?.()?.fetchMetrics ?? [];
}

/** How it notes a call that asked for `force-cache`. */
const FOREVER = /^revalidate: (?:false|4294967294)$/;

type NextOptions = RequestInit & { next?: { revalidate?: number | false } };

/** How Next.js came by the answer, from the last note it has on this url. */
function originOf(url: string, init: NextOptions | undefined, next: NextFetch): Pick<NetbridgeEvent, 'cache' | 'cacheReason'> {
  const metric = [...metricsOf(next)].reverse().find((m) => m.url === withoutCredentials(url));
  if (!metric) {
    // `next start` takes no notes.
    const cacheable = init?.cache === 'force-cache' || (init?.next && init.next.revalidate !== 0);
    return { cache: !cacheable && wentOut(url) ? 'shared' : 'hit' };
  }
  switch (metric.cacheStatus) {
    // Nothing in the cache: this was given the response to an equal call.
    case 'skip':
    case 'miss':
      return { cache: 'shared' };
    case 'hmr':
      return { cache: 'hit', cacheReason: 'hot reload (serverComponentsHmrCache)' };
    default:
      return { cache: 'hit', cacheReason: metric.cacheReason?.replace(FOREVER, 'force-cache') };
  }
}

/** Record a call by the response Next.js had for it. Resolves to the response for the app. */
function recordCached(
  next: NextFetch,
  { url, stack }: CallAbove,
  [input, init]: Parameters<Fetch>,
  response: Response,
  start: number
): Response | Promise<Response> {
  try {
    const { method, headers, signal } = (input ?? {}) as Partial<Request>;
    // Without the body of a Request, which has been used up.
    const call = describe(next, { url, method, headers, signal } as Request, init);
    if (!call) return response;
    const facts = { source: 'cache' as const, parentId: currentParent(), stack: stack(), ...originOf(url, init, next) };
    return record(call, Promise.resolve(response), start, facts, []);
  } catch {
    return response;
  }
}

function hrefOf(input: unknown): string {
  let url = '';
  try {
    url = String((input as Partial<Request> | undefined)?.url ?? input);
    return new URL(url).href;
  } catch {
    return url; // for ours to turn down
  }
}

function layerOver(next: NextFetch): Fetch {
  return new Proxy(next, {
    apply(target, self, args: Parameters<Fetch>) {
      const pass = () => Reflect.apply(target, self, args) as Promise<Response>;
      const url = hrefOf(args[0]);
      if (isOwnTraffic(url)) return pass();
      const call = newCallAbove(url, callSite());
      const start = now();
      const answer = runAbove(call, pass);
      return answer.then((response) =>
        call.answered || !/^https?:/.test(url) ? response : recordCached(next, call, args, response, start)
      );
    },
  });
}

/** Put the layer on, for as long as the global fetch is the one of Next.js. */
export function watchNextFetch(): void {
  let current = globalThis.fetch as NextFetch;
  const layers = new WeakMap<Fetch, Fetch>();
  const covered = new WeakMap<Fetch, Fetch>();
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    enumerable: true,
    get() {
      // Asked every time: Next.js 13 and 14 mark their fetch once it is in place.
      if (typeof current !== 'function' || !current.__nextPatched) return current;
      let layer = layers.get(current);
      if (!layer) {
        layer = layerOver(current);
        layers.set(current, layer);
        covered.set(layer, current);
      }
      return layer;
    },
    set(value: Fetch) {
      current = covered.get(value) ?? value;
    },
  });
}
