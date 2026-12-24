/**
 * How Ruby is made to load our agent: by an option in RUBYOPT, which it reads
 * whenever it starts.
 */
import * as fs from 'fs';
import * as path from 'path';

/** What goes to the front of a variable. */
interface Part {
  name: 'RUBYOPT' | 'RUBYLIB';
  front: string;
}

/** The agent is loaded by its path, or by the name of a file in the folder that is in RUBYLIB. */
const ENTRY = '_netbridge.rb';
const BY_NAME = '-rEnglish';

/** What loads the agent in `dist`. */
export function rubyAgent(dist: string): Part[] {
  const folder = path.join(dist, 'agents', 'ruby').replace(/\\/g, '/');
  const option = `-r${folder}/${ENTRY}`;
  // No sign keeps a path with a space together in there. See English.rb for the other way.
  if (!/\s/.test(option)) return [{ name: 'RUBYOPT', front: `${option} ` }];
  return [
    { name: 'RUBYOPT', front: `${BY_NAME} ` },
    { name: 'RUBYLIB', front: `${folder}/lib${path.delimiter}` },
  ];
}

const isAgent = (folder: string) => folder !== '' && fs.existsSync(path.join(folder, '..', ENTRY));

/** Whether a value of that variable has an agent in it, of any version of netbridge. */
export const hasRubyAgent = (name: Part['name'], value: string): boolean =>
  name === 'RUBYLIB' ? value.split(path.delimiter).some(isAgent) : value.split(/\s+/).some((option) => option === BY_NAME || option.endsWith(`/${ENTRY}`));

/** Both variables with the agent in `dist` in front, in place of the one of a netbridge that this one runs under. */
export function rubyEnv(dist: string, { RUBYOPT = '', RUBYLIB = '' }: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const folders = RUBYLIB.split(path.delimiter);
  const byName = folders.some(isAgent);
  const options = RUBYOPT.split(/\s+/).filter((option) => !option.endsWith(`/${ENTRY}`) && !(byName && option === BY_NAME));
  const given = { RUBYOPT: options.join(' '), RUBYLIB: byName ? folders.filter((folder) => !isAgent(folder)).join(path.delimiter) : RUBYLIB };
  for (const { name, front } of rubyAgent(dist)) given[name] = (front + given[name]).trim();
  return { RUBYOPT: given.RUBYOPT, RUBYLIB: given.RUBYLIB || undefined };
}
