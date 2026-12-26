/**
 * Finds the source map of a script that runs in this process. Node keeps track
 * of them only under --enable-source-maps. The dev servers of Next.js 15 and
 * later, tsx and Vite 8 run with it; for the rest the map is read here, from
 * where the build left it, or from the code that Vite evaluates.
 *
 * A map takes about 25 ms per MB to read, once per script.
 */
import * as fs from 'fs';
import * as nodeModule from 'module';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { bun, deno, mayUse } from '../runtime';
import { now } from './clock';
import { evaluated, mapIn } from './evaluated';

type SourceMap = nodeModule.SourceMap;

/** Reading a larger one would hold up the app. */
const MAX_MAP_BYTES = 8 * 1024 * 1024;

function sizeOf(file: string): number {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
}

function parse(json: string, from: string): SourceMap {
  const payload = JSON.parse(json);
  const base = pathToFileURL(from);
  for (const part of payload.sections?.map((s: { map: object }) => s.map) ?? [payload]) {
    part.sources = part.sources.map((source: string) => {
      const name = (part.sourceRoot ?? '') + source;
      // As it is with a scheme: webpack://web/../../packages/api/index.ts would lose its `../..`.
      return /^[\w-]+:\/\//.test(name) ? name : new URL(name, base).href;
    });
  }
  return bun && payload.sections ? ofSections(payload) : new nodeModule.SourceMap(payload);
}

/** A map that is made of others, one for each part of the script. The SourceMap of Bun reads no such map. */
function ofSections(payload: { sections: { offset: { line: number; column: number }; map: nodeModule.SourceMapPayload }[] }): SourceMap {
  const parts = payload.sections.map(({ offset, map }) => ({ ...offset, map: new nodeModule.SourceMap(map) }));
  const findEntry = (line: number, column: number) => {
    const part = parts.filter((p) => p.line < line || (p.line === line && p.column <= column)).pop();
    const entry = part?.map.findEntry(line - part.line, line === part.line ? column - part.column : column);
    if (!part || !entry || !('generatedLine' in entry)) return {};
    const { generatedLine, generatedColumn } = entry;
    return { ...entry, generatedLine: generatedLine + part.line, generatedColumn: generatedColumn + (generatedLine ? 0 : part.column) };
  };
  return { payload, findEntry } as unknown as SourceMap;
}

const COMMENT = '//# sourceMappingURL=';

/** The map that the last line of a script names. */
function mapOfScript(script: string): SourceMap | undefined {
  if (!/\.[cm]?js$/.test(script) || sizeOf(script) > 2 * MAX_MAP_BYTES) return undefined;
  const text = fs.readFileSync(script, 'utf8');
  const at = text.lastIndexOf(COMMENT);
  const url = at < 0 ? undefined : /^(\S+)\s*$/.exec(text.slice(at + COMMENT.length))?.[1];
  if (!url) return undefined;
  const inline = /^data:[^,]*;base64,(.*)$/.exec(url);
  if (inline) return parse(Buffer.from(inline[1], 'base64').toString(), script);
  const file = path.resolve(path.dirname(script), decodeURI(url));
  return sizeOf(file) > MAX_MAP_BYTES ? undefined : parse(fs.readFileSync(file, 'utf8'), file);
}

/** Maps that were read, or couldn't be. */
type Maps<Key> = { get(key: Key): { map?: SourceMap } | undefined; set(key: Key, read: { map?: SourceMap }): unknown };

/** The map in there, which is read the first time it is asked for. */
function remembered<Key>(maps: Maps<Key>, key: Key, read: () => SourceMap | undefined): SourceMap | undefined {
  let known = maps.get(key);
  if (!known) {
    known = {};
    maps.set(key, known);
    try {
      known.map = read();
    } catch {
      /* one that makes no sense: the code is shown as it runs */
    }
  }
  return known.map;
}

const timeOf = (script: string) => fs.statSync(script).mtimeMs;

/** By the module that Node makes of a script: another one when it is loaded again. */
const ofScripts = new WeakMap<object, { map?: SourceMap }>();
/** There is none for what was imported, only a new name each time: `build.js?t=1`, `build.js?t=2`, … */
const ofImports = new Map<string, Map<string, { map?: SourceMap }>>();
/** Versions of a script to keep the map of. */
const MAX_IMPORTS = 3;

function mapOfFile(name: string, script: string): SourceMap | undefined {
  const read = () => mapOfScript(script);
  const loaded = require.cache[script];
  if (loaded) return remembered(ofScripts, loaded, read);
  // Bun and Deno leave the end of that name out. There a new version is known by its time.
  if (bun || deno) name += timeOf(script);
  let imports = ofImports.get(script);
  if (!imports) ofImports.set(script, (imports = new Map()));
  if (!imports.has(name)) {
    // Its entry stays: the file has other lines by now, and must not be read for it again.
    const oldest = [...imports.values()][imports.size - MAX_IMPORTS];
    if (oldest) oldest.map = undefined;
  }
  return remembered(imports, name, read);
}

// ---------------------------------------------------------------------------
// Next.js 13 and 14 have webpack write each module as a string for eval(),
// with its map in a comment at the end. A module can be in the bundles of
// several pages, and the ones not looked at anymore are left as they were
// when the module changes. So it is looked up in the bundle loaded last.
// ---------------------------------------------------------------------------

