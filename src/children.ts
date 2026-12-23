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

/** A word of a shell script, or a sign that ends a command. */
const WORD = /(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|()'"\\])+|[;&|()\n]/gs;
const ENDS_COMMAND = /^[;&|()\n]$/;
/** What a command may have in front of it. */
const BEFORE_COMMAND = /^(?:\w+=|(?:env|exec|export|command|time|if|elif|then|else|while|until|do|!|\{)$)/;
/** NODE_OPTIONS with a value of its own: not an empty one, nor one that keeps what is in there. */
const OWN_VALUE = /^NODE_OPTIONS=(?!(?:'\s*'|"\s*")?$)(?!.*\$\{?NODE_OPTIONS\b)/s;
/** The same for cmd.exe, which takes quotes around the name and the value too. */
const CMD_OWN_VALUE = /(?<=(?:^|[&|("@])\s*)set\s+"?NODE_OPTIONS=(?=[^\s&|"])(?![^&|"]*[%!]NODE_OPTIONS[%!])/gi;
/** The path of a preload with settings in it, see handover.ts. A netbridge inside of this one may have put its own there. */
const PRELOAD = /[\\/]eyJ[\w-]+[\\/]+\.\.[\\/]+preload\.js/;

/**
 * `script` with `option` in each value that it gives to NODE_OPTIONS. It goes
 * to the front of the value: where that ends would be harder to say.
 */
export function keepInScript(script: string, option: string, shell: 'sh' | 'cmd'): string {
  if (shell === 'cmd') {
    // Quotes don't nest there: with some around the value, these signs in our path would be outside of any.
    if (/[&|<>^%]/.test(option) || PRELOAD.test(script)) return script;
    return script.replace(CMD_OWN_VALUE, (set) => `${set}${option} `);
  }
  if (script.includes('<<')) return script; // the text of a file can look like a command
  const quoted = `'${option.replace(/'/g, `'\\''`)} '`;
  let startsCommand = true;
  return script.replace(WORD, (word) => {
    // Not in an argument, which may be for another machine: `docker run -e NODE_OPTIONS=…`.
    const isOwn = startsCommand && OWN_VALUE.test(word) && !PRELOAD.test(word);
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
