/**
 * How the settings of a run get to the app's processes: in NETBRIDGE_*
 * variables, and once more in the path of the preload in NODE_OPTIONS. Task
 * runners such as Turborepo pass on only the variables they know; that one is
 * among them, the others are not. The path leads through a folder that
 * doesn't exist and back out of it: `dist/<settings>/../preload.js`.
 */
import * as fs from 'fs';
import * as path from 'path';

const ours = (name: string) => name.startsWith('NETBRIDGE_');

/** The path to load `preload` by, with the settings in `env`. */
export function preloadPath(preload: string, env: NodeJS.ProcessEnv): string {
  const settings = Object.entries(env).filter(([name, value]) => ours(name) && value !== undefined);
  const folder = Buffer.from(JSON.stringify(Object.fromEntries(settings))).toString('base64url');
  return [path.dirname(preload), folder, '..', path.basename(preload)].join(path.sep);
}

/** The settings in such a path. */
export function settingsIn(file: string): Record<string, string> {
  const folder = file.split(/[\\/]/).at(-3) ?? '';
  try {
    return JSON.parse(Buffer.from(folder, 'base64url').toString());
  } catch {
    return {}; // a path without
  }
}

/** Whether a file is the preload of a netbridge, of any version. */
export function isPreload(file: string): boolean {
  if (path.basename(file) !== 'preload.js') return false;
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(file), '..', 'package.json'), 'utf8')).name === 'netbridge';
  } catch {
    return false;
  }
}