/** Such a file takes megabytes, and one call leads through several of its modules. */
interface Bundle {
  file: string;
  mtimeMs: number;
  /** The first and the last byte of the map of each module, by the name that its code goes by. */
  places: Map<string, [number, number]>;
  maps: Map<string, { map?: SourceMap }>;
}

const MODULE_END = /\\n\/\/# sourceURL=(webpack-internal:\/\/\/[^"\\]+)\\n/g;
const MAP_START = ';base64,';

function readBundle(file: string): Bundle {
  const places: Bundle['places'] = new Map();
  const bundle = { file, mtimeMs: 0, places, maps: new Map() };
  try {
    bundle.mtimeMs = fs.statSync(file).mtimeMs;
    // This way it has one character for each byte.
    const text = fs.readFileSync(file, 'latin1');
    let last = 0;
    for (const { 0: whole, 1: name, index } of text.matchAll(MODULE_END)) {
      if (!name.includes('/node_modules/')) {
        const start = text.lastIndexOf(MAP_START, index) + MAP_START.length;
        if (start > last) places.set(Buffer.from(name, 'latin1').toString(), [start, index]);
      }
      last = index + whole.length;
    }
  } catch {
    /* gone since it was loaded */
  }
  return bundle;
}

const bundles = new WeakMap<object, Bundle>();
/** The bundle to look in for a module. */
const homes = new Map<string, Bundle>();
/** How long to go by the last look at the bundles: a page takes longer to compile. */
const LOOK_AGAIN_MS = 200;
let lookedAt = 0;

function lookAtBundles(): void {
  // In the order they were loaded.
  for (const [file, loaded] of Object.entries(require.cache)) {
    if (!loaded || !file.endsWith('.js') || /[\\/]node_modules[\\/]/.test(file)) continue;
    let bundle = bundles.get(loaded);
    if (!bundle) bundles.set(loaded, (bundle = readBundle(file)));
    for (const name of bundle.places.keys()) homes.set(name, bundle);
  }
}

function mapInBundle(module: string, { file, mtimeMs, places }: Bundle): SourceMap | undefined {
  const [start, end] = places.get(module)!;
  const base64 = Buffer.alloc(end - start);
  const fd = fs.openSync(file, 'r');
  try {
    // One that was compiled again, but not loaded yet, has other maps in there.
    if (fs.fstatSync(fd).mtimeMs !== mtimeMs) return undefined;
    fs.readSync(fd, base64, 0, base64.length, start);
  } finally {
    fs.closeSync(fd);
  }
  return parse(Buffer.from(base64.toString('latin1'), 'base64').toString(), file);
}

function homeOf(module: string): Bundle | undefined {
  if (now() - lookedAt > LOOK_AGAIN_MS) {
    lookedAt = now();
    lookAtBundles();
  }
  return homes.get(module);
}

function mapOfModule(module: string): SourceMap | undefined {
  const home = homeOf(module);
  return home && remembered(home.maps, module, () => mapInBundle(module, home));
}

// ---------------------------------------------------------------------------

/** By the version of a module that Vite has evaluated. */
const ofModules = new WeakMap<object, { map?: SourceMap }>();

/** Has Node read the map, the first time it is asked for. Node 21 throws for one it can't make sense of. */
function mapOfNode(name: string): SourceMap | undefined {
  // These two tell the lines of what they compile as they are in the source.
  if (bun || deno) return undefined;
  try {
    return nodeModule.findSourceMap(name);
  } catch {
    return undefined;
  }
}

/** Whether to leave out the map of a script: it is too large, or Deno keeps the app from its folder. */
const leftOut = new Map<string, boolean>();

function isLeftOut(script: string): boolean {
  let left = leftOut.get(script);
  if (left === undefined) {
    left = !mayUse({ name: 'read', path: path.dirname(script) }) || sizeOf(`${script}.map`) > MAX_MAP_BYTES;
    leftOut.set(script, left);
  }
  return left;
}

/** Whether Node keeps the maps of what is evaluated as well. */
const hasNodeMaps = () => (process as { sourceMapsEnabled?: boolean }).sourceMapsEnabled === true;

/** A number for each module that was loaded, which doesn't keep an old one from being freed. */
const numbers = new WeakMap<object, number>();
let lastNumber = 0;

/**
 * What the map of some code goes by: the module that Node has made of a
 * script, the time of its file, or the bundle that it came in. It is another
 * one once a new version runs. Undefined where nothing of that is there.
 */
export function originOf(name: string, script?: string): unknown {
  if (!script) return name.startsWith('webpack-internal:') && !hasNodeMaps() ? homeOf(name) : undefined;
  const loaded = require.cache[script];
  if (loaded) {
    let number = numbers.get(loaded);
    if (!number) numbers.set(loaded, (number = ++lastNumber));
    return number;
  }
  if (!bun && !deno) return undefined;
  return isLeftOut(script) ? 0 : timeOf(script);
}

/**
 * The map of the code that calls itself `name`, which is a url or a path.
 * `script` is the file it is in; code that was made with eval() is in none.
 * `hash` is what V8 tells evaluated code by.
 */
export function sourceMapOf(name: string, script?: string, hash?: string): SourceMap | undefined {
  if (script && isLeftOut(script)) return undefined;
  const nodes = mapOfNode(name);
  if (nodes) return nodes;
  const module = hash && evaluated(name, hash);
  if (module) return remembered(ofModules, module, () => parse(mapIn(module), script ?? name));
  if (script) return mapOfFile(name, script);
  return name.startsWith('webpack-internal:') ? mapOfModule(name) : undefined;
}
