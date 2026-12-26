/**
 * The source maps of the modules that Vite runs. It evaluates each with the
 * constructor of async functions, and the map is in a comment at the end of
 * the code. Node reads those only under --enable-source-maps, which Vite turns
 * on from version 8 on. Before that nobody else has the map by the time a call
 * is made: so this keeps the code, by the name it gives itself.
 */
import * as fs from 'fs';
import * as path from 'path';

/** One version of a module: the code as V8 has it, and later the hash that V8 has for it. */
interface Version {
  args: string[];
  hash?: string;
}

/** Old ones can still run, in a timer for example. */
const MAX_VERSIONS = 3;
const MAX_CODE = 8 * 1024 * 1024;
const NAME = '\n//# sourceURL=';
const MAP = /\n\/\/# sourceMappingURL=data:application\/json;(?:charset=[\w-]+;)?base64,([\w+/=]+)\s*$/;

const modules = new Map<string, Version[]>();

function keep(args: unknown[]): void {
  const code = args[args.length - 1];
  if (typeof code !== 'string' || code.length > MAX_CODE || (process as { sourceMapsEnabled?: boolean }).sourceMapsEnabled) return;
  const at = code.lastIndexOf(NAME);
  if (at < 0 || !MAP.test(code.slice(at))) return;
  const name = code.slice(at + NAME.length, code.indexOf('\n', at + 1));
  if (name.includes('/node_modules/')) return;
  const versions = modules.get(name) ?? [];
  versions.unshift({ args: args.map(String) });
  versions.length = Math.min(versions.length, MAX_VERSIONS);
  modules.set(name, versions);
}

/** The module that goes by this name and has this hash. */
export function evaluated(name: string, hash: string): Version | undefined {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require('crypto') as typeof import('crypto');
  return modules.get(name)?.find((one) => {
    // What V8 makes of the arguments, by the standard.
    one.hash ??= createHash('sha256').update(`(async function anonymous(${one.args.slice(0, -1).join(',')}\n) {\n${one.args[one.args.length - 1]}\n})`).digest('hex');
    return one.hash === hash;
  });
}

/** The JSON of its map. */
export function mapIn({ args }: Version): string {
  return Buffer.from(MAP.exec(args[args.length - 1])![1], 'base64').toString();
}

function hasVite(): boolean {
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules', 'vite'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

/** Looks on while async functions are made of text. Only where Vite is installed, as nothing else needs it. */
export function watchEvaluated(): void {
  if (!hasVite()) return;
  const prototype = Object.getPrototypeOf(async () => {});
  const original = prototype.constructor;
  const look = (args: unknown[]) => {
    try {
      keep(args);
    } catch {
      /* the call then has no line */
    }
  };
  const watched: typeof original = new Proxy(original, {
    construct(target, args, newTarget) {
      look(args);
      return Reflect.construct(target, args, newTarget === watched ? target : newTarget);
    },
    apply(target, self, args) {
      look(args);
      return Reflect.apply(target, self, args);
    },
  });
  Object.defineProperty(prototype, 'constructor', { value: watched, configurable: true });
}
