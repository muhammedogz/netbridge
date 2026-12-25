/**
 * How our agent gets into a Rust app. A program has everything in one file and
 * reads no variable that would load something. But cargo compiles it with all
 * of its crates, and calls the program that RUSTC_WRAPPER names to do so. Ours
 * has rustc compile a changed copy of the crates that make and take HTTP
 * requests: see agents/rust/rustc.sh, rustc.ts and rust-patches.ts.
 *
 * What cargo has built without netbridge stays, and is used again without it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const WRAPPER = /[\\/]agents[\\/]rust[\\/]rustc-[0-9a-f]+\.sh$/;

/** The program for cargo to call. It is a shell file, so there is none on Windows. */
export function rustWrapper(dist: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const folder = path.join(dist, 'agents', 'rust');
  try {
    const name = fs.readdirSync(folder).find((file) => WRAPPER.test(path.join(folder, file)));
    return name && path.join(folder, name);
  } catch {
    return undefined;
  }
}

/** Whether that is the wrapper of a netbridge, of any version. */
export const isRustWrapper = (file: string): boolean => WRAPPER.test(file);

/** The wrapper that a config file of cargo names. The variable comes before it, so ours has to call that one. */
function configured(cwd: string, home: string): string | undefined {
  const folders: string[] = [];
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    folders.push(path.join(folder, '.cargo'));
    if (path.dirname(folder) === folder) break;
  }
  for (const folder of [...folders, home]) {
    for (const name of ['config', 'config.toml']) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(folder, name), 'utf8');
      } catch {
        continue;
      }
      const build = /^\s*\[\s*build\s*\]\s*(?:#.*)?$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text)?.[1] ?? '';
      const [, , found] = /^\s*rustc-wrapper\s*=\s*(["'])(.*?)\1/m.exec(build) ?? /^\s*build\.rustc-wrapper\s*=\s*(["'])(.*?)\1/m.exec(text) ?? [];
      // A path is from the folder that has `.cargo` in it. A name is looked for in the PATH.
      if (found !== undefined) return /[\\/]/.test(found) ? path.resolve(path.dirname(folder), found) : found;
    }
  }
  return undefined;
}

/** The variables that have cargo build with netbridge. */
export function rustEnv(dist: string, env: NodeJS.ProcessEnv, cwd = process.cwd()): NodeJS.ProcessEnv {
  const wrapper = rustWrapper(dist);
  if (!wrapper) return {};
  const { RUSTC_WRAPPER, CARGO_BUILD_RUSTC_WRAPPER, CARGO_HOME } = env;
  // Under another netbridge, that one knows what there was before.
  const given =
    RUSTC_WRAPPER !== undefined && isRustWrapper(RUSTC_WRAPPER)
      ? env.NETBRIDGE_RUSTC_WRAPPER
      : (RUSTC_WRAPPER ?? CARGO_BUILD_RUSTC_WRAPPER ?? configured(cwd, CARGO_HOME ?? path.join(os.homedir(), '.cargo')));
  // Cargo has this text in the names of all files it builds, so what is built under netbridge lies
  // next to what is built without it, and neither is ever taken for the other. The wrapper does the
  // same by what it says of the version, but only stable goes by that, from Rust 1.80 on at least,
  // and not for a cdylib.
  const others = env.__CARGO_DEFAULT_LIB_METADATA?.replace(/ ?netbridge-[0-9a-f]+/g, '');
  const id = /([0-9a-f]+)\.sh$/.exec(wrapper)?.[1];
  return {
    RUSTC_WRAPPER: wrapper,
    NETBRIDGE_RUSTC_WRAPPER: given || undefined,
    NETBRIDGE_NODE: process.execPath,
    // Else cargo keeps what the wrapper said of the version, and that is not the same for `cargo install`.
    CARGO_CACHE_RUSTC_INFO: '0',
    __CARGO_DEFAULT_LIB_METADATA: [others, `netbridge-${id}`].filter(Boolean).join(' '),
  };
}
