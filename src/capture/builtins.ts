/**
 * Changes to modules of Node, made at the moment the app loads one. Loading
 * http, https and http2 takes a good part of what Node itself needs to start,
 * and most of the processes that a command starts (npm, tsc, eslint) never do.
 *
 * Node keeps a list of the modules that it has loaded. A new one gets into it
 * once it is complete, and before who asked for it has it, by `import` as by
 * require(). An array that is given a place it doesn't have yet asks its
 * prototype first: so for as long as there is a module to wait for, one of ours
 * is in between, which does with it what happens without.
 *
 * Bun and Deno have no such list. There, and where it works in another way, a
 * module is loaded and changed right here.
 */
import * as nodeModule from 'module';

const { _load } = nodeModule as unknown as { _load(name: string): any };
const { moduleLoadList: list, getBuiltinModule: load = (name: string) => _load(`node:${name}`) } =
  process as { moduleLoadList?: string[]; getBuiltinModule?: (name: string) => any };

const ENTRY = 'NativeModule ';

/** Whether a module gets into the list when it has been loaded, and not before: then it comes after what it needs itself. */
function tellsWhenLoaded(): boolean {
  if (!Array.isArray(list)) return false;
  // `net` is needed here anyway. A process with a channel to its parent has it already.
  const name = ['net', 'tty'].find((one) => !list.includes(ENTRY + one));
  if (!name) return false;
  const before = list.length;
  load(name);
  return list.length > before + 1 && list[list.length - 1] === ENTRY + name;
}

const isTold = tellsWhenLoaded();

/** What to do for an entry in the list. */
const waiting = new Map<unknown, (() => void)[]>();

/** Look on while the list gets new entries, for as long as one of them is waited for. */
function watch(entries: string[]): void {
  const between = new Proxy(Object.create(Array.prototype), {
    set(_, place, value, target) {
      const isDone = Reflect.defineProperty(target, place, { value, writable: true, enumerable: true, configurable: true });
      const changes = target === entries ? waiting.get(value) : undefined;
      if (changes) {
        waiting.delete(value);
        if (waiting.size === 0) Object.setPrototypeOf(entries, Array.prototype);
        for (const change of changes) change();
      }
      return isDone;
    },
  });
  Object.setPrototypeOf(entries, between);
}

function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    /* one that this Node was built without */
  }
}

/**
 * Have `change` at a module of Node before the app has it. It can't load
 * another one: Node is about to set the length that its list has with this one.
 */
export function whenLoaded<T>(name: string, change: (module: T) => void): void {
  const entry = ENTRY + name;
  if (!isTold || list!.includes(entry)) {
    quietly(() => change(require(name)));
    return;
  }
  if (waiting.size === 0) watch(list!);
  const changes = waiting.get(entry) ?? [];
  waiting.set(entry, changes);
  // By none of what the app may have put over require() by then.
  changes.push(() => quietly(() => change(load(name))));
}
