#!/usr/bin/env node
/**
 * netbridge CLI
 *
 *   netbridge                run the dev command of the project in this folder
 *   netbridge <script>       run a script of package.json
 *   netbridge <command...>   run a command with HTTP capture enabled
 *   netbridge init           add a dev:netbridge script to package.json
 *   netbridge mcp            MCP server for coding agents (stdio)
 *
 * The options are in args.ts.
 */
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import { constants as osConstants } from 'os';
import * as path from 'path';
import * as readline from 'readline';
import * as tty from 'tty';
import { keepInChildren } from './children';
import { startCollector } from './collector';
import { parseAllowedHosts } from './collector/guard';
import { MockStore } from './collector/mocks';
import { parseArgs, printHelp } from './args';
import type { Options } from './args';
import { curlAgent, preloading } from './curl';
import { find, findCurl, pathForCommand, pathForDart, runsDart, withCurl } from './front';
import { isPreload, preloadPath } from './handover';
import { runInit } from './init';
import { BODY_LIMIT, parseBytes } from './limits';
import { runMcp } from './mcp';
import { openInBrowser } from './open';
import { devCommands, foldersWithApps, scriptCommand, scriptsOf, whyNot } from './project';
import type { Choice } from './project';
import { DartApps, dartAgent, newFolder } from './dart';
import { dotnetAgent, dotnetHooks } from './dotnet';
import { goEnv } from './go';
import { javaAgent, javaOptions } from './java';
import { isPhpClosed, phpCommand, phpEnv, removePhpCache, withoutPhp } from './php';
import { pythonAgent, pythonPath } from './python';
import { rubyEnv } from './ruby';
import { rustEnv } from './rust';
import { packageVersion } from './version';
import { LIMITS_URL } from './protocol';
import { quoteNodeOption, quoteWindowsArg, takeRequires, windowsProgram } from './quote';
import { say } from './say';

// ---------------------------------------------------------------------------
// What to run
// ---------------------------------------------------------------------------

const MAX_CHOICES = 9;

/** rl.question that resolves null when stdin closes (Ctrl+C / Ctrl+D). */
function askLine(rl: readline.Interface, query: string): Promise<string | null> {
  return new Promise((resolve) => {
    const onClose = () => resolve(null);
    rl.once('close', onClose);
    rl.question(query, (answer) => {
      rl.removeListener('close', onClose);
      resolve(answer);
    });
  });
}

/** Where there is something to run, if it isn't in this folder. */
function elsewhere(cwd: string, PATH: string): string | undefined {
  const folders = foldersWithApps(cwd, PATH);
  if (folders.length === 0) return undefined;
  return `But there is in ${folders.map((name) => `${name}/`).join(', ')}. Try:  cd ${folders[0]} && netbridge`;
}

/** Asks what to run. A command that was typed comes as one string, which the shell takes apart. */
async function askForCommand(cwd: string, likely: Choice[], where?: string): Promise<string[] | string | null> {
  const known = new Set(likely.map(({ command }) => command.join(' ')));
  const scripts = Object.entries(scriptsOf(cwd))
    .map(([name, from]) => ({ command: scriptCommand(cwd, name), from }))
    .filter(({ command }) => !known.has(command.join(' ')));
  const choices = [...likely, ...scripts].slice(0, MAX_CHOICES);

  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
  console.log(choices.length ? 'What should netbridge run?\n' : `There is nothing here that netbridge knows how to start. ${where ?? `Type a command, ${dim('e.g. node server.js or python app.py')}`}`);
  for (const [i, { command, from }] of choices.entries()) console.log(`  ${i + 1}) ${command.join(' ')}  ${dim(from)}`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => rl.close());
  try {
    for (;;) {
      const answer = await askLine(rl, choices.length ? `\nA number or any command [1]: ` : '\n› ');
      if (answer === null) return null;
      const trimmed = answer.trim();
      if (!/^\d*$/.test(trimmed)) return trimmed;
      const choice = choices[(trimmed ? Number(trimmed) : 1) - 1];
      if (choice) return choice.command;
      console.log(choices.length ? `  1 to ${choices.length}, or a command` : '  Type a command');
    }
  } finally {
    rl.close();
  }
}

/**
 * The words of a command to start, or a string for the shell. `said` is what to
 * tell of it, if that isn't what was typed.
 */
