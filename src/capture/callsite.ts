/**
 * Where in the app's code a call is made: the lines of its call stack that
 * are the app's own, in the source files they were compiled from.
 *
 * The stack is taken when the call is made and mapped once it is on its way.
 * Only the app's own files are mapped: the maps of packages are large, and
 * their lines rarely wanted.
 */
import * as fs from 'fs';
import type { SourceMap, SourceMapPayload, SourceMapping } from 'module';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import type { CodeLine } from '../protocol';
import { pathFrom } from '../paths';
import { bun, HOME } from '../runtime';
import { setting } from '../settings';
import { originOf, sourceMapOf } from './sourcemaps';

type Site = NodeJS.CallSite;

/** One level of the stack, and the code it is in. */
interface Frame {
  site: Site;
  code: Code;
}

/** A line in a file on disk. */
interface Place {
  file: string;
  line?: number;
  column?: number;
}

/** Levels to look at: the app's can be far below those of a client, a retry library, … */
const MAX_FRAMES = 50;
/** Lines to keep, the innermost first. */
const MAX_LINES = 5;

/** The code of netbridge itself. Deno has a url for every file. */
const OURS = [HOME, pathToFileURL(HOME).href];
/** Code of packages and package managers, also where Turbopack has it in a file of its own, and in the caches of Deno and Bun. */
export const PACKAGE = /(?:^|[\\/])(?:node_modules[\\/_]|corepack[\\/]|\.yarn[\\/]|\.pnp\.|npm[\\/]registry\.npmjs\.org[\\/]|\.bun[\\/]install[\\/]cache[\\/])/;
/** Packages that send what others ask them to. In development Next.js runs edge code in here, through two of its own. */
export const HTTP_CLIENT =
  /[\\/](?:node_modules|registry\.npmjs\.org|cache)[\\/](?:undici|axios|got|ky|ofetch|node-fetch|node-fetch-native|cross-fetch|isomorphic-fetch|superagent|needle|request|follow-redirects|http2-wrapper|@grpc[\\/]grpc-js|nice-grpc(?:-common)?|@connectrpc[\\/]connect(?:-node)?|[\w-]+-proxy-agent|next[\\/]dist[\\/](?:compiled[\\/]edge-runtime|server[\\/]web[\\/]sandbox))(?:@[^\\/]*)?[\\/]/;
/** What loads modules. Further down the stack is who imported one, not who made the call. */
const LOADER = /^node:internal\/modules\/|[\\/](?:webpack-runtime|\[turbopack\]_runtime)\.js$/;
/** What Next.js compiles the app to. Without a map its lines tell nothing. */
const COMPILED = /[\\/]\.next[\\/]/;

