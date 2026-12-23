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
import { performance } from 'perf_hooks';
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
}

/** The fetch of Next.js, and what it hangs on it. */
type NextFetch = Fetch & {
  __nextPatched?: boolean;
  __nextGetStaticStore?(): { getStore?(): Work | undefined } | undefined;
};

// ---------------------------------------------------------------------------
// Where an answer came from
// ---------------------------------------------------------------------------

/** The clock that Next.js 13 and 14 go by in their notes, and the one of later versions. */
const clocks = () => [now(), performance.timeOrigin + performance.now()];

type Times = ReturnType<typeof clocks>;

/** The note on the call that was made between two looks at the clocks. The ones of `next start` take none. */
function noteOn(url: string, work: Work | undefined, before: Times, after: Times): Note | undefined {
  const isIt = ({ url: noted, start }: Note) =>
    noted === withoutCredentials(url) && before.some((from, clock) => from <= start && start <= after[clock]);
  return [...(work?.fetchMetrics ?? [])].reverse().find(isIt);
}

/** Why the options of a call have Next.js keep the answer; undefined when they don't say so. */
function reasonToKeep([input, init]: Args): string | undefined {
  const { cache, next } = (init ?? {}) as RequestInit & { next?: { revalidate?: number | false } };
  const seconds = next?.revalidate;
  if (typeof seconds === 'number') return seconds > 0 ? `revalidate: ${seconds}` : undefined;
  const forever = seconds === false || (cache ?? (input as Partial<Request>)?.cache) === 'force-cache';
  return forever ? 'force-cache' : undefined;
}

/** How Next.js notes that. */
const FOREVER = /^revalidate: (?:false|4294967294)$/;

/** For each render its calls, equal ones together: Next.js may give all of them the response to one. */
const renders = new WeakMap<Work, Map<string, Set<CallAbove>>>();
/** Different calls to remember of one: a route handler can go on forever. */
const MAX_CALLS = 1000;

/** The equal calls that this one belongs to. */
function equalCalls(url: string, work: Work | undefined, [input, init]: Args): Set<CallAbove> {
  const from = (input ?? {}) as Partial<Request>;
  const method = String(init?.method ?? from.method ?? 'GET').toUpperCase();
  if (!work || (method !== 'GET' && method !== 'HEAD')) return new Set();
  let calls = renders.get(work);
  if (!calls) renders.set(work, (calls = new Map()));
  const key = [method, url, ...new Headers(init?.headers ?? from.headers)].join('\n');
  const equal = calls.get(key) ?? new Set();
  if (calls.size >= MAX_CALLS) calls.clear();
  calls.set(key, equal);
  return equal;
}

type Origin = Pick<NetbridgeEvent, 'cache' | 'cacheReason'>;

/**
 * Where Next.js had the answer from, `twins` being the equal calls it may have
 * been given to first. Undefined if it wasn't Next.js that answered.
 */
function originOf(call: CallAbove, twins: CallAbove[], note: Note | undefined, args: Args): Origin | undefined {
  if (call.recorded) return undefined;
  if (!call.passed && note?.cacheStatus === 'hmr') {
    return { cache: 'hit', cacheReason: 'hot reload (serverComponentsHmrCache)' };
  }
  if (!call.passed && note?.cacheStatus === 'hit') {
    return { cache: 'hit', cacheReason: note.cacheReason?.replace(FOREVER, 'force-cache') };
  }
  const sent = twins.filter((twin) => twin.passed);
  if (sent.length > 0) return sent.some((twin) => twin.recorded) ? { cache: 'shared' } : undefined;
  return call.passed || note ? undefined : { cache: 'hit', cacheReason: reasonToKeep(args) };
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

/** Record a call by the response that Next.js had for it. Resolves to the response for the app. */
async function recordCached(next: Fetch, { url, stack }: CallAbove, args: Args, response: Response, start: number, origin: Origin) {
  try {
    const { method, headers } = (args[0] ?? {}) as Partial<Request>;
    // Without the body of a Request, which has been used up. And without the
    // signal: this response is complete, and an abort has no effect on it.
    const call = describe(next, { url, method, headers } as Request, { ...args[1], signal: undefined });
    if (!call) return response;
    const facts = { source: 'cache' as const, parentId: currentParent(), stack: stack(), ...origin };
    return await record(call, Promise.resolve(response), start, facts, []);
  } catch {
    return response;
  }
}

const layers = new WeakSet<Fetch>();

/** The layer on top of the fetch of Next.js. */
function layerOver(next: NextFetch): Fetch {
  const layer: Fetch = new Proxy(next, {
    // Asked for by who copies what is on it.
    ownKeys(target) {
      if (old) expectFetch(false);
      return Reflect.ownKeys(target);
    },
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
      const twins = [...equal];
      // The answer to the others is in the cache by now, where this one is looked up first.
      const unkept = twins.filter((twin) => !twin.kept);
      equal.add(call);
      const before = clocks();
      const answer = runAbove(call, pass);
      const after = clocks();

      const conclude = (response: Response): Origin | undefined => {
        const note = noteOn(url, work, before, after);
        const origin = originOf(call, note ? twins : unkept, note, args);
        call.kept = origin?.cache === 'hit' || (response.status === 200 && reasonToKeep(args) !== undefined);
        if (!call.passed) equal.delete(call);
        // One that was sent is enough to know of.
        else for (const twin of twins) if (twin.passed) equal.delete(twin);
        // There is one above when something wraps this layer and gets another.
        if (origin) for (const outer of callsAbove(url)) outer.recorded = true;
        return origin;
      };
      return answer.then(
        (response) => {
          let origin: Origin | undefined;
          try {
            origin = /^https?:/.test(url) ? conclude(response) : undefined;
          } catch {
            /* a version of Next.js that takes other notes */
          }
          return origin ? recordCached(next, call, args, response, before[0], origin) : response;
        },
        (err) => {
          equal.delete(call);
          throw err;
        }
      );
    },
  });
  layers.add(layer);
  return layer;
}