async function commandToRun(given: string[], cwd: string, PATH: string): Promise<{ command: string[] | string; said?: string }> {
  if (given.length === 0) {
    const likely = devCommands(cwd, PATH);
    if (likely.length === 1) return { command: likely[0].command, said: `${likely[0].command.join(' ')}  (from ${likely[0].from})` };
    if (!tty.isatty(0) || !tty.isatty(1)) {
      const which = likely.map(({ command }) => `\n  netbridge ${command.join(' ')}`).join('');
      fail(which ? `there is more than one thing to run here. Say which:${which}` : `there is nothing here that netbridge knows how to start. ${elsewhere(cwd, PATH) ?? 'Say what to run:  netbridge <command>'}`, 1);
    }
    const command = await askForCommand(cwd, likely, likely.length ? undefined : elsewhere(cwd, PATH));
    if (command === null) process.exit(130);
    return { command, said: typeof command === 'string' ? command : command.join(' ') };
  }
  const [word, ...args] = given;
  // `netbridge "npm run api & npm run web"`
  if (!args.length && /\s/.test(word) && !fs.existsSync(word)) return { command: word };
  // `netbridge dev`. A program by that name comes first if it is given arguments: `netbridge next build`.
  if (Object.hasOwn(scriptsOf(cwd), word) && (!args.length || whyNot(given, cwd, PATH))) {
    const command = scriptCommand(cwd, word, args);
    return { command, said: command.join(' ') };
  }
  // Windows has more to try than there is a file for: its shell says what is wrong.
  const reason = process.platform === 'win32' ? undefined : whyNot(given, cwd, PATH);
  if (reason) fail(reason, 127);
  return { command: given };
}

function fail(why: string, code: number): never {
  say(`[netbridge] ${why}`);
  process.exit(code);
}

/** A size from the environment; one that can't be read is reported, not obeyed. */
function sizeFromEnv(name: string): number | undefined {
  const given = process.env[name];
  if (!given) return undefined;
  const bytes = parseBytes(given);
  if (bytes === undefined) say(`[netbridge] ${name}=${given} is not a size (use e.g. 512KB or 2MB), so the default applies`);
  return bytes;
}

// ---------------------------------------------------------------------------
// Running the command
// ---------------------------------------------------------------------------

/**
 * PATH plus the project's node_modules/.bin folders, as npm scripts have it:
 * a globally installed `netbridge next dev` finds the project's next.
 */
function withLocalBins(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const dirs = (env[key] ?? '').split(path.delimiter).filter(Boolean);
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const bin = path.join(dir, 'node_modules', '.bin');
    if (!dirs.includes(bin) && fs.existsSync(bin)) dirs.push(bin);
    if (dir === path.dirname(dir)) break;
  }
  return { ...env, [key]: dirs.join(path.delimiter) };
}

/** The preload, and the environment that loads it, or the agent for Python, Ruby, .NET, Java, PHP, Go or Rust, into every process the command starts. And what `curl` in its scripts needs. */
function captureEnv(options: Options, port: number, token: string): { preload: string; env: NodeJS.ProcessEnv } {
  const { NODE_OPTIONS = '', BUN_INSPECT_PRELOAD: bunPreload } = process.env;
  const given = withLocalBins(process.env);
  const curl = given.PATH && findCurl(given.PATH);
  const library = curl ? curlAgent(curl, given) : undefined;
  const settings = {
    ...given,
    ...goEnv(__dirname, given.PATH),
    NETBRIDGE_PORT: String(port),
    NETBRIDGE_TOKEN: token,
    // This process says what there is to say.
    NETBRIDGE_QUIET: '1',
    // The files a call was made from are shown as seen from here.
    NETBRIDGE_CWD: process.cwd(),
    // Undefined takes out what a netbridge has set that this one runs under.
    NETBRIDGE_MOCKS_FILE: options.mocksFile,
    NETBRIDGE_OVERLAY: options.overlay ? '1' : undefined,
    ...(options.shared ? { NETBRIDGE_REDACT: undefined } : {}),
    // For curl.sh: the program that the library was tried with, and the library.
    NETBRIDGE_CURL: library && curl,
    NETBRIDGE_CURL_LIBRARY: library,
    // In bytes, so that agents need not know of units.
    NETBRIDGE_BODY_LIMIT: String(BODY_LIMIT),
    // That variable takes one file, so ours loads the one that was in there. One
    // that a netbridge around this one found is in here already.
    NETBRIDGE_BUN_PRELOAD: !bunPreload || isPreload(bunPreload) ? process.env.NETBRIDGE_BUN_PRELOAD : JSON.stringify([bunPreload]),
  };
  const { rest } = takeRequires(NODE_OPTIONS, isPreload);
  const preload = preloadPath(path.join(__dirname, 'preload.js'), settings);
  const env = {
    ...settings,
    // After the app's own: only behind Yarn's .pnp.cjs can Node read packages
    // that are still zipped.
    NODE_OPTIONS: `${rest} --require ${quoteNodeOption(preload)}`.trim(),
    // Bun leaves NODE_OPTIONS alone. It has a BUN_OPTIONS that would do too, but
    // programs built with `bun build --compile --aot` refuse to start with it.
    BUN_INSPECT_PRELOAD: preload,
    PYTHONPATH: pythonPath(pythonAgent(__dirname), process.env.PYTHONPATH),
    ...rubyEnv(__dirname, process.env),
    ...phpEnv(__dirname, process.env),
    DOTNET_STARTUP_HOOKS: dotnetHooks(dotnetAgent(__dirname), process.env.DOTNET_STARTUP_HOOKS),
    JAVA_TOOL_OPTIONS: javaOptions(javaAgent(__dirname), process.env.JAVA_TOOL_OPTIONS),
    ...rustEnv(__dirname, process.env),
  };
  return { preload, env };
}

