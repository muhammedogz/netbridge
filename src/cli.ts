#!/usr/bin/env node
/**
 * netbridge CLI
 *
 *   netbridge -- <command...>     run a command with HTTP capture enabled
 *   netbridge <command...>        same (the -- is optional)
 *   netbridge init                add a dev:netbridge script to package.json
 *   netbridge mcp                 MCP server for coding agents (stdio)
 *   netbridge --port 4500 -- ...  pick the UI port
 *   netbridge --exclude X -- ...  start the UI with urls containing X hidden
 *   netbridge --mocks F -- ...    load and save mock rules in file F
 *   netbridge --overlay -- ...    show the netbridge bubble on the app's pages
 *   netbridge --keep-open -- ...  keep the UI up after the command ends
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
import { pathForCommand, pathForDart, runsDart } from './front';
import { isPreload, preloadPath } from './handover';
import { detectProject, runInit, runScriptCommand } from './init';
import { BODY_LIMIT, parseBytes } from './limits';
import { runMcp } from './mcp';
import { DEFAULT_PORT } from './protocol';
import { DartApps, dartAgent, newFolder } from './dart';
import { dotnetAgent, dotnetHooks } from './dotnet';
import { javaAgent, javaOptions } from './java';
import { pythonAgent, pythonPath } from './python';
import { rubyEnv } from './ruby';
import { packageVersion } from './version';
import { quoteNodeOption, quoteWindowsArg, takeRequires, windowsProgram } from './quote';
import { say } from './say';

function printHelp(): void {
  console.log(`netbridge ${packageVersion()} — the network tab your server never had

Usage:
  netbridge [options] [--] <command...>   run command with HTTP capture
  netbridge [options]                     pick what to run interactively (TTY)
  netbridge init                          add dev:netbridge script to package.json
  netbridge mcp                           MCP server for coding agents (stdio):
                                          claude mcp add netbridge -- npx -y netbridge mcp

Options:
  -v, --version          print the netbridge version
  -p, --port N           UI port (default ${DEFAULT_PORT}, next free one if busy;
                         0 picks any free port)
  --exclude PATTERN      open the UI with requests whose url contains PATTERN
                         hidden; also takes filter terms such as method:options.
                         Repeatable. View only: everything is still captured.
  --mocks FILE           load mock rules from FILE (a JSON array) and save
                         every change made in the UI or over the API back to it
  --overlay              add a small netbridge bubble to the app's HTML pages
                         (opt-in: it appends a script tag to each page)
  --keep-open            keep the UI up after the command ends, until Ctrl+C.
                         For scripts and test runs, which are over too soon to
                         look at

Examples:
  netbridge -- next dev
  netbridge -- pnpm dev
  netbridge --keep-open -- node scripts/import.js
  netbridge -- python manage.py runserver
  netbridge -- bin/rails server
  netbridge -- dotnet watch
  netbridge -- ./gradlew bootRun
  netbridge -- dart run bin/server.dart
  netbridge -- flutter run
  netbridge --port 5000 -- node server.js
  netbridge --exclude localhost:4318 -- pnpm dev

Environment:
  NETBRIDGE_BODY_LIMIT   body kept per request and per response, e.g. 1MB
                         (default 256KB, at most 32MB)
  NETBRIDGE_BUFFER_LIMIT total bodies+headers kept before the oldest requests
                         are dropped (default 256MB)
  NETBRIDGE_REDACT=0     disable redaction of auth/cookie headers
  NETBRIDGE_QUIET=1      suppress per-process capture banner
  NETBRIDGE_ALLOWED_HOSTS  extra host names the UI may be opened under, comma-
                         separated (remote dev proxies such as Codespaces)`);
}

// ---------------------------------------------------------------------------
// Interactive start — bare `netbridge` on a terminal asks what to run instead
// of dumping help. Offers the project's package.json scripts (netbridge-
// wrapping ones excluded to avoid recursion) or any free-form command.
// ---------------------------------------------------------------------------

const MAX_CHOICES = 9;

function runnableScripts(cwd: string): { name: string; command: string }[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    return Object.entries(pkg.scripts ?? {})
      .filter((e): e is [string, string] => typeof e[1] === 'string' && !/\bnetbridge\b/.test(e[1]))
      .map(([name, command]) => ({ name, command }));
  } catch {
    return [];
  }
}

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

async function promptForCommand(cwd: string): Promise<string | null> {
  const { packageManager } = detectProject(cwd);
  const run = (name: string) => runScriptCommand(packageManager, name);
  const scripts = runnableScripts(cwd)
    // `dev` first — it is what people almost always want to wrap.
    .sort((a, b) => Number(b.name === 'dev') - Number(a.name === 'dev'))
    .slice(0, MAX_CHOICES);

  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
  console.log('netbridge — what should it run?\n');
  scripts.forEach((s, i) => {
    console.log(`  ${i + 1}) ${run(s.name)}  ${dim(`— ${s.command}`)}`);
  });
  console.log(
    scripts.length
      ? `\n  …or type any command ${dim('(e.g. node server.js)')}`
      : `  no package.json scripts found here — type the command to run ${dim('(e.g. node server.js)')}`
  );

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => rl.close());
  try {
    for (;;) {
      const hint = scripts.length ? ' [1]' : '';
      const answer = await askLine(rl, `\n› command${hint}: `);
      if (answer === null) return null;
      const trimmed = answer.trim();
      if (!trimmed) {
        if (scripts.length) return run(scripts[0].name);
        continue;
      }
      if (/^\d+$/.test(trimmed)) {
        const idx = Number(trimmed) - 1;
        if (idx >= 0 && idx < scripts.length) return run(scripts[idx].name);
        console.log(scripts.length ? `  pick 1–${scripts.length}, or type a command` : '  type a command');
        continue;
      }
      return trimmed;
    }
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface Options {
  port: number;
  exclude: string[];
  mocksFile?: string;
  overlay: boolean;
  keepOpen: boolean;
  /** The command to run; empty to ask for one. */
  command: string[];
}