/** The layer below it. */
function layerUnder(below: Fetch): Fetch {
  return new Proxy(below, {
    apply(target, self, args: Args) {
      const calls = callsAbove(hrefOf(args[0]));
      const answer = Reflect.apply(target, self, args) as Promise<Response>;
      return typeof answer?.finally === 'function' ? answer.finally(() => cameBack(calls, false)) : answer;
    },
  });
}

// ---------------------------------------------------------------------------
// Putting them on
// ---------------------------------------------------------------------------

/** Set while another fetch is about to be put in place. */
let expected: { byNext: boolean } | undefined;

/**
 * Catch the fetch that is put in place next. All of that happens at once: who
 * looks at what is there, whether that is Next.js or someone who copies it,
 * goes on to assign its own.
 */
function expectFetch(byNext: boolean): void {
  if (expected) {
    expected.byNext ||= byNext;
    return;
  }
  const property = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  if (typeof property?.value !== 'function' || !property.writable || !property.configurable) return;
  const { value: found, ...kind } = property;
  const state = (expected = { byNext });
  const put = (value: unknown) => {
    expected = undefined;
    Object.defineProperty(globalThis, 'fetch', { ...kind, value });
  };
  const under = layerUnder(found);
  const set = (value: NextFetch) => {
    // A copy of one that is watched has the mark as well, with nothing in it.
    const isNext = typeof value === 'function' && (value.__nextPatched ?? (state.byNext && !Object.hasOwn(value, MARK)));
    put(isNext ? layerOver(value) : value);
    lookAtFetch();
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

/** Watch a property that Next.js looks at right before: it goes on only if there is nothing in it. */
function watch(on: object, key: PropertyKey, enumerable: boolean, value?: unknown): void {
  Object.defineProperty(on, key, {
    configurable: true,
    enumerable,
    get() {
      if (!value) expectFetch(true);
      return value;
    },
    // Like any property from then on. A hot reload may empty it again.
    set: (given) => watch(on, key, true, given),
  });
}

/** What Next.js marks its fetch with. */
const MARK = '__nextPatched';
/** Whether that is where it looks: up to version 14. */
let old = false;
let lookedAt: unknown;

/** Up to version 14, have what is global fetch by now watched, if that isn't ours anymore. */
export function lookAtFetch(): void {
  const current = old ? globalThis.fetch : undefined;
  if (typeof current !== 'function' || current === lookedAt || layers.has(current)) return;
  lookedAt = current;
  try {
    // Not read, as that is what is watched.
    const mark = Object.getOwnPropertyDescriptor(current, MARK);
    if (mark?.value) globalThis.fetch = layerOver(current);
    else if (!mark?.get) watch(current, MARK, true);
  } catch {
    /* frozen by the app */
  }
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
  watch(globalThis, Symbol.for('next-patch'), false);
  if (version >= 15) return;
  old = true;
  watch(globalThis, '_nextOriginalFetch', false); // 13.4 to 14.1 look here before
  lookAtFetch();
}
