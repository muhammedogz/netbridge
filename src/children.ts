/**
 * Keeps netbridge in what this process starts. Node loads it by an option in
 * NODE_OPTIONS, Python by a folder in PYTHONPATH, Ruby by an option in RUBYOPT,
 * .NET by a file in DOTNET_STARTUP_HOOKS, Java by an option in JAVA_TOOL_OPTIONS
 * and PHP by a folder in PHP_INI_SCAN_DIR. Cargo has it in the crates it builds
 * by RUSTC_WRAPPER. So a script that gives the variable a value of its own leaves
 * it out: `NODE_OPTIONS=--inspect next dev`. What runs such a script is mostly on
 * Node itself (npm, pnpm, Yarn, cross-env). netbridge is in there, and adds what
 * is missing to the new value.
 */
import type { ChildProcess } from 'child_process';
import { delimiter, dirname, win32 } from 'path';
import { whenLoaded } from './capture/builtins';
import { dotnetAgent, dotnetHooks, hasDotnetAgent } from './dotnet';
import { withCurl } from './front';
import { isPreload } from './handover';
import { hasJavaAgent, javaAgent, javaOptions } from './java';
import { hasPhpAgent, phpAgent, phpFolders } from './php';
import { hasAgent, pythonAgent } from './python';
import { quoteNodeOption, takeRequires } from './quote';
import { hasRubyAgent, rubyAgent } from './ruby';
import { isRustWrapper, rustWrapper } from './rust';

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

/** A variable that loads netbridge into the programs that get it. */
interface Loader {
  name: 'NODE_OPTIONS' | 'PYTHONPATH' | 'RUBYOPT' | 'RUBYLIB' | 'DOTNET_STARTUP_HOOKS' | 'JAVA_TOOL_OPTIONS' | 'PHP_INI_SCAN_DIR' | 'RUSTC_WRAPPER';
  /** What does so at the front of any value. */
  front: string;
  /** The variable that gets the script's own value, where there can only be one: `front` is all of the other then. */
  other?: string;
  /** A value with netbridge in it. It stays as it is if there is one already, of any version. */
  add(value: string): string;
}

/** The paths of a netbridge in there. The preload's has the settings in it, see handover.ts. */
const PATHS = {
  NODE_OPTIONS: String.raw`[\\/]eyJ[\w-]+[\\/]+\.\.[\\/]+preload\.js`,
  PYTHONPATH: String.raw`[\\/]dist[\\/]+agents[\\/]+python\b`,
  RUBYOPT: String.raw`[\\/]dist[\\/]+agents[\\/]+ruby\b`,
  RUBYLIB: String.raw`[\\/]dist[\\/]+agents[\\/]+ruby\b`,
  DOTNET_STARTUP_HOOKS: String.raw`[\\/]dist[\\/]+agents[\\/]+dotnet\b`,
  JAVA_TOOL_OPTIONS: String.raw`[\\/]dist[\\/]+agents[\\/]+java\b`,
  PHP_INI_SCAN_DIR: String.raw`[\\/]dist[\\/]+agents[\\/]+php\b`,
  RUSTC_WRAPPER: String.raw`[\\/]dist[\\/]+agents[\\/]+rust\b`,
};

/**
 * `script` with netbridge in each value that it gives to the variable. It goes
 * to the front of the value: where that ends would be harder to say.
 */
