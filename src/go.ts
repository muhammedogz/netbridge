/**
 * How Go is made to build our agent into an app. A program in Go reads no
 * variable that could load code, but the go command that builds it takes files
 * to add to the standard library, by its option -overlay. So a `go` of ours is
 * in front of the PATH. It works out these files (see go-overlay.ts) and starts
 * the real one with that option.
 */
import * as fs from 'fs';
import * as path from 'path';

const isFront = (folder: string) => /[\\/]dist[\\/]+agents[\\/]+go[\\/]+bin[\\/]*$/.test(folder);

function isProgram(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The PATH with our `go` in front, if there is one to stand in front of, and the variable that this needs. */
export function goEnv(dist: string, PATH: string | undefined): NodeJS.ProcessEnv {
  const front = path.join(dist, 'agents', 'go', 'bin');
  // Windows starts no file like ours, and a PATH takes no folder with a colon in its name.
  if (!PATH || process.platform === 'win32' || /[:"\\]/.test(front)) return {};
  // Without that of a netbridge which this one runs under.
  const folders = PATH.split(path.delimiter).filter((folder) => !isFront(folder));
  const hasGo = folders.some((folder) => isProgram(path.join(folder, 'go')));
  if (!hasGo || !isProgram('/bin/bash') || !isProgram(path.join(front, 'go'))) return {};
  return { PATH: [front, ...folders].join(path.delimiter), NETBRIDGE_NODE: process.execPath };
}
