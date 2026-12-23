/**
 * How Python is made to load our agent: by a folder in PYTHONPATH with a
 * sitecustomize.py in it, which Python imports whenever it starts.
 */
import * as fs from 'fs';
import * as path from 'path';

/** The folder of the agent, in the package that this file is in. */
export const pythonAgent = (dist: string): string => path.join(dist, 'agents', 'python');

/** Whether that is the folder of an agent, of any version of netbridge. */
const isAgent = (folder: string) => folder !== '' && fs.existsSync(path.join(folder, '_netbridge'));

/** Whether a PYTHONPATH has an agent in it. */
export const hasAgent = (value: string): boolean => value.split(path.delimiter).some(isAgent);

/** PYTHONPATH with `agent` in front, in place of the one of a netbridge that this one runs under. */
export function pythonPath(agent: string, given = ''): string {
  // An empty one would mean the current folder.
  const others = given ? given.split(path.delimiter).filter((folder) => !isAgent(folder)) : [];
  return [agent, ...others].join(path.delimiter);
}
