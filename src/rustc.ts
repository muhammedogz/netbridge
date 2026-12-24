/**
 * Prepares a crate for agents/rust/rustc.sh, which runs this with the arguments
 * that cargo has for rustc: it makes a copy of the source with netbridge in it.
 * It prints four lines: the source file as cargo has it, the one of the copy, an
 * option that has messages name the first one, and a file for what rustc says.
 * Or nothing, and then the crate is compiled as it is.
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

/** `cargo install` puts what it builds in a place where it stays. */
function isInstall(): boolean {
  try {
    const args = process.platform === 'linux' ? fs.readFileSync(`/proc/${process.env.NETBRIDGE_CARGO_PID}/cmdline`, 'utf8').split('\0') : spawnSync('ps', ['-o', 'args=', '-p', String(process.env.NETBRIDGE_CARGO_PID)], { encoding: 'utf8' }).stdout.split(' ');
    return args.slice(1).find((arg) => !/^[-+]/.test(arg)) === 'install';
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
  if (!root || !out || !source || !isDownloaded(root) || isInstall()) return undefined;
  if (valuesOf(args, '--crate-name')[0] !== name.replace(/-/g, '_')) return undefined;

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
  const lines = prepare(process.argv.slice(2));
  if (lines) process.stdout.write(`${lines.join('\n')}\n`);
} catch (error) {
  debug(String(error));
}
