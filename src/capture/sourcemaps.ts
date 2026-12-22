/**
 * Finds the source map of a script that runs in this process. Node keeps track
 * of them only under --enable-source-maps. The dev servers of Next.js 15 and
 * later, tsx and Vite run with it; for the rest the map is read here, from
 * where the build left it.
 *
 * A map takes about 25 ms per MB to read, once per script.
 */
import * as fs from 'fs';
import * as nodeModule from 'module';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { now } from './clock';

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
  return new nodeModule.SourceMap(payload);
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

// ---------------------------------------------------------------------------
// Next.js 13 and 14 have webpack write each module as a string for eval(),
// with its map in a comment at the end. A module can be in the bundles of
// several pages, and the ones not looked at anymore are left as they were
// when the module changes. So it is looked up in the bundle loaded last.
// ---------------------------------------------------------------------------

interface Bundle {
  file: string;
  mtimeMs: number;
  /** The app's modules in it, by the name their code goes by. */
  modules: string[];
}

const NEXT_BUNDLE = /[\\/]\.next[\\/]server[\\/].*\.js$/;
const MODULE = /\\n\/\/# sourceURL=(webpack-internal:\/\/\/[^"\\]+)\\n/g;
const bundles = new Map<string, Bundle>();
/** The bundle to look in for a module. */
const homes = new Map<string, Bundle>();
/** How long to go by the last look at the bundles: a page takes longer to compile. */
const LOOK_AGAIN_MS = 200;
let lookedAt = 0;

function lookAtBundles(): void {
  // In the order they were loaded: one that changed is loaded again.
  for (const file of Object.keys(require.cache)) {
    if (!NEXT_BUNDLE.test(file)) continue;
    const { mtimeMs } = fs.statSync(file);
    let bundle = bundles.get(file);
    if (bundle?.mtimeMs !== mtimeMs) {
      const names = Array.from(fs.readFileSync(file, 'utf8').matchAll(MODULE), (m) => m[1]);
      bundle = { file, mtimeMs, modules: names.filter((name) => !name.includes('/node_modules/')) };
      bundles.set(file, bundle);
    }
    for (const name of bundle.modules) homes.set(name, bundle);
  }
}

function homeOf(module: string): Bundle | undefined {
  if (now() - lookedAt > LOOK_AGAIN_MS) {
    lookedAt = now();
    lookAtBundles();
  }
  return homes.get(module);
}

function mapInBundle(module: string, { file }: Bundle): SourceMap | undefined {
  const text = fs.readFileSync(file, 'utf8');
  const end = text.lastIndexOf(`\\n//# sourceURL=${module}\\n`);
  const start = text.lastIndexOf(';base64,', end) + ';base64,'.length;
  return end < 0 ? undefined : parse(Buffer.from(text.slice(start, end), 'base64').toString(), file);
}

// ---------------------------------------------------------------------------

/** Has Node read the map, the first time it is asked for. Node 21 throws for one it can't make sense of. */
function mapOfNode(name: string): SourceMap | undefined {
  try {
    return nodeModule.findSourceMap(name);
  } catch {
    return undefined;
  }
}

/** The maps read here, and what each was read from. */
const read = new Map<string, { from: Bundle | string; map?: SourceMap }>();
const tooLarge = new Map<string, boolean>();

/**
 * The map of the code that calls itself `name`, which is a url or a path.
 * `script` is the file it is in; code that was made with eval() is in none.
 */
export function sourceMapOf(name: string, script?: string): SourceMap | undefined {
  if (script) {
    let large = tooLarge.get(script);
    if (large === undefined) tooLarge.set(script, (large = sizeOf(`${script}.map`) > MAX_MAP_BYTES));
    if (large) return undefined;
  }
  const nodes = mapOfNode(name);
  if (nodes) return nodes;
  const from = script ?? (name.startsWith('webpack-internal:') ? homeOf(name) : undefined);
  if (!from) return undefined;
  let known = read.get(name);
  if (known?.from !== from) {
    known = { from };
    read.set(name, known);
    try {
      known.map = typeof from === 'string' ? mapOfScript(from) : mapInBundle(name, from);
    } catch {
      /* one that makes no sense: the code is shown as it runs */
    }
  }
  return known?.map;
}
