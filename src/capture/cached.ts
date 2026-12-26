/**
 * Calls that Next.js answers without sending them. It puts a fetch of its own
 * over ours, which looks into its cache, gives equal calls of one render the
 * same response, and asks the fetch below it only for the rest. Here it gets
 * a layer on either side:
 *
 * - The upper one sees every call of the app. It takes the stack, which has
 *   lost the app's lines once Next.js has waited for its cache, and records
 *   the calls that Next.js had the answer to.
 * - The lower one sees the calls that Next.js passes on. Not all of them get
 *   to ours: MSW and others put a fetch of their own in between, and answer
 *   some by themselves.
 *
 * Both go on in the moment Next.js puts its fetch in place. At any other time
 * global fetch is the plain property that it always was: MSW, nock and test
 * runners define it anew, which works out differently for one with a getter.
 */
import type { NetbridgeEvent } from '../protocol';
import { callSite } from './callsite';
import { now } from './clock';
import { type CallAbove, callsAbove, cameBack, currentParent, newCallAbove, runAbove } from './context';
import { type Fetch, describe, record } from './fetch';
import { isOwnTraffic, withoutCredentials } from './shared';

type Args = Parameters<Fetch>;

/** What Next.js notes about a fetch, for the log of its dev server. */
interface Note {
  url: string;
  start: number;
  cacheStatus?: string;
  cacheReason?: string;
}

/** What Next.js keeps for one render, or one run of a route handler. */
interface Work {
  fetchMetrics?: Note[];
  incrementalCache?: object;
}

/** The fetch of Next.js, and what it hangs on it. */
type NextFetch = Fetch & {
  __nextPatched?: boolean;
  __nextGetStaticStore?(): { getStore?(): Work | undefined } | undefined;
};

// ---------------------------------------------------------------------------
// Where an answer came from
// ---------------------------------------------------------------------------

/** The clock that Next.js 13 and 14 go by in their notes, in whole milliseconds, and the exact one of later versions. */
const clocks = () => {
  // Asked for here: only apps on Next.js need it, and it takes a while to load.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { performance } = require('perf_hooks') as typeof import('perf_hooks');
  return [now(), performance.timeOrigin + performance.now()];
};

type Times = ReturnType<typeof clocks>;

/**
 * The note on the call that was made between two looks at the clocks. The
 * ones of `next start` take none. Up to version 14 it may be on another call
 * to the same url, made in the same millisecond.
 */
function noteOn(url: string, work: Work | undefined, before: Times, after: Times): Note | undefined {
  const isIt = ({ url: noted, start }: Note) => {
    const clock = Number.isInteger(start) ? 0 : 1;
    return noted === withoutCredentials(url) && before[clock] <= start && start <= after[clock];
  };
  return [...(work?.fetchMetrics ?? [])].reverse().find(isIt);
}

/** Why the options of a call have Next.js keep the answer. `false` when they say not to, undefined for nothing on it. */
function reasonToKeep([input, init]: Args): string | false | undefined {
  const { next, ...given } = (init ?? {}) as RequestInit & { next?: { revalidate?: number | false } };
  const cache = given.cache ?? (input as Partial<Request>)?.cache;
  const seconds = next?.revalidate;
  if (typeof seconds === 'number' && seconds > 0) return `revalidate: ${seconds}`;
  if (seconds === false || cache === 'force-cache') return 'force-cache';
  return seconds === 0 || cache === 'no-store' ? false : undefined;
}

/** How Next.js notes that. */
const FOREVER = /^revalidate: (?:false|4294967294)$/;

/** For each render its calls, equal ones together: Next.js may give all of them the response to one. */
const renders = new WeakMap<object, Map<string, Set<CallAbove>>>();
/** Different calls to remember of one: a route handler can go on forever. */
const MAX_CALLS = 1000;
/** Headers that are another one for each call. Next.js doesn't go by them either. */
const TRACE = /^trace(?:parent|state)$/;

/** The equal calls that this one belongs to: those that are under way, and the last that was sent. */
function equalCalls(url: string, work: Work | undefined, [input, init]: Args): Set<CallAbove> {
  const from = (input ?? {}) as Partial<Request>;
  const method = String(init?.method ?? from.method ?? 'GET').toUpperCase();
  if (!work || (method !== 'GET' && method !== 'HEAD')) return new Set();
  // Up to version 14 unstable_cache() runs in a copy of what there is for the render. Its cache is still the same.
  const render = work.incrementalCache ?? work;
  let calls = renders.get(render);
  if (!calls) renders.set(render, (calls = new Map()));
  const headers = [...new Headers(init?.headers ?? from.headers)].filter(([name]) => !TRACE.test(name));
  const key = [method, url, ...headers].join('\n');
  const equal = calls.get(key) ?? new Set();
  // The ones not asked for in a while are the first to go.
  calls.delete(key);
  calls.set(key, equal);
  if (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value!);
  return equal;
}

