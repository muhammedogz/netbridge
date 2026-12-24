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

/** Folders that hold no app of their own. */
const FOLDERS_LEFT_OUT = /^(?:\.|node_modules$|vendor$|venv$|dist$|build$|target$|out$|tests?$|docs?$|examples?$)/;

/**
 * What starts the app while one works on it. The first that finds something
 * decides: the project's own way or that of its framework, then a target of a
 * Makefile, then a file with a name that says it is the start. There can be
 * several, such as a backend and the scripts for its pages.
 */
export function devCommands(cwd: string, PATH = process.env.PATH ?? ''): Choice[] {
  const project = new Project(cwd, PATH);
  for (const look of [ofFramework, ofMakefile, ofFile]) {
    const found = look(project);
    if (found.length) return found;
  }
  return [];
}

/** The folders right below that have something to run, for a folder that hasn't. */
export function foldersWithApps(cwd: string, PATH = process.env.PATH ?? ''): string[] {
  return namesIn(cwd)
    .filter((name) => !FOLDERS_LEFT_OUT.test(name) && ofFramework(new Project(path.join(cwd, name), PATH)).length > 0)
    .slice(0, 5);
}

const WINDOWS = process.platform === 'win32';

class Project {
  constructor(
    readonly cwd: string,
    private readonly PATH: string
  ) {}

  has(name: string): boolean {
    return fs.existsSync(path.join(this.cwd, name));
  }

  text(name: string): string {
    return read(path.join(this.cwd, name));
  }

  names(folder = '.'): string[] {
    return namesIn(path.join(this.cwd, folder));
  }

  isProgram(name: string): boolean {
    return isProgram(path.join(this.cwd, name));
  }

  /** The first of these programs that is installed. */
  installed(...names: string[]): string | undefined {
    return names.find((name) => find(name, this.PATH));
  }

  /** `./gradlew` if the project brings its own Gradle. */
  wrapper(name: string, other: string): string {
    if (!this.has(WINDOWS ? `${name}.${name === 'mvnw' ? 'cmd' : 'bat'}` : name)) return other;
    return WINDOWS ? `.\\${name}` : `./${name}`;
  }

  /** How to run a program of the project's Python packages, or Python itself. */
  python(program = 'python'): string[] {
    const own = ['.venv', 'venv'].map((folder) => path.join(folder, WINDOWS ? `Scripts/${program}.exe` : `bin/${program}`)).find((file) => this.has(file));
    if (own) return [own];
    if (this.has('uv.lock')) return ['uv', 'run', program];
    if (this.has('poetry.lock')) return ['poetry', 'run', program];
    if (this.has('Pipfile.lock')) return ['pipenv', 'run', program];
    return [program === 'python' ? (this.installed('python', 'python3') ?? 'python') : program];
  }
}

