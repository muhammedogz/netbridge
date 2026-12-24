/**
 * How .NET is made to load our agent: by a file in DOTNET_STARTUP_HOOKS, which
 * it runs before the app. It ends with an error if there is no such file, so
 * the variable stays as it is then.
 */
import * as fs from 'fs';
import * as path from 'path';

const HOOK = 'netbridge-hook.dll';

/** The file that loads the agent in `dist`. There is none if netbridge was built on a machine without .NET. */
export function dotnetAgent(dist: string): string | undefined {
  const file = path.join(dist, 'agents', 'dotnet', HOOK);
  // A list can't have a path with the sign in it that is between two of them.
  return !file.includes(path.delimiter) && fs.existsSync(file) ? file : undefined;
}

const isAgent = (file: string) => path.basename(file) === HOOK;

/** Whether a value of DOTNET_STARTUP_HOOKS has an agent in it, of any version of netbridge. */
export const hasDotnetAgent = (value: string): boolean => value.split(path.delimiter).some(isAgent);

/** DOTNET_STARTUP_HOOKS with `agent` in front, in place of the one of a netbridge that this one runs under. */
export function dotnetHooks(agent: string | undefined, value = ''): string | undefined {
  const others = value.split(path.delimiter).filter((file) => file && !isAgent(file));
  return [...(agent ? [agent] : []), ...others].join(path.delimiter) || undefined;
}