type Origin = Pick<NetbridgeEvent, 'cache' | 'cacheReason'>;

/**
 * Whether Next.js made a response from what is in its cache. The url of such a
 * one is there for good, and it has no status text. Up to version 14 the same
 * goes for an answer that has just been put into the cache.
 */
function isFromCache(response: Response): boolean {
  return Object.getOwnPropertyDescriptor(response, 'url')?.configurable === false && !response.statusText;
}

/**
 * Where Next.js had the answer from, or the error if there is no response.
 * `equal` are the calls it may have been given to as well. Undefined if it
 * wasn't Next.js that answered.
 */
function originOf(call: CallAbove, equal: Set<CallAbove>, args: Args, note?: Note, response?: Response): Origin | undefined {
  if (call.recorded) return undefined;
  const others = [...equal].filter((other) => other !== call);
  if (!response) return others.some((other) => other.recorded && other.error === call.error) ? { cache: 'shared' } : undefined;
  const listed = others.find((other) => other.recorded);
  const reason = reasonToKeep(args);
  const noted = note?.cacheStatus === 'hit' ? note.cacheReason?.replace(FOREVER, 'force-cache') : undefined;
  const hit: Origin = { cache: 'hit', cacheReason: reason || noted };
  if (!call.passed) {
    if (note?.cacheStatus === 'hmr') return { cache: 'hit', cacheReason: 'hot reload (serverComponentsHmrCache)' };
    // Since version 15 the note is sure to be on this call, and it knows what the page has set for all of them.
    if (note?.cacheStatus === 'hit' && !old) return { cache: 'hit', cacheReason: noted };
    // The answer to an equal call looks the same when it came without a status
    // text, from a server that sends none or from a mock.
    const isGiven = others.some((other) => other.passed && (reason === false || !other.recorded));
    if (isFromCache(response) && (reason || !isGiven)) return hit;
  }
  // One that wasn't sent itself had it from the cache.
  if (listed) return listed.passed ? { cache: 'shared' } : hit;
  // The first versions of 13.4 leave nothing to tell an answer from the cache by.
  return old && !call.passed && !others.some((other) => other.passed) ? hit : undefined;
}

// ---------------------------------------------------------------------------
// The layers
// ---------------------------------------------------------------------------

function hrefOf(input: unknown): string {
  let url = '';
  try {
    url = String((input as Partial<Request> | undefined)?.url ?? input);
    return new URL(url).href;
  } catch {
    return url; // for ours to turn down
  }
}

/** Record a call by what Next.js had for it. Comes to the same as `answer`. */
async function recordCached(
  next: Fetch,
  { url, stack }: CallAbove,
  args: Args,
  answer: Promise<Response>,
  start: number,
  origin: Origin
): Promise<Response> {
  try {
    const { method, headers } = (args[0] ?? {}) as Partial<Request>;
    // Without the body of a Request, which has been used up. And without the
    // signal: this response is complete, and an abort has no effect on it.
    const call = describe(next, { url, method, headers } as Request, { ...args[1], signal: undefined });
    if (!call) return answer;
    const facts = { source: 'cache' as const, parentId: currentParent(), stack: stack(), ...origin };
    return await record(call, answer, start, facts);
  } catch {
    return answer;
  }
}

const layers = new WeakSet<Fetch>();

/** The layer on top of the fetch of Next.js. */
function layerOver(next: NextFetch): Fetch {
  const layer: Fetch = new Proxy(next, {
    apply(target, self, args: Args) {
      const pass = () => Reflect.apply(target, self, args) as Promise<Response>;
      const url = hrefOf(args[0]);
      if (isOwnTraffic(url)) return pass();
      const call = newCallAbove(url, callSite());
      let work: Work | undefined;
      let equal = new Set<CallAbove>();
      try {
        work = next.__nextGetStaticStore?.()?.getStore?.();
        equal = equalCalls(url, work, args);
      } catch {
        /* headers that make no sense, for ours to turn down */
      }
      equal.add(call);
      const before = clocks();
      const answer = runAbove(call, pass);
      const after = clocks();

      /** Put the call into the list if it was Next.js that answered. */
      const conclude = (response?: Response): Promise<Response> | undefined => {
        let origin: Origin | undefined;
        try {
          if (/^https?:/.test(url)) origin = originOf(call, equal, args, noteOn(url, work, before, after), response);
        } catch {
          /* a version of Next.js that takes other notes */
        }
        equal.delete(call);
        if (!origin) {
          if (call.passed || call.recorded) keepLast(call, equal);
          return undefined;
        }
        // There is one above when something wraps this layer and gets another.
        for (const outer of callsAbove(url)) outer.recorded = true;
        return recordCached(next, call, args, answer, before[0], origin);
      };
      return answer.then(
        (response) => conclude(response) ?? response,
        (error) => {
          call.error = error;
          const recorded = conclude();
          if (recorded) return recorded;
          throw error;
        }
      );
    },
  });
  layers.add(layer);
  return layer;
}

