/**
 * How an app on Flutter is made to load our agent. There is no way to add code
 * to one that runs on a phone, so Flutter gets another file to start: one that
 * loads the agent and calls the main() of the app. It is in a folder of ours.
 * The project stays as it is.
 */
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { BODY_LIMIT } from './limits';

/** What makes no app that we could be in: one without a VM service, or a page in a browser. */
const NOT_OURS = /^--(?:release|profile|jit-release|use-application-binary|wasm)\b/;
const IS_WEB = /^(?:chrome|edge|web-server|web-javascript)$/;

/** The value of an option, as `-t file`, `--target file` or `--target=file`, and where it is. */
function optionOf(words: string[], names: string[]): { value?: string; at: number; length: number } | undefined {
  for (let i = 0; i < words.length; i++) {
    for (const name of names) {
      if (words[i] === name) return { value: words[i + 1], at: i, length: 2 };
      if (name.startsWith('--') && words[i].startsWith(`${name}=`)) return { value: words[i].slice(name.length + 1), at: i, length: 1 };
      if (/^-\w$/.test(name) && words[i].startsWith(name) && !words[i].startsWith('--')) return { value: words[i].slice(2), at: i, length: 1 };
    }
  }
  return undefined;
}

/** The file by the name that the app itself has for it. By another one Dart would load it twice. */
function uriOf(file: string, project: string): string {
  const inLib = path.relative(path.join(project, 'lib'), file);
  const name = /^name:\s*["']?(\w+)/m.exec(fs.readFileSync(path.join(project, 'pubspec.yaml'), 'utf8'))?.[1];
  if (!name || inLib.startsWith('..') || path.isAbsolute(inLib)) return pathToFileURL(file).href;
  return `package:${name}/${inLib.split(path.sep).map(encodeURIComponent).join('/')}`;
}

/** In a string of Dart a dollar has a meaning. */
const quoted = (text: string) => `'${text.replace(/[\\'$]/g, '\\$&')}'`;

/** `flutter run` with our file in place of that of the app, also behind `fvm` or `puro`. Any other command stays as it is. */
export function flutterCommand(command: string[], folder: string, agent: string, cwd = process.cwd()): string[] {
  const at = command.findIndex((word) => /^flutter(?:\.bat)?$/i.test(path.basename(word)));
  if (at < 0 || at > 1 || (at === 1 && !/^(?:fvm|puro)(?:\.\w+)?$/i.test(path.basename(command[0])))) return command;
  const run = command.findIndex((word, i) => i > at && !word.startsWith('-'));
  if (command[run] !== 'run') return command;
  const words = command.slice(run + 1);
  const device = optionOf(words, ['-d', '--device-id'])?.value ?? '';
  if (words.some((word) => NOT_OURS.test(word)) || IS_WEB.test(device) || words.some((word) => /^--vmservice-out-file\b/.test(word))) return command;
  const target = optionOf(words, ['-t', '--target']);
  const main = path.resolve(cwd, target?.value ?? path.join('lib', 'main.dart'));
  if (!fs.existsSync(main) || !fs.existsSync(path.join(cwd, 'pubspec.yaml'))) return command;
  // Flutter reads a folder's sources from where they are, and a path into node_modules can be a link.
  const start = pathToFileURL(path.join(fs.realpathSync(agent), 'flutter.dart')).href;
  const file = path.join(folder, 'main.dart');
  fs.writeFileSync(
    file,
    `// Made by netbridge for this run.
import ${quoted(start)} as netbridge;
import ${quoted(uriOf(main, cwd))} as app;

dynamic main(List<String> args) {
  final Function run = app.main;
  return netbridge.start(${BODY_LIMIT}, () => run is dynamic Function(List<String>) ? run(args) : run());
}
`
  );
  if (target) words.splice(target.at, target.length);
  return [...command.slice(0, run + 1), `--target=${file}`, `--vmservice-out-file=${path.join(folder, 'vm-flutter.txt')}`, ...words];
}