function ofFramework(project: Project): Choice[] {
  // Rails has this one start all there is.
  if (!WINDOWS && project.isProgram('bin/dev')) return [{ command: ['bin/dev'], from: 'bin/dev' }];

  const found: Choice[] = [];
  const add = (from: string, ...command: string[]) => found.push({ command, from });
  const { cwd } = project;

  // PHP comes first: `composer run dev` of Laravel also starts the script of package.json.
  const composer = project.text('composer.json');
  if (composer) {
    let scripts: Record<string, unknown> = {};
    try {
      scripts = JSON.parse(composer).scripts ?? {};
    } catch {
      /* not one that says what to run */
    }
    if (scripts.dev) return [{ command: ['composer', 'run', 'dev'], from: 'composer.json' }];
    if (project.has('artisan')) add('artisan', 'php', 'artisan', 'serve');
    else if (scripts.start) add('composer.json', 'composer', 'run', 'start');
    else if (project.has('public/index.php')) {
      if (project.has('bin/console') && project.installed('symfony')) add('bin/console', 'symfony', 'serve');
      else add('public/index.php', 'php', '-S', 'localhost:8000', '-t', 'public');
    }
  }

  const scripts = scriptsOf(cwd);
  const script = ['dev', 'start:dev', 'develop', 'start'].find((name) => scripts[name]);
  if (script) add('package.json', ...scriptCommand(cwd, script));

  if (project.has('bin/rails')) add('bin/rails', ...(WINDOWS ? ['ruby', 'bin/rails'] : ['bin/rails']), 'server');
  else if (project.has('config.ru')) add('config.ru', ...(project.has('Gemfile') ? ['bundle', 'exec'] : []), /\bpuma\b/.test(project.text('Gemfile')) ? 'puma' : 'rackup');

  if (project.has('manage.py')) add('manage.py', ...project.python(), 'manage.py', 'runserver');
  else {
    const packages = project.text('pyproject.toml') + project.text('requirements.txt') + project.text('Pipfile');
    // Both look for the app themselves, in the files that it usually is in.
    if (/(?:^\W*|["'])fastapi\b/im.test(packages)) {
      const main = ['main.py', 'app.py', 'api.py', 'app/main.py', 'app/app.py', 'app/api.py'].find((file) => project.has(file));
      if (main && (/\bfastapi(?:-cli|\[(?:standard|all))/i.test(packages) || project.installed('fastapi'))) add(main, ...project.python('fastapi'), 'dev');
      else if (main) add(main, ...project.python('uvicorn'), `${main.replace(/\.py$/, '').replace(/\//g, '.')}:app`, '--reload');
    } else if (/(?:^\W*|["'])flask\b/im.test(packages) && ['app.py', 'wsgi.py', 'app/__init__.py'].some((file) => project.has(file))) {
      add('Flask', ...project.python('flask'), ...(project.has('app.py') || project.has('wsgi.py') ? [] : ['--app', 'app']), 'run', '--debug');
    }
  }

  const gradle = project.text('build.gradle') + project.text('build.gradle.kts');
  if (/org\.springframework\.boot/.test(gradle)) add('build.gradle', project.wrapper('gradlew', 'gradle'), 'bootRun');
  else if (/\bio\.quarkus\b/.test(gradle)) add('build.gradle', project.wrapper('gradlew', 'gradle'), 'quarkusDev');
  else if (/\bio\.ktor\.plugin\b|\bio\.micronaut\.application\b|\bapplication\b/.test(gradle)) add('build.gradle', project.wrapper('gradlew', 'gradle'), 'run');
  const pom = project.text('pom.xml');
  if (/spring-boot-maven-plugin/.test(pom)) add('pom.xml', project.wrapper('mvnw', 'mvn'), 'spring-boot:run');
  else if (/quarkus-maven-plugin/.test(pom)) add('pom.xml', project.wrapper('mvnw', 'mvn'), 'quarkus:dev');

  const dotnet = project.names().find((name) => /\.(?:cs|fs|vb)proj$/.test(name));
  if (dotnet && /Microsoft\.NET\.Sdk\.(?:Web|BlazorWebAssembly|Worker)/.test(project.text(dotnet))) add(dotnet, 'dotnet', 'watch');

  if (project.has('go.mod')) {
    const commands = project.names('cmd').filter((name) => project.has(`cmd/${name}/main.go`));
    if (project.has('.air.toml')) add('.air.toml', 'air');
    else if (project.has('main.go')) add('main.go', 'go', 'run', '.');
    else for (const name of commands) add(`cmd/${name}`, 'go', 'run', `./cmd/${name}`);
  }
  if (project.has('Cargo.toml') && project.has('src/main.rs')) add('Cargo.toml', 'cargo', 'run');

  if (/^\s+sdk:\s*flutter\b/m.test(project.text('pubspec.yaml'))) add('pubspec.yaml', 'flutter', 'run');
  else if (project.has('pubspec.yaml') && project.has('bin/server.dart')) add('bin/server.dart', 'dart', 'run', 'bin/server.dart');
  return found;
}

/** Targets that start an app, by their usual names. */
function ofMakefile(project: Project): Choice[] {
  for (const [files, program] of [[['Makefile', 'makefile', 'GNUmakefile'], 'make'], [['justfile', 'Justfile', '.justfile'], 'just']] as const) {
    const file = files.find((name) => project.names().includes(name));
    if (!file) continue;
    const text = project.text(file);
    const target = ['dev', 'serve', 'start', 'run'].find((name) => new RegExp(`^${name}(?: +(?![?+!]?=)[^:\n]*)?:(?!:?=)`, 'm').test(text));
    if (target && !/\bnetbridge\b/.test(text)) return [{ command: [program, target], from: file }];
  }
  return [];
}

/** Files that are the start of an app by their name, and what runs them. */
const STARTS: [string[], (project: Project) => string[]][] = [
  [['server.ts', 'main.ts', 'index.ts', 'src/server.ts', 'src/main.ts'], typescript],
  [['server.js', 'main.js', 'app.js', 'index.js', 'server.mjs', 'main.mjs', 'index.mjs', 'src/server.js', 'src/main.js'], () => ['node']],
  [['main.py', 'app.py', 'server.py'], (project) => project.python()],
  [['main.rb', 'app.rb', 'server.rb'], (project) => (project.has('Gemfile') ? ['bundle', 'exec', 'ruby'] : ['ruby'])],
];

function typescript(project: Project): string[] {
  if (project.has('deno.json') || project.has('deno.jsonc')) return ['deno', 'run', '-A'];
  if (project.has('bun.lock') || project.has('bun.lockb')) return ['bun'];
  return project.has('node_modules/.bin/tsx') ? ['tsx'] : ['node'];
}

function ofFile(project: Project): Choice[] {
  const found: Choice[] = [];
  for (const [files, starter] of STARTS) {
    const file = files.find((name) => project.has(name));
    if (file) found.push({ command: [...starter(project), file], from: file });
  }
  if (project.has('index.php')) found.push({ command: ['php', '-S', 'localhost:8000'], from: 'index.php' });
  return found;
}

/** What starts a file that is no program by itself. */
const STARTERS: [RegExp, string][] = [
  [/\.[cm]?js$/, 'node'],
  [/\.[cm]?tsx?$/, 'npx tsx'],
  [/\.py$/, 'python'],
  [/\.rb$/, 'ruby'],
  [/\.php$/, 'php'],
  [/\.go$/, 'go run'],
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
