/**
 * What there is to run in a folder, so that `netbridge` alone is enough, and
 * what somebody may have meant by a command that doesn't exist.
 */
import * as fs from 'fs';
import * as path from 'path';
import { find, isProgram } from './front';
import { detectPackageManager } from './init';

/** A command that the project has, and where it is from. */
export interface Choice {
  command: string[];
  from: string;
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function namesIn(folder: string): string[] {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

/** The scripts in package.json, but those that start netbridge by themselves. */
export function scriptsOf(cwd: string): Record<string, string> {
  try {
    const { scripts = {} } = JSON.parse(read(path.join(cwd, 'package.json')));
    return Object.fromEntries(Object.entries(scripts).filter((one): one is [string, string] => typeof one[1] === 'string' && !/\bnetbridge\b/.test(one[1])));
  } catch {
    return {};
  }
}

/** The command that runs a script of package.json. */
export function scriptCommand(cwd: string, name: string, args: string[] = []): string[] {
  const manager = detectPackageManager(cwd);
  if (manager === 'yarn') return ['yarn', name, ...args];
  // npm takes options for its own.
  return [manager, 'run', name, ...(manager === 'npm' && args.length ? ['--'] : []), ...args];
}

/** What starts the app while one works on it. There can be several, such as a backend and the scripts for its pages. */
export function devCommands(cwd: string, PATH = process.env.PATH ?? ''): Choice[] {
  const has = (name: string) => fs.existsSync(path.join(cwd, name));
  const text = (name: string) => read(path.join(cwd, name));
  const windows = process.platform === 'win32';
  const first = (names: string[]) => names.find((name) => find(name, PATH)) ?? names[0];

  // Rails has this one start all there is.
  if (!windows && isProgram(path.join(cwd, 'bin', 'dev'))) return [{ command: ['bin/dev'], from: 'bin/dev' }];

  const found: Choice[] = [];
  const add = (from: string, ...command: string[]) => found.push({ command, from });
  const scripts = scriptsOf(cwd);
  const script = ['dev', 'start:dev', 'develop', 'start'].find((name) => scripts[name]);
  if (script) add('package.json', ...scriptCommand(cwd, script));

  if (has('bin/rails')) add('bin/rails', ...(windows ? ['ruby', 'bin/rails'] : ['bin/rails']), 'server');
  if (has('manage.py')) {
    const own = ['.venv', 'venv'].map((folder) => path.join(folder, windows ? 'Scripts/python.exe' : 'bin/python')).find(has);
    add('manage.py', own ?? first(['python', 'python3']), 'manage.py', 'runserver');
  }

  const gradle = text('build.gradle') + text('build.gradle.kts');
  const wrapper = (name: string, other: string) => (has(windows ? `${name}.${name === 'mvnw' ? 'cmd' : 'bat'}` : name) ? (windows ? `.\\${name}` : `./${name}`) : other);
  if (/org\.springframework\.boot/.test(gradle)) add('build.gradle', wrapper('gradlew', 'gradle'), 'bootRun');
  else if (/\bio\.ktor\.plugin\b|\bapplication\b/.test(gradle)) add('build.gradle', wrapper('gradlew', 'gradle'), 'run');
  if (/spring-boot-maven-plugin/.test(text('pom.xml'))) add('pom.xml', wrapper('mvnw', 'mvn'), 'spring-boot:run');

  const project = namesIn(cwd).find((name) => /\.(?:cs|fs|vb)proj$/.test(name));
  if (project && /Microsoft\.NET\.Sdk\.(?:Web|BlazorWebAssembly|Worker)/.test(text(project))) add(project, 'dotnet', 'watch');

  if (/^\s+sdk:\s*flutter\b/m.test(text('pubspec.yaml'))) add('pubspec.yaml', 'flutter', 'run');
  else if (has('pubspec.yaml') && has('bin/server.dart')) add('bin/server.dart', 'dart', 'run', 'bin/server.dart');
  return found;
}

/** What starts a file that is no program by itself. */
const STARTERS: [RegExp, string][] = [
  [/\.[cm]?js$/, 'node'],
  [/\.[cm]?tsx?$/, 'npx tsx'],
  [/\.py$/, 'python'],
  [/\.rb$/, 'ruby'],
  [/\.dart$/, 'dart run'],
  [/\.jar$/, 'java -jar'],
  [/\.(?:ba)?sh$/, 'bash'],
];

/** How many letters have to change, for words that are alike. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Why a command can't be started, with what may have been meant. Undefined if it can. */
export function whyNot([word, ...args]: string[], cwd: string, PATH: string): string | undefined {
  const file = path.resolve(cwd, word);
  if (word.includes('/') ? isProgram(file) : find(word, PATH)) return undefined;
  const mean = (command: string) => `Did you mean:  netbridge ${[command, ...args].join(' ')}`;
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    const starter = STARTERS.find(([ending]) => ending.test(word))?.[1];
    return starter ? `${word} is a file, not a command. ${mean(`${starter} ${word}`)}` : `${word} can't be executed. Try:  chmod +x ${word}`;
  }
  const known = [...Object.keys(scriptsOf(cwd)), ...namesIn(path.join(cwd, 'node_modules', '.bin'))];
  const near = known.map((name) => ({ name, far: distance(name, word) })).sort((a, b) => a.far - b.far)[0];
  return `command not found: ${word}${near && near.far <= Math.min(2, word.length / 2) ? `. ${mean(near.name)}` : ''}`;
}
