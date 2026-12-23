/**
 * netbridge preload — injected via NODE_OPTIONS="--require .../preload.js".
 *
 * Runs before the host app (and before frameworks patch fetch), wraps both of
 * Node's HTTP stacks, and streams captured events to the netbridge collector.
 *
 * Hard rules:
 * - never crash the host app (everything is try/catch'd)
 * - no-op entirely unless launched via the CLI, which sets NETBRIDGE_PORT
 * - never keep the host process alive (timers and sockets are unref'd)
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { isatty } from 'tty';
import { settingsIn } from './handover';
import { quoteNodeOption, takeRequires } from './quote';
import { say } from './say';

const fromProject = createRequire(path.join(process.cwd(), 'noop.js'));

const { rest: options, modules } = takeRequires(process.env.NODE_OPTIONS ?? '');
const self = modules.find((name) => path.resolve(name) === __filename);
if (self && !process.env.NETBRIDGE_PORT) Object.assign(process.env, settingsIn(self));

// Preloads of the app's that shareOneRequire() moved here. Outside the try:
// one that fails has to fail like it always does.
if (process.env.NETBRIDGE_REQUIRE) {
  for (const name of JSON.parse(process.env.NETBRIDGE_REQUIRE) as string[]) fromProject(name);
}

/** The program that was started, wherever its name links to. */
function mainOf(): string {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return ''; // node -e, a REPL
  }
}

const main = mainOf();

/** The major versions of Next.js in the project we are in, and in the one of the program. */
const nextVersions = [fromProject, createRequire(main || __filename)].flatMap((from) => {
  try {
    return [parseInt(from('next/package.json').version, 10)];
  } catch {
    return [];
  }
});

/** Whether Next.js runs in here: a program of its own, or the app's server in a project that has it. */
function runsNext(): boolean {
  if (/[\\/]next[\\/]dist[\\/]/.test(main)) return true;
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

try {
  if (runsNext()) shareOneRequire();
  if (process.env.NETBRIDGE_PORT) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { connect } = require('./capture/transport');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchFetch } = require('./capture/fetch');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchHttp } = require('./capture/http');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchUndici } = require('./capture/undici');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { patchInbound } = require('./capture/inbound');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { startMockSync } = require('./capture/mocks');
    connect();
    startMockSync();
    patchHttp();
    patchFetch();
    // Tools such as ts-node load the app's server into their own process.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    if (nextVersions.length > 0) require('./capture/cached').watchNextFetch(Math.min(...nextVersions));
    patchUndici();
    patchInbound();
    // For a person at a terminal only: a program that runs this one may read
    // what it prints.
    if (process.env.NETBRIDGE_QUIET !== '1' && isatty(2)) {
      say(`[netbridge] capturing server-side HTTP in pid ${process.pid} → http://localhost:${process.env.NETBRIDGE_PORT}`);
    }
  }
} catch (err) {
  say(`[netbridge] failed to initialize capture: ${(err as Error).message}`);
}