/** Whether a terminal controls this process, whatever its stdin is. */
function hasTerminal(): boolean {
  try {
    fs.closeSync(fs.openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
}

/** Shorter ones can be guessed: nothing slows down who tries. */
const MIN_PASSWORD = 12;

/** The password for --shared. It leaves the environment, so that the app doesn't get it. */
function takePassword(isShared: boolean): string | undefined {
  const password = process.env.NETBRIDGE_PASSWORD;
  delete process.env.NETBRIDGE_PASSWORD;
  if (!isShared) return undefined;
  if (!password || password.length < MIN_PASSWORD) {
    fail(`--shared needs a password of at least ${MIN_PASSWORD} characters in NETBRIDGE_PASSWORD. The UI asks for it, with any user name`, 1);
  }
  return password;
}

/** Time a child gets to end by a Ctrl+C that may have reached it already. */
const SIGINT_GRACE_MS = 5000;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv[0] === 'init') {
    process.exit(runInit(process.cwd()));
  }
  if (argv[0] === 'mcp') {
    runMcp();
    return;
  }

  const options = parseArgs(argv);
  if (options === 'version') {
    console.log(packageVersion());
    process.exit(0);
  }
  if (options === 'help') {
    printHelp();
    process.exit(0);
  }
  if ('error' in options) fail(options.error, 1);
  const { mocksFile } = options;
  const password = takePassword(options.shared);

  const surroundings = withLocalBins(process.env);
  const { command: toStart, said } = await commandToRun(options.command, process.cwd(), surroundings.PATH ?? '');
  // One string goes through the shell; the words of a command stay exact.
  const shellCommand = typeof toStart === 'string' ? toStart : null;
  const command = typeof toStart === 'string' ? toStart.trim().split(/\s+/) : toStart;
  // For a person at a terminal: a program that runs this one may read what it prints.
  const talks = tty.isatty(2) && process.env.NETBRIDGE_QUIET !== '1';

  // Per-run secret: only processes launched here can post to /ingest.
  const token = randomBytes(24).toString('hex');
  sizeFromEnv('NETBRIDGE_BODY_LIMIT');
  let mocks: MockStore;
  try {
    mocks = new MockStore(mocksFile);
  } catch (err) {
    say(`[netbridge] ${(err as Error).message}`);
    process.exit(1);
  }
  mocks.watch();
  process.on('exit', removePhpCache);
  const collector = await startCollector(options.port, {
    exclude: options.hide,
    token,
    bufferLimit: sizeFromEnv('NETBRIDGE_BUFFER_LIMIT') || undefined,
    allowedHosts: parseAllowedHosts(process.env.NETBRIDGE_ALLOWED_HOSTS),
    mocks,
    password,
    host: options.host,
    command: shellCommand ?? command.join(' '),
    cwd: process.cwd(),
    onFirstCall: (call) => talks && say(`[netbridge] first call: ${call} → ${url}`),
    onUnseen: (client) => talks && say(`[netbridge] the app makes calls with ${client}, which netbridge can't see yet: ${LIMITS_URL}`),
  });
  const url = `http://localhost:${collector.port}`;
  const { preload, env } = captureEnv(options, collector.port, token);
  // For a command that is a script and sets NODE_OPTIONS in there, and for one that runs such scripts.
  keepInChildren(preload);
  const isClosed = isPhpClosed(command, __dirname);
  const php = isClosed ? { command, env: withoutPhp(process.env) } : phpCommand(command, __dirname);
  Object.assign(env, php.env);
  if (env.PATH) env.PATH = pathForCommand(command, env.PATH);
  if (env.PATH && env.NETBRIDGE_CURL_LIBRARY) env.PATH = withCurl(env.PATH);
  // A program in C or C++ gets the library from here, but nothing that it starts.
  // `curl` by its name is curl.sh by now, which loads it itself.
  const native = shellCommand || command[0] === 'curl' ? undefined : command[0].includes('/') ? command[0] : find(command[0], env.PATH ?? '');
  const library = native && curlAgent(native, env);
  if (library) env.LD_PRELOAD = preloading(library, env.LD_PRELOAD);

  // Dart takes no variable for that, but options.
  let dart: DartApps | undefined;
  let toRun = php.command;
  if (runsDart(command)) {
    const folder = newFolder();
    env.NETBRIDGE_DART = folder;
    dart = new DartApps({ folder, agent: dartAgent(__dirname), port: collector.port, token, mocks });
    process.on('exit', () => dart?.remove());
    if (!shellCommand) toRun = dart.command(command);
    if (toRun === command && env.PATH) env.PATH = pathForDart(env.PATH);
  }

  // On stderr: what the command prints may be piped into something else.
  if (said) say(`\n  running: ${said}`);
  say(`\n  netbridge v${packageVersion()}  UI  →  ${url}\n`);
  if (isClosed) say('  PHP may only open files in the folders of its setting open_basedir, so calls made in PHP will not show up.\n');
  if (options.shared) say('  shared: it asks for the password, is read-only and hides secrets that it knows by their name\n');
  if (options.host) say('  Other machines get to it too, without encryption. Put something with HTTPS in front of it.\n');
  if (options.open) openInBrowser(url);
  const rules = mocks.list();
  if (rules.length) {
    const on = rules.filter((r) => r.enabled).length;
    say(`  mocks: ${on} of ${rules.length} rule(s) enabled, from ${mocksFile}\n`);
  }

  // On Windows a bare command like `next`/`pnpm` resolves to a `.cmd` shim
  // that only runs through a shell, so the argv becomes one quoted command
  // line. Anything else starts directly: signals and arguments stay exact.
  const program = process.platform === 'win32' && !shellCommand ? windowsProgram(toRun[0], env) : toRun[0];
  // Never exit before the child does: handle the signal here and pass it on.
  // Terminals never send SIGTERM, SIGHUP reaches a child that is already gone
  // at worst, and nodemon restarts what it runs with SIGUSR2.
  let running = true;
  let code = 0;
  let { keepOpen } = options;
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGUSR2'] as const) {
    process.on(signal, () => {
      if (!running) process.exit(code);
      // Meant for netbridge as much as for the command: a closed terminal has
      // nobody left to press Ctrl+C.
      keepOpen = false;
      // Windows knows no other way to end a process, and throws at SIGHUP.
      child.kill(process.platform === 'win32' ? 'SIGTERM' : signal);
    });
  }
  // Ctrl+C in a terminal already reaches the child directly (it is in the
  // same foreground process group), and many dev servers read a second
  // SIGINT as "force quit", so it is only forwarded off-terminal (a parent
  // tool or `kill` signalling netbridge alone). With a terminal, but a stdin
  // that isn't one (concurrently pipes it), it could be either: the child
  // then gets it if it is still there a while later.
  // (Not process.stdin: opening it would take input away from the child.)
  const interactive = tty.isatty(0);
  const grace = !interactive && hasTerminal() ? SIGINT_GRACE_MS : 0;
  process.on('SIGINT', () => {
    if (!running) process.exit(code);
    // Who ends a command wants to be back at the prompt.
    keepOpen ??= false;
    if (interactive) return;
    setTimeout(() => {
      if (running) child.kill('SIGINT');
    }, grace);
  });

  // After the above, or a signal that comes right now ends netbridge alone.
  const child = shellCommand
    ? spawn(shellCommand, { stdio: 'inherit', env, shell: true })
    : program
      ? spawn(program, toRun.slice(1), { stdio: 'inherit', env })
      : spawn(toRun.map(quoteWindowsArg).join(' '), { stdio: 'inherit', env, shell: true });

  child.on('error', (err) => {
    fail(`failed to start ${command[0]}: ${err.message}`, 1);
  });

  child.on('exit', async (exitCode, signal) => {
    running = false;
    // A child killed by a signal reports it the shell way (SIGTERM → 143), so
    // scripts and CI see the failure instead of a success.
    code = signal ? 128 + (osConstants.signals[signal] ?? 0) : (exitCode ?? 0);
    await dart?.close();
    // A script is over before anyone has looked. A server was there for long enough.
    const isScript = !collector.hasServer();
    if (keepOpen ?? (talks && interactive && !process.env.CI && !signal && isScript && collector.size() > 0)) {
      say(`\n[netbridge] the command ended (${signal ?? `exit code ${code}`}). Its requests stay at ${url} until Ctrl+C.`);
      return;
    }
    await collector.close();
    if (talks && interactive && keepOpen === undefined && isScript && collector.size() === 0 && collector.unseen().length === 0) {
      say(`\n[netbridge] no HTTP calls seen. If there were some: ${LIMITS_URL}`);
    }
    process.exit(code);
  });
}

main().catch((err) => {
  say(`[netbridge] ${err.message}`);
  process.exit(1);
});
