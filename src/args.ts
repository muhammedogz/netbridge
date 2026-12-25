/** The options of the command line, and its help. */
import * as path from 'path';
import { DEFAULT_PORT } from './protocol';
import { packageVersion } from './version';

export interface Options {
  port: number;
  hide: string[];
  mocksFile?: string;
  overlay: boolean;
  open: boolean;
  /** For a server that a team shares: a password, nothing to change or send, and secrets hidden. */
  shared: boolean;
  /** Where the UI listens, if not on 127.0.0.1. */
  host?: string;
  /** Undefined: only if there is something to look at, and somebody who can. */
  keepOpen?: boolean;
  /** The command to run; empty to look for one. */
  command: string[];
}

export function printHelp(): void {
  console.log(`netbridge ${packageVersion()}: the network tab your server never had

  netbridge                      start the project in this folder
  netbridge <script>             run a script of package.json
  netbridge <command...>         run any command: next dev, python app.py, …

  netbridge init                 add a dev:netbridge script to package.json
  netbridge mcp                  the MCP server, for coding agents

Options, which go before the command:
  -o, --open           open the UI in the browser
  -p, --port <n>       port of the UI (${DEFAULT_PORT}, or the next free one)
  --hide <text>        start with the calls hidden that have this in their url
  --mocks <file>       load mock rules from this file, and save them there
  --overlay            show a bubble on the pages of the app (servers on Node)
  --keep-open          keep the UI when the command ends, until Ctrl+C. In a
                       terminal that is so for scripts that have made calls.
  --no-keep-open       always end with the command
  --shared             for a dev or test server: the UI asks for the password in
                       NETBRIDGE_PASSWORD, is read-only and hides secrets
  --host <address>     with --shared: 0.0.0.0 to be reached from other machines
  -v, --version
  -h, --help

Examples:
  netbridge next dev --turbopack
  netbridge --open python manage.py runserver
  netbridge --hide localhost:4318 pnpm dev
  netbridge --mocks api.mocks.json go run .

Environment variables and more: https://github.com/muhammedogz/netbridge/blob/main/docs/configuration.md`);
}

/** Every address of the machine. The app's processes send to 127.0.0.1, so that has to be among them. */
const HOSTS = ['0.0.0.0', '::'];

/**
 * Options come first, in any order. The command starts at the first word that
 * isn't one of them, or behind `--`.
 */
export function parseArgs(argv: string[]): Options | 'help' | 'version' | { error: string } {
  const options: Options = { port: DEFAULT_PORT, hide: [], overlay: false, open: false, shared: false, command: [] };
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
          return { error: '--port needs a number, e.g. --port 5000' };
        }
        break;
      }
      case '--hide': {
        const pattern = value();
        // A single filter term: a leading "-" means the value is missing (or
        // would read as a double negation), whitespace would split it in two.
        if (!pattern || pattern.startsWith('-') || /\s/.test(pattern)) {
          return { error: '--hide needs a part of a url, without spaces, e.g. --hide localhost:4318' };
        }
        options.hide.push(pattern);
        break;
      }
      case '--mocks': {
        const file = value();
        if (!file || file.startsWith('-')) {
          return { error: '--mocks needs a file, e.g. --mocks netbridge.mocks.json' };
        }
        options.mocksFile = path.resolve(file);
        break;
      }
      case '--shared':
        options.shared = true;
        break;
      case '--host':
        options.host = value();
        if (!options.host || !HOSTS.includes(options.host)) {
          return { error: '--host takes 0.0.0.0 or ::, which is every address of this machine. Without it only this machine gets to the UI' };
        }
        break;
      case '--overlay':
        options.overlay = true;
        break;
      case '-o':
      case '--open':
        options.open = true;
        break;
      case '--keep-open':
      case '--no-keep-open':
        options.keepOpen = name === '--keep-open';
        break;
      default:
        return { error: `unknown option ${name}. Options of your own command go after it:  netbridge <command> ${name}` };
    }
  }
  if (options.host && !options.shared) {
    return { error: '--host needs --shared: without it anyone who gets to the UI could read all and send requests from this machine' };
  }
  if (options.overlay && options.shared) {
    return { error: '--overlay puts the calls on the pages of the app, which others see too. It does not go with --shared' };
  }
  return options;
}
