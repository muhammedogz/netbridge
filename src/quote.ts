/** The command lines netbridge builds to start the app. */
import * as fs from 'fs';
import { win32 } from 'path';

/**
 * Quote a value for NODE_OPTIONS. Node's parser treats a backslash inside
 * double quotes as an escape, so a Windows path (C:\Users\...) must have its
 * backslashes doubled or it resolves to a file that doesn't exist.
 */
export function quoteNodeOption(value: string): string {
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

const QUOTED = /"((?:\\.|[^"\\])*)"/g;

/**
 * Take --require modules out of a NODE_OPTIONS value: those that `wanted`
 * picks. The rest stays as it was written.
 */
export function takeRequires(
  nodeOptions: string,
  wanted: (module: string) => boolean = () => true
): { rest: string; modules: string[] } {
  // Split like Node does: at spaces outside of quotes, which may be anywhere in a word.
  const words = nodeOptions.match(/(?:"(?:\\.|[^"\\])*"|[^ "])+/g) ?? [];
  const rest: string[] = [];
  const modules: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const text = (word: string) => word.replace(QUOTED, (_, inner: string) => inner.replace(/\\(.)/g, '$1'));
    const word = text(words[i]);
    const apart = (word === '--require' || word === '-r') && i + 1 < words.length;
    const module = apart ? text(words[i + 1]) : word.startsWith('--require=') ? word.slice('--require='.length) : undefined;
    const last = apart ? i + 1 : i;
    if (module !== undefined && wanted(module)) modules.push(module);
    else rest.push(...words.slice(i, last + 1));
    i = last;
  }
  return modules.length ? { rest: rest.join(' '), modules } : { rest: nodeOptions.trim(), modules };
}

/**
 * Quote one argument for a Windows command line (run via cmd.exe /d /s /c).
 * With shell:true Node joins args unquoted, so `-e "a b"` split in two (and
 * Node 24 deprecates passing args alongside shell:true). Follows the C
 * runtime's parsing: quotes around anything with spaces or cmd
 * metacharacters, backslashes doubled before a quote.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The .exe `command` stands for on Windows, looked for where cmd.exe would.
 * Undefined for what only a shell can start, such as the .cmd shims of next
 * and pnpm. The rest is better off without one: cmd.exe cuts an argument at
 * its first line break, and a kill would end the shell but not the program.
 */
export function windowsProgram(command: string, env: NodeJS.ProcessEnv, exists = isFile): string | undefined {
  const variable = (name: string) => env[Object.keys(env).find((k) => k.toUpperCase() === name) ?? name] ?? '';
  const endings = (variable('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';');
  if (win32.extname(command)) endings.unshift('');
  const folders = ['.'];
  if (!/[\\/:]/.test(command)) folders.push(...variable('PATH').split(win32.delimiter).filter(Boolean));
  for (const folder of folders) {
    for (const ending of endings) {
      const file = win32.resolve(folder.replace(/"/g, ''), command + ending);
      if (exists(file)) return /\.(exe|com)$/i.test(file) ? file : undefined;
    }
  }
  return undefined;
}