export function keepInScript(script: string, { name, front, other }: Pick<Loader, 'name' | 'front' | 'other'>, shell: 'sh' | 'cmd'): string {
  // If a script reads the variable, it works with what it finds in there.
  // Behind `<<` is text, which can look like a command. And a netbridge inside
  // of this one has put in its own path already.
  if (new RegExp(String.raw`[$%!{]${name}\b|<<|${PATHS[name]}`, 'i').test(script)) return script;
  if (shell === 'cmd') {
    // It takes quotes around the name and the value too.
    const ownValue = new RegExp(String.raw`(?<=(?:^|[&|("@])\s*)set\s+"?${name}=(?=[^\s&|"])`, 'gi');
    // They don't nest: with some around the value, these signs in our path would be outside of any.
    return /[&|<>^%]/.test(front) ? script : script.replace(ownValue, (set) => `${set}${front}`);
  }
  // One that isn't empty.
  const ownValue = new RegExp(String.raw`^${name}=(?!(?:'\s*'|"\s*")?$)`);
  const quoted = `'${front.replace(/'/g, `'\\''`)}'${other ? ` ${other}=` : ''}`;
  let startsCommand = true;
  return script.replace(WORD, (word) => {
    // Not in an argument, which may be for another machine: `docker run -e NODE_OPTIONS=…`.
    const isOwn = startsCommand && ownValue.test(word);
    startsCommand = ENDS_COMMAND.test(word) || (startsCommand && BEFORE_COMMAND.test(word));
    return isOwn ? word.replace('=', () => `=${quoted}`) : word;
  });
}

/** The arguments of a program. If it is a shell, with netbridge in the script that is among them. */
function keepInArgs({ file, args, windowsVerbatimArguments }: Start, loaders: Loader[]): string[] | undefined {
  const name = /^(cmd|(?:ba|z|da|a|k)?sh)(?:\.exe)?$/i.exec(win32.basename(file))?.[1].toLowerCase();
  const shell = name === 'cmd' ? 'cmd' : 'sh';
  // npm, pnpm and Node hand their scripts to cmd.exe as they are. Elsewhere
  // Node escapes the quotes in an argument, in a way that cmd.exe doesn't know.
  if (!name || (shell === 'cmd' && !windowsVerbatimArguments)) return args;
  // pnpm has all of `/d /s /c` in one.
  const at = args?.findIndex((arg) => (shell === 'cmd' ? /(?:^| )\/c$/i : /^-\w*c$/).test(arg)) ?? -1;
  const keep = (script: string) => loaders.reduce((kept, loader) => keepInScript(kept, loader, shell), script);
  return args?.map((arg, i) => (at >= 0 && i === at + 1 ? keep(arg) : arg));
}

/** The variables of a program, with netbridge in those that came without. */
function keepInEnv({ envPairs }: Start, loaders: Loader[]): string[] | undefined {
  const moved: string[] = [];
  // On Node this has been taken out of the PATH, see takeOut(). One that is to
  // have no options from us gets none of this either: it couldn't take it out.
  const has = (variable: RegExp) => envPairs?.some((pair) => variable.test(pair));
  const hasCurl = has(/^NETBRIDGE_CURL_LIBRARY=./) && has(/^NODE_OPTIONS=.*\S/s);
  const pairs = envPairs?.map((pair) => {
    if (hasCurl && pair.startsWith('PATH=')) return `PATH=${withCurl(pair.slice(5))}`;
    const [, name, value] = /^(\w+)=(.*\S.*)$/s.exec(pair) ?? [];
    const loader = loaders.find((one) => one.name === name?.toUpperCase());
    if (loader?.other && loader.add(value) !== value) moved.push(`${loader.other}=${value}`);
    // One that was emptied or taken out stays so: Electron apps can't have NODE_OPTIONS.
    return loader ? `${name}=${loader.add(value)}` : pair;
  });
  const isMoved = (pair: string) => moved.some((one) => pair.startsWith(one.slice(0, one.indexOf('=') + 1)));
  return moved.length ? pairs?.filter((pair) => !isMoved(pair)).concat(moved) : pairs;
}

/** The variables that load `preload`, or the agent for Python, Ruby, .NET, Java, PHP or Rust. */
function loadersOf(preload: string): Loader[] {
  const option = `--require ${quoteNodeOption(preload)}`;
  const folder = `${pythonAgent(dirname(preload))}${delimiter}`;
  const loaders: Loader[] = [
    {
      name: 'NODE_OPTIONS',
      front: `${option} `,
      // Behind the others: Yarn's .pnp.cjs has to be the first.
      add: (value) => (takeRequires(value, isPreload).modules.length ? value : `${value} ${option}`),
    },
    { name: 'PYTHONPATH', front: folder, add: (value) => (hasAgent(value) ? value : folder + value) },
  ];
  for (const { name, front } of rubyAgent(dirname(preload))) {
    loaders.push({ name, front, add: (value) => (hasRubyAgent(name, value) ? value : front + value) });
  }
  const hook = dotnetAgent(dirname(preload));
  if (hook) {
    loaders.push({ name: 'DOTNET_STARTUP_HOOKS', front: `${hook}${delimiter}`, add: (value) => (hasDotnetAgent(value) ? value : dotnetHooks(hook, value)!) });
  }
  const jar = javaAgent(dirname(preload));
  if (jar) loaders.push({ name: 'JAVA_TOOL_OPTIONS', front: `${jar} `, add: (value) => (hasJavaAgent(value) ? value : javaOptions(jar, value)!) });
  const ini = phpAgent(dirname(preload));
  loaders.push({ name: 'PHP_INI_SCAN_DIR', front: `${ini}${delimiter}`, add: (value) => (hasPhpAgent(value) ? value : phpFolders(ini, value)) });
  const wrapper = rustWrapper(dirname(preload));
  if (wrapper) loaders.push({ name: 'RUSTC_WRAPPER', front: wrapper, other: 'NETBRIDGE_RUSTC_WRAPPER', add: (value) => (isRustWrapper(value) ? value : wrapper) });
  return loaders;
}

/**
 * Have the children of this process load netbridge as well. Not the ones of
 * spawnSync() and the like, which go another way.
 */
export function keepInChildren(preload: string): void {
  whenLoaded<{ ChildProcess: typeof ChildProcess }>('child_process', (module) => {
    const proto = module.ChildProcess.prototype as unknown as { spawnargs: string[]; spawn(start: Start): unknown };
    const { spawn } = proto;
    let loaders: Loader[] | undefined;
    proto.spawn = function (start) {
      let given = start;
      try {
        loaders ??= loadersOf(preload);
        const changed = { args: keepInArgs(start, loaders), envPairs: keepInEnv(start, loaders) };
        given = Object.assign(Object.create(null), start, changed);
      } catch {
        // Node says what is wrong with it.
      }
      const result = spawn.call(this, given);
      // What the app sees is the command it asked for.
      if (start.args) this.spawnargs = start.args;
      return result;
    };
  });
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