/**
 * Options come first, in any order; the command starts at `--` or at the
 * first word that isn't one of them. A string is an error message.
 */
function parseArgs(argv: string[]): Options | 'help' | 'version' | { error: string } {
  const options: Options = { port: DEFAULT_PORT, exclude: [], overlay: false, keepOpen: false, command: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      options.command = argv.slice(i + 1);
      break;
    }
    if (!arg.startsWith('-')) {
      options.command = argv.slice(i);
      break;
    }
    // `--port 4500` or `--port=4500`
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const value = () => (eq > 0 ? arg.slice(eq + 1) : argv[++i]);
    switch (name) {
      case '-h':
      case '--help':
        return 'help';
      case '-v':
      case '--version':
        return 'version';
      case '-p':
      case '--port': {
        const given = value();
        options.port = given ? Number(given) : Number.NaN;
        if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
          return { error: 'invalid --port value' };
        }
        break;
      }
      case '--exclude': {
        const pattern = value();
        // A single filter term: a leading "-" means the value is missing (or
        // would read as a double negation), whitespace would split it in two.
        if (!pattern || pattern.startsWith('-') || /\s/.test(pattern)) {
          return { error: 'invalid --exclude value (one pattern, no spaces), e.g. --exclude localhost:4318' };
        }
        options.exclude.push(pattern);
        break;
      }
      case '--mocks': {
        const file = value();
        if (!file || file.startsWith('-')) {
          return { error: '--mocks needs a file path, e.g. --mocks netbridge.mocks.json' };
        }
        options.mocksFile = path.resolve(file);
        break;
      }
      case '--overlay':
        options.overlay = true;
        break;
      case '--keep-open':
        options.keepOpen = true;
        break;
      default:
        return { error: `unknown option ${name}. Options of your own command go after it: netbridge -- <command> ${name}` };
    }
  }
  return options;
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
 * a globally installed `netbridge -- next dev` finds the project's next.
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

/** The preload, and the environment that loads it, or the agent for Python, Ruby, .NET or Java, into every process the command starts. */
function captureEnv(options: Options, port: number, token: string): { preload: string; env: NodeJS.ProcessEnv } {
  const { NODE_OPTIONS = '', BUN_INSPECT_PRELOAD: bunPreload } = process.env;
  const settings = {
    ...withLocalBins(process.env),
    NETBRIDGE_PORT: String(port),
    NETBRIDGE_TOKEN: token,
    // The files a call was made from are shown as seen from here.
    NETBRIDGE_CWD: process.cwd(),
    // Undefined takes out what a netbridge has set that this one runs under.
    NETBRIDGE_MOCKS_FILE: options.mocksFile,
    NETBRIDGE_OVERLAY: options.overlay ? '1' : undefined,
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
    DOTNET_STARTUP_HOOKS: dotnetHooks(dotnetAgent(__dirname), process.env.DOTNET_STARTUP_HOOKS),
    JAVA_TOOL_OPTIONS: javaOptions(javaAgent(__dirname), process.env.JAVA_TOOL_OPTIONS),
  };
  return { preload, env };
}

