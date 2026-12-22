/**
 * Loads a module of the web UI (ui-src/src) for a test, with no bundler and
 * no browser: TypeScript is transpiled in memory, and imports of the code the
 * UI shares with the Node side resolve to the built dist/.
 */
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import ts from 'typescript';
import { ROOT } from './helpers.mjs';

const require = createRequire(import.meta.url);
const SRC = path.join(ROOT, 'src') + path.sep;
const loaded = new Map();

function load(file) {
  if (loaded.has(file)) return loaded.get(file);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    fileName: file,
  });
  const mod = { exports: {} };
  loaded.set(file, mod.exports);
  const resolve = (id) => {
    if (!id.startsWith('.')) return require(id);
    const target = path.resolve(path.dirname(file), id);
    if (target.startsWith(SRC)) return require(path.join(ROOT, 'dist', target.slice(SRC.length)));
    return load(['.ts', '.tsx'].map((ext) => target + ext).find((f) => fs.existsSync(f)));
  };
  new Function('require', 'module', 'exports', outputText)(resolve, mod, mod.exports);
  return mod.exports;
}

/** The exports of `ui-src/src/<name>`. */
export const loadUi = (name) => load(path.join(ROOT, 'ui-src', 'src', name));
