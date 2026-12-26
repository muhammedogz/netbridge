/**
 * netbridge preload — injected via NODE_OPTIONS="--require .../preload.js",
 * which Deno reads too, and via BUN_INSPECT_PRELOAD for Bun.
 *
 * Runs before the host app (and before frameworks patch fetch), wraps all of
 * Node's HTTP stacks, and streams captured events to the netbridge collector.
 *
 * The build puts it into one file with all that it loads: without --allow-read
 * Deno loads the file it is told to, but no other.
 *
 * Hard rules:
 * - never crash the host app (everything is try/catch'd)
 * - no-op entirely unless launched via the CLI, which sets NETBRIDGE_PORT
 * - never keep the host process alive (timers and sockets are unref'd)
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { pathForTasks, takeOut } from './front';
import { settingsIn } from './handover';
import { quoteNodeOption, takeRequires } from './quote';
import { atStart, bun, deno, mayUse } from './runtime';
import { say } from './say';
import { setting, replaceSettings } from './settings';

const fromProject = createRequire(path.join(process.cwd(), 'noop.js'));

const { rest: options, modules } = takeRequires(process.env.NODE_OPTIONS ?? '');
const isSelf = (name: string) => path.resolve(name) === __filename;
const self = modules.find(isSelf);
// An app on Bun may have a NODE_OPTIONS of its own. It loads this by another variable.
const loadedBy = self ?? (bun ? [process.env.BUN_INSPECT_PRELOAD ?? ''].find(isSelf) : undefined);
const handedOver = loadedBy ? settingsIn(loadedBy) : {};
if (!mayUse({ name: 'env' })) replaceSettings(handedOver);
else {
  if (loadedBy && !process.env.NETBRIDGE_PORT) {
    Object.assign(process.env, handedOver);
    // This may be npm, about to run a script with `bun` in it.
    process.env.BUN_INSPECT_PRELOAD ??= loadedBy;
  }
  // It is for what looks for Node or Bun, and this one has been found.
  takeOut(process.env);
}

// Preloads of the app's, which shareOneRequire() or the CLI moved here. Outside
// the try: one that fails has to fail like it always does.
const moved = setting(bun ? 'NETBRIDGE_BUN_PRELOAD' : 'NETBRIDGE_REQUIRE');
if (moved) for (const name of JSON.parse(moved) as string[]) fromProject(name);

/** The program that was started, wherever its name links to. */
function mainOf(): string {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return ''; // node -e, a REPL
  }
}

/** Whether there is a project to look at. */
const mayRead = mayUse({ name: 'read' });
const main = mayRead ? mainOf() : '';

/**
 * Whether there is a package to be found from a folder. Node takes long to say
 * that there is none, and Yarn's Plug'n'Play has it in no such folder.
 */
const hasPackage = (from: NodeJS.Require, name: string) =>
  Boolean(process.versions.pnp) || from.resolve.paths(name)!.some((folder) => fs.existsSync(path.join(folder, name)));

/**
 * The major version of Next.js that code in this folder gets, if any. On Bun
 * the file is looked for by hand: asked for a package that isn't installed, in
 * a project without a node_modules folder, Bun downloads it.
 */
function nextFor(dir: string): number[] {
  try {
    if (bun) return [parseInt(JSON.parse(fs.readFileSync(path.join(dir, 'node_modules/next/package.json'), 'utf8')).version, 10)];
    const from = createRequire(path.join(dir, 'noop.js'));
    return hasPackage(from, 'next') ? [parseInt(from('next/package.json').version, 10)] : [];
  } catch {
    const parent = path.dirname(dir);
    return bun && parent !== dir ? nextFor(parent) : [];
  }
}

/** The major versions of Next.js in the project we are in, and in the one of the program. */
const nextVersions = mayRead ? [process.cwd(), path.dirname(main || __filename)].flatMap(nextFor) : [];

/** Whether the program is one of Next.js itself. */
const isNext = /[\\/]next[\\/]dist[\\/]/.test(main);

/** Whether Next.js runs in here: a program of its own, or the app's server in a project that has it. */
function runsNext(): boolean {
  if (isNext) return true;
  // A package manager or task runner may hand on only a part of the environment.
  return main !== '' && !/[\\/](?:node_modules|corepack|\.yarn)[\\/]/.test(main) && nextVersions.length > 0;
}

/**
 * Next.js up to 15 rebuilds NODE_OPTIONS for its workers, and garbles an
 * option that is in there twice, as --require is when the app has a preload of
 * its own. The workers then get only this one, which loads the others.
 */
function shareOneRequire(): void {
  if (!self || modules.length < 2) return;
  process.env.NODE_OPTIONS = `${options} --require ${quoteNodeOption(self)}`.trim();
  process.env.NETBRIDGE_REQUIRE = JSON.stringify(modules.filter((name) => name !== self));
}

/**
 * Next.js writes the options anew for the server it starts, as
 * `--require=<file>`, and Deno reads that only with a space in between. An
 * option without a value stays the way it is called, so this one is called
 * `require <file>`.
 */
function requireWithSpace(): void {
  const requires = modules.map((name) => quoteNodeOption(`--require ${quoteNodeOption(name)}`));
  process.env.NODE_OPTIONS = [options, ...requires].join(' ').trim();
}

try {
  if (deno && isNext) requireWithSpace();
  else if (runsNext()) shareOneRequire();
  const port = setting('NETBRIDGE_PORT');
  const address = `127.0.0.1:${port}`;
  if (port && !mayUse({ name: 'net', host: address })) {
    say(`[netbridge] Deno doesn't let pid ${process.pid} connect to netbridge, so its calls won't show up. To allow it, add --allow-net=${address}`);
  } else if (port) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchHttp } = require('./capture/http');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { connect } = require('./capture/transport');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchFetch } = require('./capture/fetch');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchHttp2 } = require('./capture/http2');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchGrpc } = require('./capture/grpc');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchUndici } = require('./capture/undici');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchInbound } = require('./capture/inbound');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchServe } = require('./capture/serve');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { startMockSync } = require('./capture/mocks');
    atStart(connect);
    startMockSync();
    patchHttp();
    patchHttp2();
    patchGrpc();
    patchFetch();
    // Tools such as ts-node load the app's server into their own process.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    if (nextVersions.length > 0) require('./capture/cached').watchNextFetch(Math.min(...nextVersions));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    if (!bun && !deno) require('./capture/evaluated').watchEvaluated();
    patchUndici();
    patchInbound();
    patchServe();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    if (bun) require('./children').keepInWorkers(__filename);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    else if (self && !deno) require('./children').keepInChildren(self);
    if (/\/turbo\/bin\/turbo$/.test(main) && process.env.PATH) process.env.PATH = pathForTasks(process.env.PATH);
  }
} catch (err) {
  say(`[netbridge] failed to initialize capture: ${(err as Error).message}`);
}