/** What the agents of other languages print by themselves. */
function sayCapturing(pid: number, port: number): void {
  if (process.env.NETBRIDGE_QUIET !== '1' && tty.isatty(2)) say(`[netbridge] capturing HTTP in pid ${pid} → http://localhost:${port}`);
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

/** Time a child gets to end by a Ctrl+C that may have reached it already. */
const SIGINT_GRACE_MS = 5000;
/** A run shorter than this is over before anyone opened the UI. */
const SHORT_RUN_MS = 10_000;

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
  if ('error' in options) {
    say(`[netbridge] ${options.error}`);
    process.exit(1);
  }
  const { command, mocksFile } = options;

  // A prompted command arrives as one string and is run through the shell,
  // which handles arg splitting and quoting; argv commands stay exact.
  let shellCommand: string | null = null;
  if (command.length === 0) {
    if (tty.isatty(0) && tty.isatty(1)) {
      shellCommand = await promptForCommand(process.cwd());
      if (shellCommand === null) process.exit(130);
    } else {
      printHelp();
      process.exit(1);
    }
  }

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
  const collector = await startCollector(options.port, {
    exclude: options.exclude,
    token,
    bufferLimit: sizeFromEnv('NETBRIDGE_BUFFER_LIMIT') || undefined,
    allowedHosts: parseAllowedHosts(process.env.NETBRIDGE_ALLOWED_HOSTS),
    mocks,
    command: shellCommand ?? command.join(' '),
    cwd: process.cwd(),
  });
  const { preload, env } = captureEnv(options, collector.port, token);
  // For a command that is a script and sets NODE_OPTIONS in there, and for one that runs such scripts.
  keepInChildren(preload);
  if (env.PATH) env.PATH = pathForCommand(shellCommand?.trim().split(/\s+/) ?? command, env.PATH);

  // Dart takes no variable for that, but options.
  let dart: DartApps | undefined;
  let toRun = command;
  const words = shellCommand?.trim().split(/\s+/) ?? command;
  if (runsDart(words)) {
    const folder = newFolder();
    env.NETBRIDGE_DART = folder;
    dart = new DartApps({ folder, agent: dartAgent(__dirname), port: collector.port, token, mocks, onApp: (pid) => sayCapturing(pid, collector.port) });
    process.on('exit', () => dart?.remove());
    if (!shellCommand) toRun = dart.command(command);
    if (toRun === command && env.PATH) env.PATH = pathForDart(env.PATH);
  }

  // On stderr: what the command prints may be piped into something else.
  if (shellCommand) say(`\n  running: ${shellCommand}`);
  say(`\n  netbridge v${packageVersion()}  UI  →  http://localhost:${collector.port}\n`);
  const rules = mocks.list();
  if (rules.length) {
    const on = rules.filter((r) => r.enabled).length;
    say(`  mocks: ${on} of ${rules.length} rule(s) enabled, from ${mocksFile}\n`);
  }

  // On Windows a bare command like `next`/`pnpm` resolves to a `.cmd` shim
  // that only runs through a shell, so the argv becomes one quoted command
  // line. Anything else starts directly: signals and arguments stay exact.
  const startedAt = Date.now();
  const program = process.platform === 'win32' && !shellCommand ? windowsProgram(toRun[0], env) : toRun[0];
  const child = shellCommand
    ? spawn(shellCommand, { stdio: 'inherit', env, shell: true })
    : program
      ? spawn(program, toRun.slice(1), { stdio: 'inherit', env })
      : spawn(toRun.map(quoteWindowsArg).join(' '), { stdio: 'inherit', env, shell: true });

  child.on('error', (err) => {
    say(`[netbridge] failed to start "${shellCommand ?? command[0]}": ${err.message}`);
    process.exit(1);
  });

  // Never exit before the child does: handle the signal here and pass it on.
  // Terminals never send SIGTERM, SIGHUP reaches a child that is already gone
  // at worst, and nodemon restarts what it runs with SIGUSR2.
  let running = true;
  let { keepOpen } = options;
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGUSR2'] as const) {
    process.on(signal, () => {
      if (!running) process.exit(0);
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
    if (!running) process.exit(0);
    if (interactive) return;
    setTimeout(() => {
      if (running) child.kill('SIGINT');
    }, grace);
  });

  child.on('exit', async (exitCode, signal) => {
    running = false;
    // A child killed by a signal reports it the shell way (SIGTERM → 143), so
    // scripts and CI see the failure instead of a success.
    const code = signal ? 128 + (osConstants.signals[signal] ?? 0) : (exitCode ?? 0);
    await dart?.close();
    if (keepOpen) {
      say(
        `\n[netbridge] the command ended (${signal ?? `exit code ${code}`}). ` +
          `Its requests stay at http://localhost:${collector.port} until Ctrl+C.`
      );
      return;
    }
    await collector.close();
    if (tty.isatty(2) && !signal && collector.size() > 0 && Date.now() - startedAt < SHORT_RUN_MS) {
      say(`\n[netbridge] captured ${collector.size()} request(s). Add --keep-open to look at them after a short run.`);
    }
    process.exit(code);
  });
}

main().catch((err) => {
  say(`[netbridge] ${err.message}`);
  process.exit(1);
});
