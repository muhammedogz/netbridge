/**
 * Prepares a crate for agents/rust/rustc.sh, which runs this with the arguments
 * that cargo has for rustc: it makes a copy of the source with netbridge in it.
 * It prints four lines: the source file as cargo has it, the one of the copy, an
 * option that has messages name the first one, and a file for what rustc says.
 * Or nothing, and then the crate is compiled as it is. For `-vV` it only says
 * whether cargo builds something that may have netbridge in it.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { addedTo, patchCrate } from './rust-patches';

function debug(message: string): void {
  if (process.env.NETBRIDGE_DEBUG) console.error(`[netbridge] ${message}`);
}

/** The values of an option, as `--name value` or `--name=value`. */
function valuesOf(args: string[], name: string): string[] {
  return args.flatMap((arg, i) => (arg === name && i + 1 < args.length ? [args[i + 1]] : arg.startsWith(`${name}=`) ? [arg.slice(name.length + 1)] : []));
}

/** Whether cargo has downloaded that crate, and it isn't one that the user works on. */
const isDownloaded = (folder: string) => /[\\/](?:registry[\\/]src|git[\\/]checkouts)[\\/]/.test(folder) || fs.existsSync(path.join(folder, '.cargo-checksum.json'));

/** The commands of cargo whose programs stay in the target folder. `install` puts them where they stay for good. */
const BUILDS = new Set(['b', 'bench', 'build', 'c', 'check', 'clippy', 'd', 'doc', 'fix', 'miri', 'r', 'run', 'rustc', 'rustdoc', 't', 'test']);

/** The command among the arguments of cargo. */
function commandOf(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    // These take the next one for a value. `-qC` does too, and `-Cfolder` doesn't.
    if (/^--(?:color|config|explain)$|^-[a-zA-Z]*[CZ]$/.test(args[i])) i++;
    else if (!/^[-+]/.test(args[i])) return args[i];
  }
  return undefined;
}

/** What the cargo that runs this was started with, or nothing if that isn't clear. */
function argsOfCargo(): string[] {
  const pid = String(process.env.NETBRIDGE_CARGO_PID);
  if (process.platform === 'linux') {
    const [file, ...args] = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return path.basename(file) === 'cargo' ? args : [];
  }
  // It has no quotes, so what comes after an option may be more than its value.
  const text = spawnSync('ps', ['-ww', '-o', 'args=', '-p', pid], { encoding: 'utf8' }).stdout.trim();
  const args = /^(?:.*?\/)?cargo (.*)$/s.exec(text)?.[1].split(' ') ?? [];
  return args.includes('install') && args[0] !== commandOf(args) ? [] : args;
}

/** Where that cargo runs. A crate is compiled in a folder of its own, where the config of the project isn't found. */
function folderOfCargo(): string | undefined {
  const pid = String(process.env.NETBRIDGE_CARGO_PID);
  if (process.platform === 'linux') return fs.readlinkSync(`/proc/${pid}/cwd`);
  return /^n(.+)$/m.exec(spawnSync('lsof', ['-a', '-d', 'cwd', '-p', pid, '-Fn'], { encoding: 'utf8' }).stdout ?? '')?.[1];
}

/**
 * Whether this cargo asks the wrapper for the version, see rustc.sh. The ones
 * before 1.79 ask rustc itself. With them `cargo install` would take the crates
 * of a build that has netbridge in it.
 */
const isNewCargo = () => Number(/^cargo 1\.(\d+)/.exec(spawnSync(process.env.CARGO || 'cargo', ['-V'], { encoding: 'utf8' }).stdout ?? '')?.[1]) >= 79;

/**
 * Whether cargo builds something that may have netbridge in it. Not if the
 * command is unknown: it may be another name for `install`.
 */
