/**
 * Puts front.sh in front of the PATH, by the names `node` and `bun`, where
 * netbridge would be left out without it. There are two such cases:
 *
 * - A script gives NODE_OPTIONS a value of its own, and what runs it is not on
 *   Node, but `bun run`, make or a shell. For what is on Node see children.ts.
 * - Turborepo, with Bun as the package manager. It hands on the PATH and
 *   NODE_OPTIONS, but not BUN_INSPECT_PRELOAD.
 *
 * A script that looks for Node itself can tell that this is there, so it is
 * only put there when it is of use.
 *
 * In the same way curl.sh is in front of `curl`, wherever our library for that
 * can be loaded, see curl.ts.
 */
import * as fs from 'fs';
import * as path from 'path';
import { detectPackageManager } from './init';
import { deno, mayUse } from './runtime';

/** Has a folder for each name. */
const FRONT = path.join(__dirname, 'bin') + path.sep;

/** On Node, whatever kind of file it is: version managers have shell files by these names. Deno runs its tasks by itself. */
const NEEDS_NONE = /^(?:node|npm|npx|corepack|pnpm|pnpx|yarn|yarnpkg|deno)$/;

/** Files with scripts in them. */
const SCRIPTS = ['package.json', 'Makefile', 'makefile', 'GNUmakefile'];

export function isProgram(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The first program by this name in the PATH. */
export function find(name: string, PATH: string): string | undefined {
  return PATH.split(path.delimiter)
    .map((folder) => path.join(folder, name))
    .find(isProgram);
}

/** The text of a file, if there is one of a size that a script can have. */
function textOf(file: string): string {
  try {
    return fs.statSync(file).size < 1_000_000 ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}

/** The folder of the nearest package.json, from this one upwards. */
function projectOf(folder: string): string {
  const parent = path.dirname(folder);
  return parent === folder || fs.existsSync(path.join(folder, 'package.json')) ? folder : projectOf(parent);
}

/** What is in a folder, if there is one. */
function namesIn(folder: string): string[] {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

/** The folders of the packages in a monorepo, which its package.json lists as `apps/web` or `packages/*`. */
function workspacesOf(project: string): string[] {
  try {
    const { workspaces } = JSON.parse(textOf(path.join(project, 'package.json')));
    const patterns: string[] = workspaces.packages ?? workspaces;
    return patterns.flatMap((pattern) => {
      const folder = path.join(project, pattern.replace(/[*/]+$/, ''));
      return pattern.includes('*') ? namesIn(folder).map((name) => path.join(folder, name)) : [folder];
    });
  } catch {
    return []; // it has none, or something is wrong with them
  }
}

/** Whether a file says something about NODE_OPTIONS, or a shell file does that it names. */
function mentionsOptions(file: string, isNamed = false): boolean {
  const text = textOf(file);
  if (text.includes('NODE_OPTIONS')) return true;
  const named = isNamed ? [] : (text.match(/(?<![\w./-])[\w./-]{1,200}\.(?:ba|z)?sh\b/g) ?? []);
  return [...new Set(named)].some((name) => mentionsOptions(path.resolve(path.dirname(file), name), true));
}

/** Whether a script sets NODE_OPTIONS: one of the project in `cwd`, or one in these files and folders. */
function setsNodeOptions(cwd: string, paths: string[] = []): boolean {
  const project = projectOf(cwd);
  const given = paths.map((name) => path.resolve(cwd, name));
  const folders = [cwd, project, ...workspacesOf(project), ...given];
  const files = [...given, ...folders.flatMap((folder) => SCRIPTS.map((name) => path.join(folder, name)))];
  return files.some((file) => mentionsOptions(file));
}

/** Windows starts no file like front.sh, and a PATH takes no folder with a colon in its name. */
const isPossible = () => process.platform !== 'win32' && !/[:"\\]/.test(FRONT) && isProgram('/bin/bash');

/** A PATH with front.sh in front of the programs by these names. */
function putInFront(names: string[], PATH: string): string {
  // Where Node isn't installed, Bun looks for that and takes its place.
  const folders = names.filter((name) => find(name, PATH) && isProgram(path.join(FRONT, name, name))).map((name) => FRONT + name);
  return [...folders, PATH].join(path.delimiter);
}

/** The PATH to start a command with. `words` are that and its arguments. */
export function pathForCommand(words: string[], PATH: string, cwd = process.cwd()): string {
  if (!isPossible()) return PATH;
  const [command] = words;
  const file = command.includes('/') ? path.resolve(cwd, command) : (find(command, PATH) ?? '');
  const onNode = NEEDS_NONE.test(path.basename(command)) || /\/node_modules\/\.bin\//.test(file) || /^#!.*\bnode\b/.test(textOf(file));
  return onNode || !setsNodeOptions(cwd, [file, ...words]) ? PATH : putInFront(['node'], PATH);
}

/** The PATH for Turborepo to start its tasks with. */
export function pathForTasks(PATH: string, cwd = process.cwd()): string {
  // Any other package manager is on Node, and sets what Bun needs.
  if (!isPossible() || detectPackageManager(cwd) !== 'bun') return PATH;
  return putInFront(setsNodeOptions(cwd) ? ['node', 'bun'] : ['bun'], PATH);
}

/** The `curl` that a script gets without us, or without a netbridge that this one runs under. */
export const findCurl = (PATH: string): string | undefined =>
  isPossible() ? find('curl', PATH.split(path.delimiter).filter((folder) => !/[\\/]dist[\\/]bin[\\/]curl$/.test(folder)).join(path.delimiter)) : undefined;

/** The PATH with curl.sh in front. */
export const withCurl = (PATH: string): string => (PATH.split(path.delimiter).includes(`${FRONT}curl`) ? PATH : `${FRONT}curl${path.delimiter}${PATH}`);

const isDart = (word: string) => /^(?:dart|flutter)(?:\.exe|\.bat)?$/i.test(path.basename(word));

/** Whether a command may start apps on Dart: it is Dart, or it is given in a project on that. */
export function runsDart(words: string[], cwd = process.cwd()): boolean {
  const parent = path.dirname(cwd);
  return words.slice(0, 2).some(isDart) || fs.existsSync(path.join(cwd, 'pubspec.yaml')) || (parent !== cwd && runsDart([], parent));
}

/** A PATH with front-dart.sh in front of Dart, for a command that starts it by itself. */
export const pathForDart = (PATH: string): string => (isPossible() ? putInFront(['dart'], PATH) : PATH);

/** Take it out again, for an app that is to see its own variables. */
export function takeOut(env: NodeJS.ProcessEnv): void {
  try {
    // An app on Deno that may run some programs only: Deno has looked for them already.
    if (env.PATH?.includes(FRONT) && (!deno || mayUse({ name: 'run' }))) {
      const folders = env.PATH.split(path.delimiter).filter((folder) => !folder.startsWith(FRONT));
      env.PATH = folders.join(path.delimiter);
    }
    // `bun run` tells what it starts where it has found Node.
    for (const name of ['NODE', 'npm_node_execpath']) {
      if (env[name]?.startsWith(FRONT)) env[name] = find('node', env.PATH ?? '') ?? 'node';
    }
  } catch {
    // Deno has a flag that takes single variables from the app.
  }
}
