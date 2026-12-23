/**
 * Keeps netbridge in what this process starts. Node loads it by an option in
 * NODE_OPTIONS, so a script that gives the variable a value of its own leaves
 * it out: `NODE_OPTIONS=--inspect next dev`. What runs such a script is mostly
 * on Node itself (npm, pnpm, Yarn, cross-env). netbridge is in there, and adds
 * its option to the new value.
 */
import * as childProcess from 'child_process';
import { win32 } from 'path';
import { isPreload } from './handover';
import { quoteNodeOption, takeRequires } from './quote';

/** What ChildProcess.spawn() gets: Node has worked out the shell and the variables by then. */
interface Start {
  file: string;
  args?: string[];
  /** `NAME=value` each. */
  envPairs?: string[];
  windowsVerbatimArguments?: boolean;
}

/** A comment or word of a shell script, or a sign that ends a command. */
const WORD = /#[^\n]*|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|()'"\\])+|[;&|()\n]/gs;
const ENDS_COMMAND = /^[;&|()\n]$/;
/** What a command may have in front of it. */
const BEFORE_COMMAND = /^(?:\w+=|(?:env|exec|export|command|time|if|elif|then|else|while|until|do|!|\{)$)/;
/** NODE_OPTIONS with a value that isn't empty. */
const OWN_VALUE = /^NODE_OPTIONS=(?!(?:'\s*'|"\s*")?$)/;
/** The same for cmd.exe, which takes quotes around the name and the value too. */
const CMD_OWN_VALUE = /(?<=(?:^|[&|("@])\s*)set\s+"?NODE_OPTIONS=(?=[^\s&|"])/gi;
/**
 * What makes a script one to leave alone. If it reads the variable, it works
 * with what it finds in there. Behind `<<` is text, which can look like a
 * command. And a netbridge inside of this one has put in its own path already,
 * which has the settings in it, see handover.ts.
 */
const HANDS_OFF = /[$%!{]NODE_OPTIONS\b|<<|[\\/]eyJ[\w-]+[\\/]+\.\.[\\/]+preload\.js/i;

/**
 * `script` with `option` in each value that it gives to NODE_OPTIONS. It goes
 * to the front of the value: where that ends would be harder to say.
 */
export function keepInScript(script: string, option: string, shell: 'sh' | 'cmd'): string {
  if (HANDS_OFF.test(script)) return script;
  if (shell === 'cmd') {
    // Quotes don't nest there: with some around the value, these signs in our path would be outside of any.
    return /[&|<>^%]/.test(option) ? script : script.replace(CMD_OWN_VALUE, (set) => `${set}${option} `);
  }
  const quoted = `'${option.replace(/'/g, `'\\''`)} '`;
  let startsCommand = true;
  return script.replace(WORD, (word) => {
    // Not in an argument, which may be for another machine: `docker run -e NODE_OPTIONS=…`.
    const isOwn = startsCommand && OWN_VALUE.test(word);
    startsCommand = ENDS_COMMAND.test(word) || (startsCommand && BEFORE_COMMAND.test(word));
    return isOwn ? word.replace('=', () => `=${quoted}`) : word;
  });
}

/** The arguments of a program. If it is a shell, with `option` in the script that is among them. */
function keepInArgs({ file, args, windowsVerbatimArguments }: Start, option: string): string[] | undefined {
  const name = /^(cmd|(?:ba|z|da|a|k)?sh)(?:\.exe)?$/i.exec(win32.basename(file))?.[1].toLowerCase();
  const shell = name === 'cmd' ? 'cmd' : 'sh';
  // npm, pnpm and Node hand their scripts to cmd.exe as they are. Elsewhere
  // Node escapes the quotes in an argument, in a way that cmd.exe doesn't know.
  if (!name || (shell === 'cmd' && !windowsVerbatimArguments)) return args;
  // pnpm has all of `/d /s /c` in one.
  const at = args?.findIndex((arg) => (shell === 'cmd' ? /(?:^| )\/c$/i : /^-\w*c$/).test(arg)) ?? -1;
  return args?.map((arg, i) => (at >= 0 && i === at + 1 ? keepInScript(arg, option, shell) : arg));
}

/** The variables of a program, with `option` in a NODE_OPTIONS that came without. */
function keepInEnv({ envPairs }: Start, option: string): string[] | undefined {
  return envPairs?.map((pair) => {
    // One that was emptied or taken out stays so: Electron apps can't have it.
    const value = /^NODE_OPTIONS=(.*\S.*)$/is.exec(pair)?.[1];
    return value === undefined || takeRequires(value, isPreload).modules.length ? pair : `${pair} ${option}`;
  });
}

/**
 * Have the children of this process load `preload`, those that are on Node.
 * Not the ones of spawnSync() and the like, which go another way.
 */
export function keepInChildren(preload: string): void {
  const option = `--require ${quoteNodeOption(preload)}`;
  const proto = childProcess.ChildProcess.prototype as unknown as { spawnargs: string[]; spawn(start: Start): unknown };
  const { spawn } = proto;
  proto.spawn = function (start) {
    let given = start;
    try {
      const changed = { args: keepInArgs(start, option), envPairs: keepInEnv(start, option) };
      given = Object.assign(Object.create(null), start, changed);
    } catch {
      // Node says what is wrong with it.
    }
    const result = spawn.call(this, given);
    // What the app sees is the command it asked for.
    if (start.args) this.spawnargs = start.args;
    return result;
  };
}

type WorkerClass = new (...args: any[]) => object;

/**
 * Have the variables found by a name in any case. On Windows Bun does that for
 * those of a process and of a worker without options. All workers have some
 * here, as our preload is one, and then the variables are an ordinary object.
 */
function findInAnyCase(env: NodeJS.ProcessEnv): void {
  const find = (name: string | symbol) => Object.keys(env).find((key) => key.toUpperCase() === String(name).toUpperCase());
  const others = new Proxy<any>(Object.prototype, {
    has: (all, name) => find(name) !== undefined || name in all,
    get(all, name) {
      const found = find(name);
      if (found !== undefined) return env[found];
      // Bun would print what every object has along with the variables.
      return name === Symbol.for('nodejs.util.inspect.custom') ? () => ({ ...env }) : all[name];
    },
    set: (_, name, value) => Reflect.defineProperty(env, find(name) ?? name, { value, writable: true, enumerable: true, configurable: true }),
  });
  Object.setPrototypeOf(env, others);
}

/**
 * Have the workers of this process load `preload` too, on Bun. Those of Node
 * do so by themselves. Bun has an option for it.
 */
export function keepInWorkers(preload: string): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const threads = require('worker_threads');
  if (process.platform === 'win32' && !threads.isMainThread) findInAnyCase(process.env);
  // Up to Bun 1.3 the class of worker_threads makes a global one, and since then
  // it is one of its own.
  const homes: { Worker: WorkerClass }[] = [globalThis as any, threads];
  // Without options, a global one gets the variables this process was started
  // with. With options it gets those of now, which the app may have changed.
  const defaults = [{ env: { ...process.env } }, {}];
  homes.forEach((home, i) => {
    const Original = home.Worker;
    home.Worker = new Proxy(Original, {
      construct(_, args, Own) {
        const [file, options = defaults[i], ...rest] = args;
        // Without a file, or with options that are none, it is for Bun to say so.
        if (args.length === 0 || options === null || typeof options !== 'object') return Reflect.construct(Original, args, Own);
        const others = [options.preload ?? []].flat().filter((name) => name !== preload);
        const own = { ...Object.getOwnPropertyDescriptors(options), preload: { value: [preload, ...others], enumerable: true } };
        // The rest is read from the object of the app, which may be of a class with getters.
        const all = new Proxy(Object.create(Object.getPrototypeOf(options), own), {
          get: (copy, name) => (name === 'preload' ? copy : options)[name],
        });
        return Reflect.construct(Original, [file, all, ...rest], Own);
      },
    });
    Object.defineProperty(Original.prototype, 'constructor', { value: home.Worker, configurable: true, writable: true });
  });
}