/** Of equal calls that were sent the last is enough to know what a later one was given. */
function keepLast(call: CallAbove, equal: Set<CallAbove>): void {
  for (const other of equal) if (other.passed || other.recorded) equal.delete(other);
  equal.add(call);
}

/** The layer below it. */
function layerUnder(below: Fetch): Fetch {
  return new Proxy(below, {
    apply(target, self, args: Args) {
      const calls = callsAbove(hrefOf(args[0]));
      const answer = Reflect.apply(target, self, args) as Promise<Response>;
      if (typeof answer?.then !== 'function') return answer;
      return answer.then(
        (response) => {
          cameBack(calls, false);
          return response;
        },
        (error) => {
          cameBack(calls, false, error);
          throw error;
        }
      );
    },
  });
}

// ---------------------------------------------------------------------------
// Putting them on
// ---------------------------------------------------------------------------

/** What Next.js marks its fetch with. */
const MARK = '__nextPatched';
/** Whether that is where it looks: up to version 14. */
let old = false;

/** Set while the fetch of Next.js is about to be put in place. */
let expected: object | undefined;

/**
 * Next.js looks whether its fetch is in place. If it isn't, all the rest
 * happens at once: it takes the one that is there, and assigns its own.
 */
function expectFetch(): void {
  if (expected) return;
  const property = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  if (typeof property?.value !== 'function' || !property.writable || !property.configurable) return;
  const { value: found, ...kind } = property;
  const state = (expected = {});
  const put = (value: unknown) => {
    expected = undefined;
    Object.defineProperty(globalThis, 'fetch', { ...kind, value });
  };
  const under = layerUnder(found);
  const set = (value: unknown) => {
    put(value);
    takeFetch();
  };
  const { configurable, enumerable } = kind;
  Object.defineProperty(globalThis, 'fetch', { configurable, enumerable, get: () => under, set });
  void Promise.resolve().then(() => {
    if (expected !== state) return;
    expected = undefined;
    const left = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    if (left?.set === set) put(found);
    // Defined anew over the one with a setter, which makes it read-only.
    else if (left?.configurable && left.writable === false) put(left.value);
  });
}

/** Watch a property of the global object that Next.js looks at first: it goes on only if there is nothing in it. */
function watchGlobal(key: PropertyKey, value?: unknown): void {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    enumerable: value !== undefined,
    get() {
      if (!value) expectFetch();
      return value;
    },
    // Like any property from then on. A hot reload may empty it again.
    set: (given) => watchGlobal(key, given),
  });
}

/** Watch a fetch for the mark: for who looks for it, and for Next.js up to 14.1, which leaves it last of all. */
function watchMark(on: Fetch): void {
  Object.defineProperty(on, MARK, {
    configurable: true,
    get: () => void expectFetch(),
    set(value) {
      Object.defineProperty(on, MARK, { value, configurable: true, enumerable: true, writable: true });
      takeFetch();
    },
  });
}

const COPIED = Symbol('netbridge');

/** Watch a fetch for someone who copies all that is on it, to put another in its place. */
function watchCopies(of: Fetch): void {
  const get = () => void Promise.resolve().then(takeFetch);
  Object.defineProperty(of, COPIED, { configurable: true, enumerable: true, get, set() {} });
}

/** Look at what is global fetch by now. The one of Next.js gets the upper layer, any other one is watched. */
function takeFetch(): void {
  const current = globalThis.fetch;
  if (typeof current !== 'function' || layers.has(current)) return;
  try {
    // Not read, as that is what is watched.
    const mark = Object.getOwnPropertyDescriptor(current, MARK);
    if (old && !mark?.get) watchCopies(current);
    if (mark?.value) globalThis.fetch = layerOver(current);
    else if (old && !mark?.get) watchMark(current);
  } catch {
    /* frozen by the app */
  }
}

/** Up to version 14 the dev server puts the first fetch back for each page. */
export function lookAtFetch(): void {
  if (old) takeFetch();
}

/**
 * Have the layers go on when Next.js puts its fetch in place. `version` is the
 * major one, the lowest if the project has several.
 *
 * Next.js leaves a mark when it has done so, and looks for it first. Since
 * version 15 that is on the global object. Before, it is on the fetch it puts
 * there. So whatever is global fetch by then has to be watched: ours, one of a
 * library that was put over it, or the one of React. Those versions come with
 * a React that wraps fetch when it is loaded, before Next.js does or after,
 * and copies all that is on it.
 */
export function watchNextFetch(version: number): void {
  watchGlobal(Symbol.for('next-patch'));
  if (version >= 15) return;
  old = true;
  watchGlobal('_nextOriginalFetch'); // 13.4 to 14.1 look here before
  takeFetch();
}
