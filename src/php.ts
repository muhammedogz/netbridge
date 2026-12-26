/**
 * How PHP is made to load our agent: by a folder in PHP_INI_SCAN_DIR with an ini
 * file in it, which names a file to run before the app's own. The ini file reads
 * the path of that from a variable, so where only one of the two gets through,
 * PHP runs nothing of ours.
 */
import { spawnSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The folder with the ini file. */
export const phpAgent = (dist: string): string => path.join(dist, 'agents', 'php', 'ini');

const isAgent = (folder: string) => folder !== '' && fs.existsSync(path.join(folder, 'netbridge.ini'));

/** Whether a PHP_INI_SCAN_DIR has an agent in it, of any version of netbridge. */
export const hasPhpAgent = (value: string): boolean => value.split(path.delimiter).some(isAgent);

/** PHP_INI_SCAN_DIR with `folder` behind the others, as the last one counts. An empty part stands for the folder that PHP was built with. */
export function phpFolders(folder: string, given = ''): string {
  return [...given.split(path.delimiter).filter((one) => !isAgent(one)), folder].join(path.delimiter);
}

let cache: string | undefined;
/** Where the agent keeps what it has made of the app's files, for as long as this run lasts. It makes the folder if it needs one. */
const cacheOfRun = () => (cache ??= path.join(os.tmpdir(), `netbridge-php-${randomBytes(12).toString('hex')}`));

/** At the end of the run. */
export function removePhpCache(): void {
  try {
    fs.rmSync(cacheOfRun(), { recursive: true, force: true });
  } catch {
    // PHP can run as somebody else.
  }
}

/** The variables that load the agent in `dist`. */
export function phpEnv(dist: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const folder = phpAgent(dist);
  // A PATH-like variable has no way to write its own separator.
  if (folder.includes(path.delimiter)) return {};
  return {
    PHP_INI_SCAN_DIR: env.PHP_INI_SCAN_DIR === '' ? folder : phpFolders(folder, env.PHP_INI_SCAN_DIR),
    NETBRIDGE_PHP_PREPEND: path.join(folder, '..', 'prepend.php'),
    NETBRIDGE_PHP_CACHE: cacheOfRun(),
    NETBRIDGE_PHP_APPEND: path.join(folder, '..', 'append.php'),
  };
}

/** A path on Windows as it is on the disk: `C:\Users\RUNNER~1` and `c:\users\runneradmin` are the same folder. */
function longPath(file: string): string {
  if (process.platform !== 'win32' || !path.isAbsolute(file)) return file;
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

/**
 * Whether the PHP of a command may only open files in some folders, and ours is
 * in none of them. It would end with an error then instead of running the app.
 * Asking takes as long as PHP does to start, so only commands that are sure to
 * need one do.
 */
export function isPhpClosed([program = '', ...args]: string[], dist: string): boolean {
  const name = path.basename(program).replace(/\.(?:exe|bat|phar)$/i, '');
  const isPhp = /^php[\d.]*$/i.test(name);
  if (!isPhp && !/^(?:artisan|composer|symfony)$/i.test(name)) return false;
  // PHP reads the value like a line of an ini file, with quotes, and up to a `;`.
  const options = isPhp ? args.filter((arg) => /^(?:-d)?open_basedir=/.test(arg)).map((arg) => arg.replace(/^(?!-d)/, '-d')) : [];
  const folders = spawnSync(isPhp ? program : 'php', [...options, '-r', 'echo ini_get("open_basedir");'], { encoding: 'utf8', timeout: 3000 }).stdout ?? '';
  const ours = longPath(path.join(phpAgent(dist), '..')) + path.sep;
  return folders !== '' && !folders.split(path.delimiter).some((folder) => ours.startsWith(path.join(longPath(folder), path.sep)));
}

/** The variables that leave the agent out. The ini file names nothing to run without them, should something add its folder again. */
export const withoutPhp = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  PHP_INI_SCAN_DIR: env.PHP_INI_SCAN_DIR,
  NETBRIDGE_PHP_PREPEND: undefined,
  NETBRIDGE_PHP_APPEND: undefined,
});

/** Options of `php` that have their value in the next argument. */
const WITH_VALUE = /^-[StcdzfBRFE]$/;

/**
 * `php -S localhost:8000 router.php` with our router in place of that one: up to
 * version 8.3 PHP runs nothing before a router script. Ours runs the other, whose
 * path goes into a variable.
 */
export function phpCommand(command: string[], dist: string, cwd = process.cwd()): { command: string[]; env: NodeJS.ProcessEnv } {
  const [program, ...args] = command;
  const last = args.length - 1;
  const isServer = /^php[\d.]*(?:\.exe)?$/i.test(path.basename(program ?? '')) && args.some((arg) => /^-S/.test(arg));
  if (!isServer || args[last].startsWith('-') || WITH_VALUE.test(args[last - 1] ?? '')) return { command, env: {} };
  const router = path.resolve(cwd, args[last]);
  if (!fs.existsSync(router) || !fs.statSync(router).isFile()) return { command, env: {} };
  const ours = path.join(phpAgent(dist), '..', 'router.php');
  return { command: [program, ...args.slice(0, last), ours], env: { NETBRIDGE_PHP_ROUTER: router } };
}
