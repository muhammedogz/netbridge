/** Files as they are shown: by their path from where netbridge was started. */
import * as fs from 'fs';
import * as path from 'path';
import { mayUse } from './runtime';

/** What files and folders are called on disk, by the name they were asked for. */
const namesOnDisk = new Map<string, string>();

function nameOnDisk(file: string): string {
  let name = namesOnDisk.get(file);
  if (name === undefined) {
    name = file;
    try {
      if (mayUse({ name: 'read', path: file })) name = fs.realpathSync.native(file);
    } catch {
      /* it is gone, or on a drive that doesn't tell */
    }
    namesOnDisk.set(file, name);
  }
  return name;
}

const isOutside = (name: string) => name.startsWith('..') || path.isAbsolute(name);

/**
 * The path of a file as seen from a folder, with forward slashes. On Windows
 * the folder can go by another name than the files in it: a short one, such as
 * `C:\Users\RUNNER~1`, or the one of a link.
 */
export function pathFrom(folder: string, file: string): string {
  let name = path.relative(folder, file);
  if (process.platform === 'win32' && isOutside(name)) {
    const other = path.relative(nameOnDisk(folder), nameOnDisk(file));
    if (!isOutside(other)) name = other;
  }
  return name.split(path.sep).join('/');
}