function isBuild(): boolean {
  // A build script may build a program to put into the one that is installed.
  if (process.env.NUM_JOBS && process.env.OUT_DIR) return false;
  try {
    let command = commandOf(argsOfCargo());
    if (command && !BUILDS.has(command)) {
      const list = spawnSync(process.env.CARGO || 'cargo', ['--list'], { encoding: 'utf8', cwd: folderOfCargo() }).stdout;
      const aliases = new Map(Array.from(list.matchAll(/^ +(\S+) +alias: (.*)$/gm), ([, name, text]) => [name, text.split(' ')]));
      for (let i = 0; i < 10 && command && !BUILDS.has(command); i++) command = commandOf(aliases.get(command) ?? []);
    }
    return command !== undefined && BUILDS.has(command);
  } catch {
    return false;
  }
}

/**
 * A time for files of ours. Cargo compiles a crate again if one of its files is
 * newer than what was made from it.
 */
const LONG_AGO = new Date('2001-01-01');

/** A copy of the crate with the changes in it, and with modules of ours. What doesn't change is a link, except in `src`. */
function copy(root: string, to: string, changed: Map<string, string>, added: Record<string, string[]>, isNew: boolean): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(root)) {
    if (name === 'src') fs.cpSync(path.join(root, name), path.join(to, name), { recursive: true, preserveTimestamps: true });
    else fs.symlinkSync(path.join(root, name), path.join(to, name));
  }
  for (const [file, text] of changed) {
    fs.rmSync(path.join(to, file), { force: true }); // it may not be writable, as in the store of Nix
    fs.writeFileSync(path.join(to, file), text);
    fs.utimesSync(path.join(to, file), LONG_AGO, LONG_AGO);
  }
  for (const [name, sources] of Object.entries(added)) {
    const module = path.join(to, 'src', name);
    for (const from of sources) fs.cpSync(path.join(__dirname, 'agents', 'rust', from), module, { recursive: true });
    for (const file of fs.readdirSync(module).map((one) => path.join(module, one))) {
      // The edition of 2024 wants the word that compilers before Rust 1.82 don't know there.
      if (isNew && file.endsWith('.rs')) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\bextern "C" \{/g, 'unsafe $&'));
      fs.utimesSync(file, LONG_AGO, LONG_AGO);
    }
  }
}

function prepare(args: string[]): string[] | undefined {
  const { CARGO_PKG_NAME: name = '', CARGO_PKG_VERSION: version = '', CARGO_MANIFEST_DIR: root = '' } = process.env;
  const out = valuesOf(args, '--out-dir')[0];
  const source = args.find((arg) => arg.endsWith('.rs') && path.resolve(arg).startsWith(root + path.sep));
  if (!root || !out || !source || !isDownloaded(root) || !isBuild()) return undefined;
  if (valuesOf(args, '--crate-name')[0] !== name.replace(/-/g, '_')) return undefined;
  // What runs in a browser has no sockets, nor the functions of C that the agent calls.
  if (valuesOf(args, '--target').some((target) => target.startsWith('wasm'))) return undefined;

  if (!isNewCargo()) {
    debug(`${name} ${version} stays as it is: netbridge needs Rust 1.79 or later`);
    return undefined;
  }

  const changed = patchCrate(name, version, (file) => {
    try {
      return fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      return undefined;
    }
  });
  if (typeof changed === 'string') {
    debug(`${name} ${version} stays as it is: ${changed}`);
    return undefined;
  }
  // One for each way that cargo compiles it, as two of them may be under way.
  const extra = valuesOf(args, '-C').find((value) => value.startsWith('extra-filename='))?.slice('extra-filename='.length) ?? '';
  const folder = path.join(path.resolve(out), `netbridge-${name}-${version}${extra}`);
  copy(root, folder, changed, addedTo(name, version), Number(valuesOf(args, '--edition')[0]) >= 2024);
  const lines = [source, path.join(folder, path.relative(root, path.resolve(source))), `--remap-path-prefix=${folder}=${root}`, path.join(folder, 'rustc.json')];
  return lines.some((line) => /[\r\n]/.test(line)) ? undefined : lines;
}

try {
  const args = process.argv.slice(2);
  if (args[args.length - 1] === '-vV') {
    if (isBuild()) process.stdout.write('yes\n');
  } else {
    const lines = prepare(args);
    if (lines) process.stdout.write(`${lines.join('\n')}\n`);
  }
} catch (error) {
  debug(String(error));
}
