/**
 * How our agent gets into programs that use libcurl: by LD_PRELOAD, on Linux.
 *
 * That variable is never set for everything that a command starts. A program
 * built with AddressSanitizer refuses to run with it, and one for another libc
 * prints an error. So there are two ways, both to one program at a time, which
 * the library then takes out of the variable again:
 *
 * - `curl` in scripts: curl.sh stands in front of it in the PATH.
 * - A program in C or C++ that netbridge starts itself.
 *
 * The library is compiled on this machine, once, by its own compiler. Without
 * one there is no agent. The loader says beforehand, without running anything,
 * whether a program can take it.
 */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { say } from './say';

/** Programs that have an agent of their own. PHP can have libcurl built in. */
const HAS_AGENT = /^(?:node|bun|deno|python|pypy|ruby|php|java|dotnet)[\d.]*$/;
/** These want to be the first library in a program. */
const SANITIZERS = /\blib[a-z]{1,2}san\.so/;
/** How long each of the programs that we ask here may take. One that hangs may not listen to a SIGTERM either. */
const COMPILE = { timeout: 10_000, killSignal: 'SIGKILL' } as const;
const LOOK = { timeout: 5000, killSignal: 'SIGKILL' } as const;

/** What starts a program, as named in it: the loader of its libc. Undefined if it is static, a script or for another machine. */
function loaderOf(program: string): string | undefined {
  let file: number | undefined;
  try {
    file = fs.openSync(program, 'r');
    const head = Buffer.alloc(4096);
    const size = fs.readSync(file, head, 0, head.length, 0);
    // An ELF file with 64 bits, the lowest byte first.
    if (size < 64 || head.readUInt32BE(0) !== 0x7f454c46 || head[4] !== 2 || head[5] !== 1) return undefined;
    const [start, length, count] = [Number(head.readBigUInt64LE(32)), head.readUInt16LE(54), head.readUInt16LE(56)];
    for (let at = start, i = 0; i < count && at + 56 <= size; at += length, i++) {
      if (head.readUInt32LE(at) !== 3) continue; // PT_INTERP
      const name = Buffer.alloc(Math.min(Number(head.readBigUInt64LE(at + 32)), 1024));
      fs.readSync(file, name, 0, name.length, Number(head.readBigUInt64LE(at + 8)));
      return name.toString().replace(/\0.*$/s, '');
    }
  } catch {
    /* it can't be read */
  } finally {
    if (file !== undefined) fs.closeSync(file);
  }
  return undefined;
}

/** The files of all libraries that a program would get. Undefined if there is anything wrong with them. */
function librariesOf(program: string, loader: string, env: NodeJS.ProcessEnv): string[] | undefined {
  const { status, stdout, stderr } = spawnSync(loader, ['--list', program], { env, encoding: 'utf8', ...LOOK });
  if (status !== 0 || stderr || /not found/.test(stdout)) return undefined;
  return stdout.split('\n').flatMap((line) => /(?:=> |^\s*)(\/.*) \(0x[0-9a-f]+\)$/.exec(line)?.[1] ?? []);
}

/** A folder for what we compile, that nobody else can write to. */
function cacheFolder(env: NodeJS.ProcessEnv): string {
  const base = env.XDG_CACHE_HOME?.startsWith('/') ? env.XDG_CACHE_HOME : path.join(os.homedir(), '.cache');
  const folder = path.join(base, 'netbridge');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const { uid, mode } = fs.statSync(folder);
  if (uid !== process.getuid?.() || mode & 0o022) throw new Error(`others can write to ${folder}`);
  return folder;
}

/** The library for programs with this libcurl. It is compiled if there is none yet that works. */
function libraryFor(libraries: string[], env: NodeJS.ProcessEnv, works: (file: string) => boolean): string {
  const source = path.join(__dirname, 'agents', 'c', 'netbridge.c');
  const [libcurl, libc] = [/\/libcurl[^/]*$/, /\/libc\.so\.6$/].map((name) => libraries.find((file) => name.test(file)));
  if (!libcurl || !libc) throw new Error('no libcurl, or no glibc');
  // Debian and others give the functions of libcurl a version. Ours need the same
  // one, or they would also stand in front of another libcurl in there.
  const version = /\0(CURL_[A-Z]+_\d+)\0/.exec(fs.readFileSync(libcurl, 'latin1'))?.[1] ?? '';
  const { size, mtimeMs } = fs.statSync(libc);
  const key = [fs.readFileSync(source), process.arch, version, fs.realpathSync(libc), size, mtimeMs].join('\n');
  const file = path.join(cacheFolder(env), `curl-${createHash('sha256').update(key).digest('hex').slice(0, 16)}.so`);
  // Spaces and colons are between two files in LD_PRELOAD.
  if (/[\s:$]/.test(file)) throw new Error(`the loader can't take ${file}`);
  if (fs.existsSync(file) && works(file)) return file;
  const work = fs.mkdtempSync(`${file}-`);
  try {
    const [made, names] = [path.join(work, 'made.so'), path.join(work, 'names')];
    fs.writeFileSync(names, `${version} { global: curl_*; local: *; };\n`);
    const options = ['-std=gnu11', '-O2', '-fPIC', '-shared', '-w', `-Wl,--version-script=${names}`];
    if (version) options.push(`-DVERSION="${version}"`);
    const { status, stderr, error } = spawnSync('cc', [...options, '-o', made, source, '-ldl', '-lpthread'], { env, encoding: 'utf8', ...COMPILE, stdio: ['ignore', 'ignore', 'pipe'] });
    if (status !== 0) throw error ?? new Error(`cc: ${stderr}`);
    // A broken one must not get into the cache.
    if (!works(made)) throw new Error("the loader doesn't take the library");
    // Another netbridge may be at the same.
    fs.renameSync(made, file);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return file;
}

/** The library to load into a program, unless it doesn't use libcurl or can't take the library. */
export function curlAgent(program: string, given: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return undefined;
  // Not what turns on something in these.
  const env: NodeJS.ProcessEnv = { ...given, NODE_OPTIONS: undefined, LD_TRACE_LOADED_OBJECTS: undefined, LD_DEBUG: undefined, LC_ALL: 'C' };
  try {
    const loader = HAS_AGENT.test(path.basename(fs.realpathSync(program))) ? undefined : loaderOf(program);
    // Most of what netbridge starts has nothing to do with libcurl. Only a curl without the library is worth a word.
    if (!loader) {
      if (path.basename(program) === 'curl') throw new Error('it has all libraries built in, or is a script');
      return undefined;
    }
    const libraries = librariesOf(program, loader, env);
    const count = libraries?.filter((file) => /\/libcurl[^/]*\.so/.test(file)).length;
    if (!libraries || !count) {
      if (path.basename(program) === 'curl') throw new Error('it has libcurl built in');
      return undefined;
    }
    if (count > 1) throw new Error('it has more than one libcurl');
    if (libraries.some((file) => SANITIZERS.test(file))) throw new Error('it was built with a sanitizer');
    return libraryFor(libraries, env, (file) => librariesOf(program, loader, { ...env, LD_PRELOAD: preloading(file, env.LD_PRELOAD) })?.includes(file) ?? false);
  } catch (err) {
    if (given.NETBRIDGE_DEBUG) say(`[netbridge] calls of ${program} won't show up: ${(err as Error).message}`);
    return undefined;
  }
}

/** LD_PRELOAD with the library behind those that are in there already: some have to be the first. */
export const preloading = (library: string, given = ''): string => (given ? `${given}:${library}` : library);