/** What the runtime is made of: `node:internal/timers`, `ext:deno_fetch/26_fetch.js`, `internal:streams/readable`. */
const BUILT_IN = /^(?:node|ext|internal|bun):|^\[?native/;

/** Where netbridge was started: files are shown as seen from there. */
const root = setting('NETBRIDGE_CWD') || process.cwd();

// ---------------------------------------------------------------------------
// What is known of the code by now
//
// An app makes most of its calls from a few lines, and the frameworks around
// them are the same each time. So all that a name or a place comes to is found
// out once, and kept for as long as the same version of the code runs.
// ---------------------------------------------------------------------------

/** A line as it is shown. `isMapped`: a compiler has been there. */
interface Shown extends Place {
  isMapped: boolean;
}

/** A function that the app puts on Error to write its stack traces. */
type Hook = NonNullable<ErrorConstructor['prepareStackTrace']>;

/** The code that goes by one name: a path, a url, … */
interface Code {
  name: string;
  /** Undefined for what is no concern of the app's: netbridge itself, the runtime, and the clients that send its calls. */
  owner?: 'app' | 'package';
  isLoader: boolean;
  /** The file on disk that is running; undefined for code that was never in one. */
  script?: string;
  /** What tells the version that `lines` are of. */
  version: { hash?: string; origin?: unknown; hook?: Hook };
  /** By where they are in the code. None for what a bundler has put there. */
  lines: Map<number | string, Shown | undefined>;
}

/** Names to know at once. A dev server can make new ones for as long as it runs. */
const MAX_CODES = 5000;
const codes = new Map<string, Code>();

function scriptOf(name: string): string | undefined {
  if (!name.startsWith('file:')) return path.isAbsolute(name) ? name : undefined;
  try {
    return fileURLToPath(name);
  } catch {
    return undefined; // on some other machine
  }
}

function newCode(name: string): Code {
  const code: Code = { name, isLoader: false, script: scriptOf(name), version: {}, lines: new Map() };
  if (OURS.some((folder) => name.startsWith(folder))) return code;
  // To Bun, evaluated code without one is in the file that evaluates it. That is a path for all else.
  if (bun && name.startsWith('file:')) return code;
  code.isLoader = LOADER.test(name);
  if (BUILT_IN.test(name)) return code;
  if (!PACKAGE.test(name)) code.owner = 'app';
  else if (!HTTP_CLIENT.test(name)) code.owner = 'package';
  return code;
}

function codeOf(name: string): Code {
  let code = codes.get(name);
  if (!code) {
    if (codes.size >= MAX_CODES) codes.clear();
    codes.set(name, (code = newCode(name)));
  }
  return code;
}

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------

/** The one whose settings V8 reads, whatever the app puts in its place. */
const NodeError = Error;

/** Change one of them for a moment. What comes back puts the app's in its place again. */
function override(setting: 'stackTraceLimit' | 'prepareStackTrace', value: unknown): () => void {
  const before = Object.getOwnPropertyDescriptor(NodeError, setting);
  const settings = NodeError as unknown as Record<string, unknown>;
  // Up to version 1.4 Bun goes only by what was assigned.
  if (before?.writable) {
    settings[setting] = value;
    return () => {
      settings[setting] = before.value;
    };
  }
  // An app that wants to know of it can have put a getter and a setter there.
  Object.defineProperty(NodeError, setting, { value, writable: true, configurable: true });
  return () => {
    if (before) Object.defineProperty(NodeError, setting, before);
    else delete (NodeError as { prepareStackTrace?: unknown })[setting as 'prepareStackTrace'];
  };
}

const asSites: Hook = (_, sites) => sites;

function takeStack(): Site[] {
  const holder: { stack?: unknown } = {};
  const undo = [override('stackTraceLimit', MAX_FRAMES)];
  try {
    undo.push(override('prepareStackTrace', asSites));
    NodeError.captureStackTrace(holder);
    // Read in here: V8 may put the list together only when asked for it.
    return Array.isArray(holder.stack) ? holder.stack : [];
  } finally {
    for (const restore of undo) restore();
  }
}

/**
 * The module of webpack that evaluated code is from. V8 takes no name with a
 * space from the comment in it. But webpack has the function that evaluates a
 * module go by the name of that module, and V8 tells which one it was.
 */
function moduleOf(site: Site): string | undefined {
  const name = /^eval at ((?:\([\w-]+\)\/)?\.\.?\/.+?\.\w+) \(/.exec(site.getEvalOrigin() ?? '')?.[1];
  return name && `webpack-internal:///${name}`;
}

/** The app's frames, and the first of a package that isn't an HTTP client. */
function sort(sites: Site[]): { own: Frame[]; guest?: Frame } {
  const own: Frame[] = [];
  let guest: Frame | undefined;
  for (const site of sites) {
    // The second one is what evaluated code calls itself in a comment.
    const name = site.getFileName() || site.getScriptNameOrSourceURL() || moduleOf(site);
    if (!name) continue;
    const code = codeOf(name);
    if (code.isLoader && own.length > 0) break;
    if (code.owner === 'app') own.push({ site, code });
    else if (code.owner) guest ??= { site, code };
  }
  return { own, guest };
}

/** What V8 calls `this` in a function that isn't a method of a class. */
const NO_CLASS = new Set(['Object', 'Function', 'Module', 'Array', 'Promise', 'AsyncFunction', 'global', 'undefined']);

const IDENTIFIER = /^[\p{ID_Start}$_#][\p{ID_Continue}$]*$/u;
/** Names that Next.js gives to an action without one, and Turbopack to the top level of a module. */
const MADE_UP = /^(?:\$\$RSC_|__TURBOPACK__)/;

/** `getUser` or `UsersService.findAll`; undefined for a function without a name, and outside of any. */
function nameOf(site: Site): string | undefined {
  let name = site.getFunctionName();
  // V8 makes one up of what is around a function without a name: `exports.list.wrap.every`.
  if (name?.includes('.')) name = /^(?:module\.)?exports\.([^.]+)$/.exec(name)?.[1] ?? site.getMethodName();
  // Bundlers have the top level of a module run as `eval`, `module evaluation`, `1234`, …
  if (!name || name === 'eval' || !IDENTIFIER.test(name) || MADE_UP.test(name)) return undefined;
  const type = site.getTypeName();
  // A callback has a `this` too, such as the timer it was given to, but is no method of it. Asked for
  // last: for a function without one, V8 goes through all that is global.
  return type && !NO_CLASS.has(type) && site.getMethodName() === name ? `${type}.${name}` : name;
}

// ---------------------------------------------------------------------------
// From a frame to a line of the app's
// ---------------------------------------------------------------------------

/** A name out of a url, where some characters are written as numbers: `s%C3%BC%C3%9F.ts`. */
function decoded(name: string): string {
  return name.replace(/(?:%[\da-f]{2})+/gi, (letters) => {
    try {
      return decodeURIComponent(letters);
    } catch {
      return letters; // a `%` of its own
    }
  });
}

/**
 * The files a bundler can mean by a path from the root of the project. That
 * is the folder of the app for webpack and the one of the whole workspace for
 * Turbopack, and Node drops the `../..` of a package next to the app. So it is
 * looked for in the folder of the app and those above it.
 */
function inProject(name: string): string[] {
  const files: string[] = [];
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) files.push(file);
    if (dir === path.dirname(dir)) return files;
  }
}

/** The text a source had when it was compiled. */
function textOf(source: string, map: SourceMap): string | undefined {
  const { sections, ...whole } = map.payload as SourceMapPayload & { sections?: { map: SourceMapPayload }[] };
  for (const { sources, sourcesContent } of sections?.map((part) => part.map) ?? [whole]) {
    const at = sources.indexOf(source);
    if (at >= 0) return sourcesContent?.[at];
  }
  return undefined;
}

/** What Turbopack calls a file up to Next.js 14, `/turbopack/[project]/x.ts`, and what becomes of that when it is taken for a path. */
const OLD_TURBOPACK = /^(?:file:\/\/\/(?:[A-Za-z]:\/)?|\/)turbopack\/(?:\[|%5B)([\w-]+)(?:\]|%5D)/;
// webpack://<project>/./src/x.ts?<hash>, turbopack:///[project]/src/x.ts, and webpack://<project>/?<hash> for what a loader made
const BUNDLED = /^[\w-]+:\/\/[^/]*\/(?:\[project\]\/|\.\/)?(.*?)(?:\?[^/]*)?$/;
/** What a bundler adds to the app's code. */
const ADDED = /^(?:$|webpack\/|external |\[(?:turbopack[\w-]*|next|externals?)\])/;

/** The file that the map of a script means by a name. Undefined for what a bundler or a package put there. */
function sourceOf(given: string, script = '', map?: SourceMap): string | undefined {
  const name = given.replace(OLD_TURBOPACK, 'turbopack:///[$1]');
  const bundled = name.startsWith('file:') ? undefined : BUNDLED.exec(name)?.[1];
  if (bundled === undefined) {
    // Node leaves the names in a map that is made of sections as they are.
    const file = name.startsWith('file:') ? fileURLToPath(name) : path.resolve(path.dirname(script), name);
    return PACKAGE.test(file) ? undefined : path.resolve(file);
  }
  if (ADDED.test(bundled) || PACKAGE.test(bundled)) return undefined;
  let files = inProject(bundled);
  if (files.length === 0) files = inProject(decoded(bundled));
  if (files.length > 1 && map) {
    // The app and the workspace around it both have a file by that path.
    const text = textOf(given, map);
    const same = files.find((file) => fs.readFileSync(file, 'utf8') === text);
    if (same) return same;
  }
  // Built somewhere else. But `../../src/x.ts` is what the map of a package has for sources it came without.
  return files[0] ?? (bundled.startsWith('../') ? undefined : path.resolve(decoded(bundled)));
}

/** By the map they are in: the files of the sources it names. */
const sources = new WeakMap<SourceMap, Map<string, string | undefined>>();

function sourceIn(map: SourceMap, name: string, script?: string): string | undefined {
  let known = sources.get(map);
  if (!known) sources.set(map, (known = new Map()));
  if (!known.has(name)) known.set(name, sourceOf(name, script, map));
  return known.get(name);
}

const ends = new Map<string, boolean>();

/**
 * Whether a place in the sources is the end of a function. A minifier may
 * write a function where it was called. The call is then right behind it, and
 * the closest thing the map knows is that end, in a file that made no call.
 */
function isEnd({ file, line, column }: Required<Place>): boolean {
  const key = `${file}:${line}:${column}`;
  let end = ends.get(key);
  if (end === undefined) {
    // The sources of a build can be missing. Then it is taken at its word.
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    end = text.split('\n')[line - 1]?.[column - 1] === '}';
    ends.set(key, end);
  }
  return end;
}

/**
 * The place in the last line of a stack trace, `at name (file:3:5)` or
 * `at file:3:5`. Both the name and the file may have brackets of their own.
 */
function placeIn(trace: string): Place | undefined {
  let place = trace.trimEnd().split('\n').pop()!.replace(/^\s*at (?:async )?/, '');
  if (place.endsWith(')')) {
    let start = place.length;
    let open = 0;
    do {
      start--;
      if (place[start] === ')') open++;
      else if (place[start] === '(') open--;
    } while (start > 0 && open > 0);
    place = place.slice(start + 1, -1);
  }
  const at = /^(.+):(\d+):(\d+)$/.exec(place);
  return at ? { file: at[1], line: Number(at[2]), column: Number(at[3]) } : undefined;
}

const blank = new NodeError('');

/** What ts-node and others map the app's own stack traces in. */
function hookOf(): Hook | undefined {
  const { prepareStackTrace } = NodeError;
  // Node's default knows no more than what was looked up already.
  return prepareStackTrace?.name === 'ErrorPrepareStackTrace' ? undefined : prepareStackTrace;
}

let hasVite = false;

/**
 * Whether it is evaluated code. That can go by the name of a file, but its
 * lines are not the file's. Bun doesn't tell, and Vite runs an app that way.
 * There it is a file that Bun hasn't loaded itself.
 */
function isEvaluated(site: Site, script: string): boolean {
  if (!bun) return site.isEval();
  if (script in require.cache || script === bun.main) return false;
  hasVite ||= Object.keys(require.cache).some((file) => /[\\/]node_modules[\\/](?:vite|vite-node|vitest)[\\/]/.test(file));
  return hasVite;
}

/** Where the code of a frame is in the app's sources. */
function locate({ site, code: { name, owner, script } }: Frame, hook?: Hook): Place | undefined {
  const line = site.getLineNumber() ?? 0;
  const column = site.getColumnNumber() ?? 0;
  // As it is, not as its map has it.
  if (owner === 'package') return script ? { file: script, line, column } : undefined;
  // Node 18 has no hash.
  const map = sourceMapOf(name, script, !bun && site.isEval() ? site.getScriptHash?.() : undefined);
  if (map) {
    const entry = map.findEntry(line - 1, column - 1) as Partial<SourceMapping>;
    // The closest entry before that place. For code the bundler added that is
    // the end of some other module.
    if (entry.originalSource === undefined || entry.generatedLine !== line - 1) return undefined;
    const source = sourceIn(map, entry.originalSource, script);
    if (!source) return undefined;
    const place = { file: source, line: entry.originalLine! + 1, column: entry.originalColumn! + 1 };
    return entry.generatedColumn !== column - 1 && isEnd(place) ? undefined : place;
  }
  const hooked = hook && placeIn(String(hook(blank, [site])));
  if (hooked && (hooked.line !== line || hooked.file !== name)) {
    const source = sourceOf(hooked.file);
    return source ? { ...hooked, file: source } : undefined;
  }
  if (script) {
    if (COMPILED.test(script)) return undefined;
    return isEvaluated(site, script) ? { file: script } : { file: script, line, column };
  }
  const module = /^webpack-internal:\/\/\/(?:\([\w-]+\)\/)?(\.\.?\/[^?]+)/.exec(name)?.[1];
  return module ? { file: path.resolve(module) } : undefined;
}

function show(frame: Frame, hook?: Hook): Shown | undefined {
  const place = locate(frame, hook);
  return place && { ...place, file: pathFrom(root, place.file), isMapped: place.file !== frame.code.script };
}

/** The line of a frame as it is shown. It is looked for the first time that a call is made from there. */
function shownAt(frame: Frame, hook?: Hook): Shown | undefined {
  const { site, code } = frame;
  const { name, script, version, lines } = code;
  const isEval = !bun && site.isEval();
  let hash = isEval ? site.getScriptHash?.() : undefined;
  if (isEval && !hash) return show(frame, hook);
  const origin = originOf(name, script);
  // An import has another name each time in Node: `build.js?t=1`, `build.js?t=2`, …
  if (!isEval && origin === undefined && !name.startsWith('file:')) {
    hash = site.getScriptHash?.();
    // Nothing tells whether it is the version of last time.
    if (!hash) return show(frame, hook);
  }
  if (version.hash !== hash || version.origin !== origin || version.hook !== hook) {
    code.version = { hash, origin, hook };
    lines.clear();
  }
  // Bun has no position.
  const at = site.getPosition?.() ?? `${site.getLineNumber()}:${site.getColumnNumber()}`;
  let shown = lines.get(at);
  if (shown || lines.has(at)) return shown;
  shown = show(frame, hook);
  // The bundle that a module is in may not have been looked at yet.
  if (script || shown?.line) lines.set(at, shown);
  return shown;
}

function codeLine(frame: Frame, hook?: Hook): CodeLine | undefined {
  try {
    const shown = shownAt(frame, hook);
    if (!shown) return undefined;
    const { file, line, column, isMapped } = shown;
    const name = nameOf(frame.site);
    // All that a minifier leaves of one.
    return { file, line, column, name: isMapped && name?.length === 1 ? undefined : name };
  } catch {
    return undefined; // a map or a path that makes no sense
  }
}

function codeLines({ own, guest }: ReturnType<typeof sort>): CodeLine[] | undefined {
  const hook = hookOf();
  const lines: CodeLine[] = [];
  for (const frame of own.length > 0 || !guest ? own : [guest]) {
    const line = codeLine(frame, hook);
    const last = lines[lines.length - 1];
    if (!line) continue;
    // `items.map((id) => fetch(…))`: one line, twice on the stack.
    if (last && last.file === line.file && last.line === line.line) last.name ??= line.name;
    else if (lines.push(line) === MAX_LINES) break;
  }
  return lines.length > 0 ? lines : undefined;
}

/**
 * Take the stack of the call being made. What comes back tells the app's
 * lines in it, the innermost first, and is best asked when the call is out.
 * With none of the app's own it is the line of the package that made the call.
 */
export function callSite(): () => CodeLine[] | undefined {
  let stack: ReturnType<typeof sort> | undefined;
  let lines: CodeLine[] | undefined;
  try {
    stack = sort(takeStack());
  } catch {
    /* an app that froze Error */
  }
  return () => {
    if (stack) lines = codeLines(stack);
    stack = undefined;
    return lines;
  };
}
