/**
 * Puts front.sh in front of the PATH, by the names `node` and `bun`. It is for
 * two places where netbridge would be left out: `node` for scripts that give
 * NODE_OPTIONS a value of their own and that no program on Node runs, but a
 * shell file, make or `bun run`, and both for Turborepo. children.ts has what a
 * program on Node starts.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Has a folder for each name. */
const FRONT = path.join(__dirname, 'bin') + path.sep;

/** What Node comes with, and its package managers. Version managers have shell files by these names. */
const NODE_TOOL = /^(?:node|npm|npx|corepack|pnpm|pnpx|yarn|yarnpkg)$/;

function isProgram(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The first program by this name in the PATH. */
function find(name: string, PATH: string): string | undefined {
  return PATH.split(path.delimiter)
    .map((folder) => path.join(folder, name))
    .find(isProgram);
}

/** The first characters of a file, which can be a binary of any size. */
function startOf(file: string): string {
  const start = Buffer.alloc(100);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, start);
  } finally {
    fs.closeSync(fd);
  }
  return start.toString('latin1');
}

/** Whether a command is Node or runs on it. */
export function isOnNode(command: string, PATH: string): boolean {
  if (NODE_TOOL.test(path.basename(command))) return true;
  const file = command.includes('/') ? command : find(command, PATH);
  try {
    return file !== undefined && (/\/node_modules\/\.bin\//.test(file) || /^#!.*\bnode\b/.test(startOf(file)));
  } catch {
    return false; // the shell or the system says what is wrong with it
  }
}

/** A PATH with front.sh in front of the programs by these names. */
export function putInFront(names: string[], PATH: string): string {
  // Windows starts no file like that one, and a PATH takes no folder with a colon in its name.
  if (process.platform === 'win32' || /[:"\\]/.test(FRONT)) return PATH;
  // Where Node isn't installed, Bun looks for that and takes its place.
  const folders = names.filter((name) => find(name, PATH) && isProgram(path.join(FRONT, name, name))).map((name) => FRONT + name);
  return [...folders, PATH].join(path.delimiter);
}

/** Take it out again, for an app that is to see its own variables. */
export function takeOut(env: NodeJS.ProcessEnv): void {
  if (env.PATH?.includes(FRONT)) {
    const folders = env.PATH.split(path.delimiter).filter((folder) => !folder.startsWith(FRONT));
    env.PATH = folders.join(path.delimiter);
  }
  // `bun run` tells what it starts where it has found Node.
  for (const name of ['NODE', 'npm_node_execpath']) {
    if (env[name]?.startsWith(FRONT)) env[name] = find('node', env.PATH ?? '') ?? 'node';
  }
}
