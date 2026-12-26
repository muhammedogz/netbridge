/** The lines of the app's code that calls are made from, through compiled code and packages. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { FIXTURES, runCli, settled, startOrigin, waitFor } from './helpers.mjs';

let origin;
const dirs = [];
before(async () => {
  origin = await startOrigin();
});
after(async () => {
  await origin?.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A project of its own in a temporary folder. */
function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-site-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

/** Run `main` in a folder to its end; resolves with its calls by the name in their url. */
async function callsOf(cwd, main, count, flags = []) {
  const command = [process.execPath, ...flags, main];
  const nb = await runCli({ args: ['--keep-open'], command, cwd, env: { TARGET_ORIGIN: origin.url } });
  try {
    await waitFor(() => nb.output.includes('the command ended'), { label: 'the end of the command' });
    const list = await nb.waitForRequests((l) => l.length === count && l.every(settled), `${count} settled calls\n${nb.output}`);
    return { calls: Object.fromEntries(list.map((e) => [new URL(e.url).searchParams.get('call'), e])), output: nb.output };
  } finally {
    await nb.stop();
  }
}

const place = (l) => (l.line ? `${l.file}:${l.line}` : l.file);
const places = (e) => (e.stack ?? []).map(place);
/** Number of the first line with `text` in it. */
const lineOf = (source, text) => source.split('\n').findIndex((l) => l.includes(text)) + 1;

/** The lines a comment names, by how far they are from the call: `@http:1`. */
function markedLines(dir, files) {
  const lines = {};
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    text.split('\n').forEach((line, i) => {
      for (const [, name, at] of line.matchAll(/@([\w-]+):(\d)/g)) (lines[name] ??= [])[at] = `${file}:${i + 1}`;
    });
  }
  return lines;
}

describe('the lines a call was made from', () => {
  const dir = path.join(FIXTURES, 'callsites');
  const marked = markedLines(dir, ['main.mjs', 'lib/api.mjs']);
  let calls;
  let output;
  before(async () => {
    ({ calls, output } = await callsOf(dir, 'main.mjs', Object.keys(marked).length));
  });

  for (const [name, lines] of Object.entries(marked)) {
    it(`are the app's own, the innermost first: ${name}`, () => {
      assert.deepEqual(places(calls[name]).slice(0, lines.length), lines);
    });
  }

  it('say which function they are in, and the column', () => {
    assert.deepEqual(
      calls.method.stack.slice(0, 3).map((l) => l.name),
      ['getJson', 'Orders.latest', 'page']
    );
    const [line] = calls.method.stack;
    const text = fs.readFileSync(path.join(dir, line.file), 'utf8').split('\n')[line.line - 1];
    assert.equal(text.indexOf('fetch(') + 1, line.column);
  });

  it('are taken without touching what the app has set on Error', () => {
    assert.match(output, /^\[settings\] as they were$/m);
  });

  it('are taken when the app has a setter there, and wants to know who else sets it', async () => {
    const dir = project({
      'main.js': `
        const accessor = { get: () => undefined, set: () => console.log('[setter] called'), configurable: true };
        Object.defineProperty(Error, 'prepareStackTrace', accessor);
        fetch(process.env.TARGET_ORIGIN + '/json?call=accessor').then(() => {
          const { set } = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
          console.log('[setter] ' + (set === accessor.set ? 'still there' : 'gone'));
        });
      `,
    });
    const run = await callsOf(dir, 'main.js', 1);
    assert.deepEqual(places(run.calls.accessor), ['main.js:4']);
    assert.deepEqual(run.output.match(/^\[setter\].*$/gm), ['[setter] still there']);
  });
});

// Four lines that compiling takes out, so that the numbers differ.
const STOCK = `interface Stock {
  route: string;
}

export async function load(name: string): Promise<Stock> {
  const res = await fetch(\`\${process.env.TARGET_ORIGIN}/json?call=\${name}\`);
  return (await res.json()) as Stock;
}
`;

/** What a build makes of a module: its code, and a map that has it in `source`, with its text if `more` says so. */
function compile(source, text = STOCK, module = ts.ModuleKind.CommonJS, more = {}) {
  const { outputText, sourceMapText } = ts.transpileModule(text, {
    fileName: 'module.ts',
    compilerOptions: { module, target: ts.ScriptTarget.ES2022, sourceMap: true },
  });
  const code = outputText.replace(/\/\/# sourceMappingURL=.*/, '');
  return { code, map: JSON.stringify({ ...JSON.parse(sourceMapText), sources: [source], ...more }) };
}
const inBase64 = (text) => `data:application/json;charset=utf-8;base64,${Buffer.from(text).toString('base64')}`;
/** The code with its map in the last line. */
const withMap = ({ code, map }) => `${code}//# sourceMappingURL=${inBase64(map)}\n`;

/**
 * A page of the dev server of Next.js 13 and 14: it evaluates each module from
 * a string, in a function that goes by the name of the module. The last one is
 * the page itself.
 */
function bundle(modules) {
  const names = Object.keys(modules);
  const list = names.map((name) => {
    const { code, map } = modules[name];
    const comment = map ? `//# sourceMappingURL=${inBase64(map)}\n` : '';
    const text = `${code}//# sourceURL=[module]\n${comment}//# sourceURL=webpack-internal:///(rsc)/./${name}.ts\n`;
    return `${JSON.stringify(`(rsc)/./${name}.ts`)}: ((exports, require) => {\n\neval(${JSON.stringify(text)});\n\n/***/ })`;
  });
  return `const modules = {\n${list.join(',\n')}\n};
const load = (name, exports = {}) => (modules['(rsc)/./' + name + '.ts'](exports, load), exports);
module.exports = load(${JSON.stringify(names.at(-1))});
`;
}

describe('compiled code', () => {
  const SOURCE = 'src/(shop)/stock list.ts';
  const wanted = `${SOURCE}:${lineOf(STOCK, 'fetch(')}`;
  const { code, map } = compile(`../${SOURCE}`);
  const compiledLine = lineOf(code, 'fetch(');
  // What a loader or a bundler made, and what the map of a package has for sources it came without.
  const FOREIGN = [
    'webpack://shop/?80d6',
    'webpack://shop/webpack/startup',
    '/turbopack/[turbopack-node]/ipc.ts',
    'webpack://shop/../../../src/client/page.tsx',
    'webpack://shop/./node_modules/api/src/index.ts',
  ];
  // Where a name has characters that mean something else in a url. Turbopack writes them as numbers, and webpack as they are.
  const ODD = {
    'lib/%5Fhidden/stock.ts': 'webpack://shop/./lib/%5Fhidden/stock.ts',
    'lib/50%/stock.ts': 'webpack://shop/./lib/50%/stock.ts',
    'lib/süß/stock.ts': 'turbopack:///[project]/lib/s%C3%BC%C3%9F/stock.ts',
  };
  let calls;

  before(async () => {
    const dir = project({
      ...Object.fromEntries(FOREIGN.map((source, i) => [`out/foreign${i}.js`, withMap(compile(source))])),
      ...Object.fromEntries(Object.values(ODD).map((source, i) => [`out/odd${i}.js`, withMap(compile(source))])),
      ...Object.fromEntries(Object.keys(ODD).map((file) => [file, STOCK])),
      'out/file.js': `${code}//# sourceMappingURL=file.js.map\n`,
      'out/file.js.map': map,
      'out/inline.js': withMap({ code, map }),
      'out/none.js': code,
      'out/broken.js': withMap({ code, map: '{"version":3}' }),
      '.next/server/app/page.js': bundle({ 'lib/stock': compile('webpack://shop/./lib/stock.ts?a1b2') }),
      '.next/server/app/plain.js': bundle({ 'lib/plain': { code } }),
      '.next/server/app/spaced.js': bundle({ 'lib/two words/in stock': compile('webpack://shop/./lib/two words/in stock.ts?a1b2') }),
      '.next/server/app/none.js': code,
      'main.js': `
        const files = { file: './out/file', inline: './out/inline', none: './out/none', broken: './out/broken',
          next: './.next/server/app/page', plain: './.next/server/app/plain', spaced: './.next/server/app/spaced',
          compiled: './.next/server/app/none' };
        for (const i of ${JSON.stringify(Object.keys(FOREIGN))}) files['foreign' + i] = './out/foreign' + i;
        for (const i of ${JSON.stringify(Object.keys(Object.keys(ODD)))}) files['odd' + i] = './out/odd' + i;
        const loaded = Object.entries(files).map(([name, file]) => [name, require(file)]);
        (async () => {
          for (const [name, { load }] of loaded) await load(name);
        })();
      `,
    });
    ({ calls } = await callsOf(dir, 'main.js', 8 + FOREIGN.length + Object.keys(ODD).length));
  });

  it('is shown as its source, by a map in a file or in the code itself', () => {
    assert.deepEqual([places(calls.file)[0], places(calls.inline)[0]], [wanted, wanted]);
    assert.equal(calls.file.stack[0].name, 'load');
    assert.match(places(calls.file)[1], /^main\.js:\d+$/);
  });

  it('is shown as it runs when there is no map, or none that makes sense', () => {
    assert.equal(places(calls.none)[0], `out/none.js:${compiledLine}`);
    assert.equal(places(calls.broken)[0], `out/broken.js:${compiledLine}`);
  });

  it('is found in the bundles of Next.js 13 and 14, and only its file without a map', () => {
    assert.equal(places(calls.next)[0], `lib/stock.ts:${lineOf(STOCK, 'fetch(')}`);
    assert.equal(places(calls.plain)[0], 'lib/plain.ts');
  });

  it('is found by a name with a space in it, or a percent sign', () => {
    const line = lineOf(STOCK, 'fetch(');
    assert.equal(places(calls.spaced)[0], `lib/two words/in stock.ts:${line}`);
    const odd = Object.keys(ODD).map((_, i) => places(calls[`odd${i}`])[0]);
    assert.deepEqual(odd, Object.keys(ODD).map((file) => `${file}:${line}`));
  });

  it('is left out when it is what Next.js compiled, and there is no map', () => {
    assert.match(places(calls.compiled)[0], /^main\.js:\d+$/);
  });

  it("is left out when it isn't the app's", () => {
    for (const [i, source] of FOREIGN.entries()) assert.match(places(calls[`foreign${i}`])[0], /^main\.js:\d+$/, source);
  });
});

describe('a package next to the app in a workspace', () => {
  const SOURCE = 'packages/api/src/stock.ts';
  const wanted = `../../${SOURCE}:${lineOf(STOCK, 'fetch(')}`;
  const built = (source) => withMap(compile(source));
  const { code, map } = compile(`../../../${SOURCE}`);
  const sections = [{ offset: { line: 0, column: 0 }, map: JSON.parse(map) }];
  const inSections = (more) => `${code}//# sourceMappingURL=${inBase64(JSON.stringify({ version: 3, ...more, sections }))}\n`;
  let dir;
  before(() => {
    dir = project({
      [SOURCE]: STOCK,
      'apps/web/out/webpack.js': built(`webpack://web/../../${SOURCE}`),
      'apps/web/out/turbopack.js': built(`turbopack:///[project]/${SOURCE}`),
      // Up to Next.js 14.
      'apps/web/out/turbo.js': built(`/turbopack/[project]/${SOURCE}`),
      'apps/web/out/sections.js': inSections({}),
      // The way Turbopack writes it. Node reads this one, and leaves the names alone.
      'apps/web/out/sources.js': inSections({ sources: [] }),
      'apps/web/main.js': `
        (async () => {
          for (const name of ['webpack', 'turbopack', 'turbo', 'sections', 'sources']) await require('./out/' + name).load(name);
        })();
      `,
    });
  });

  // Turbopack counts from the folder of the workspace, and webpack from the one of the app.
  it('is told from a file by the same path in the app, by what is in it', async () => {
    const texts = { app: STOCK, workspace: `// One line more\n${STOCK}` };
    const both = Object.fromEntries(
      Object.entries(texts).map(([name, text]) => {
        const built = compile('turbopack:///[project]/lib/stock.ts', text, undefined, { sourcesContent: [text] });
        return [`apps/web/out/${name}.js`, withMap(built)];
      })
    );
    const dir = project({
      ...both,
      'lib/stock.ts': texts.workspace,
      'apps/web/lib/stock.ts': texts.app,
      'apps/web/main.js': "(async () => { for (const name of ['app', 'workspace']) await require('./out/' + name).load(name); })();\n",
    });
    const { calls } = await callsOf(path.join(dir, 'apps', 'web'), 'main.js', 2);
    const line = lineOf(STOCK, 'fetch(');
    assert.deepEqual([places(calls.app)[0], places(calls.workspace)[0]], [`lib/stock.ts:${line}`, `../../lib/stock.ts:${line + 1}`]);
  });

  // Node reads the maps itself with the flag, and has its own way with the names in them.
  for (const flags of [[], ['--enable-source-maps']]) {
    it(`is found from the names that bundlers give its files ${flags}`.trim(), async () => {
      const { calls } = await callsOf(path.join(dir, 'apps', 'web'), 'main.js', 5, flags);
      const found = Object.entries(calls).map(([name, e]) => [name, places(e)[0]]);
      assert.deepEqual(Object.fromEntries(found), {
        webpack: wanted,
        turbopack: wanted,
        turbo: wanted,
        sections: wanted,
        sources: wanted,
      });
    });
  }
});

describe('code that is loaded again after an edit', () => {
  /** STOCK with this many lines more at the top. */
  const edited = (lines) => '\n'.repeat(lines) + STOCK;
  const line = (lines) => `lib/stock.ts:${lines + lineOf(STOCK, 'fetch(')}`;

  it('has the lines of the version that runs, required or imported', async () => {
    const added = [0, 3, 5, 9, 2];
    const LATE = 'export const late = (name: string) => load(name);\n';
    const versions = (module) => added.map((lines) => withMap(compile('../lib/stock.ts', edited(lines) + LATE, module)));
    const dir = project({
      'versions.json': JSON.stringify([versions(ts.ModuleKind.CommonJS), versions(ts.ModuleKind.ES2022)]),
      'main.mjs': `
        import fs from 'fs';
        import { createRequire } from 'module';
        const require = createRequire(import.meta.url);
        const [required, imported] = JSON.parse(fs.readFileSync('versions.json', 'utf8'));
        const loaded = [];
        fs.mkdirSync('out');
        for (const i of required.keys()) {
          fs.writeFileSync('out/stock.cjs', required[i]);
          fs.writeFileSync('out/stock.mjs', imported[i]);
          delete require.cache[require.resolve('./out/stock.cjs')];
          loaded.push(await import('./out/stock.mjs?t=' + i));
          await require('./out/stock.cjs').load('required-' + i);
          await loaded[i].load('imported-' + i);
        }
        // Code of an old version can still run, in a timer for example.
        await loaded[0].late('imported-old');
        await loaded[3].load('imported-last');
      `,
    });
    const { calls } = await callsOf(dir, 'main.mjs', 2 * added.length + 2);
    for (const [i, lines] of added.entries()) {
      assert.deepEqual([places(calls[`required-${i}`])[0], places(calls[`imported-${i}`])[0]], [line(lines), line(lines)]);
    }
    assert.equal(places(calls['imported-last'])[0], line(9));
    // The maps of a few are kept, and the lines that were looked for by then. What is on disk by now would give a wrong one.
    assert.equal(places(calls['imported-old'])[0], line(0));
    assert.match(places(calls['imported-old'])[1], /^out\/stock\.mjs:\d+$/);
  });

  it('is found in the page that was compiled last, wherever Next.js 13 and 14 write their pages', async () => {
    const PAGE = `import { load } from 'lib/stock';
import { load as loadOther } from 'lib/other';

export type Props = { name: string };

export const page = ({ name }: Props) => load(name);
export const late = ({ name }: Props) => loadOther(name);
`;
    const stock = (lines) => compile('webpack://shop/./lib/stock.ts?a1b2', edited(lines));
    const page = (lines) =>
      bundle({ 'lib/other': stock(0), 'lib/stock': stock(lines), 'app/page': compile('webpack://shop/./app/page.ts?c3d4', PAGE) });
    const dir = project({
      'build/server/app/first.js': page(0),
      'build/server/app/second.js': page(4),
      'main.js': `
        const fs = require('fs');
        (async () => {
          await require('./build/server/app/first').page({ name: 'first' });
          await new Promise((resolve) => setTimeout(resolve, 300)); // they are looked for every now and then
          const second = require('./build/server/app/second');
          await second.page({ name: 'second' });
          fs.appendFileSync('build/server/app/second.js', '// compiled again');
          await second.late({ name: 'late' });
        })();
      `,
    });
    const { calls } = await callsOf(dir, 'main.js', 3);
    const lineInPage = (text) => `app/page.ts:${lineOf(PAGE, text)}`;
    assert.deepEqual(places(calls.first).slice(0, 2), [line(0), lineInPage(' load(name)')]);
    assert.deepEqual(places(calls.second).slice(0, 2), [line(4), lineInPage(' load(name)')]);
    // This module wasn't looked at before the file changed. All that is sure then is its name.
    assert.deepEqual(places(calls.late).slice(0, 2), ['lib/other.ts', lineInPage(' loadOther(name)')]);
  });
});

/** A source map with these entries: column in the code, file, line and column in it, all from 0. */
function mapWith(sources, entries) {
  const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const digits = (n) => {
    let rest = n < 0 ? (-n << 1) | 1 : n << 1;
    let text = '';
    do {
      text += DIGITS[(rest & 31) | (rest > 31 ? 32 : 0)];
      rest >>= 5;
    } while (rest);
    return text;
  };
  let last = [0, 0, 0, 0];
  const mappings = entries.map((entry) => {
    const text = entry.map((n, i) => digits(n - last[i])).join('');
    last = entry;
    return text;
  });
  return JSON.stringify({ version: 3, sources, names: [], mappings: mappings.join(',') });
}

describe('a module that Vite up to 7 runs', () => {
  it('has the lines of the version that runs, without --enable-source-maps', { skip: process.version.startsWith('v18.') && 'Node 18 does not tell the versions apart' }, async () => {
    // Vite has `"use strict";` in the first line, and the constructor adds two.
    const evaluated = (lines, mark) => {
      const { outputText, sourceMapText } = ts.transpileModule('\n'.repeat(lines) + STOCK.replace('export async function load', 'exports.load = async function load').replace(/^export /gm, ''), {
        fileName: 'stock.ts', compilerOptions: { sourceMap: true, module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
      });
      const map = JSON.parse(sourceMapText);
      map.mappings = `;;${map.mappings}`;
      const text = Buffer.from(JSON.stringify(map)).toString('base64');
      const [name, comment] = ['# sourceURL=', '# sourceMappingURL=data:application/json;charset=utf-8;base64,'];
      return `"use strict";${outputText.replace(/\/\/# sourceMappingURL.*\s*$/, '')}\n//${name}${mark}\n//# sourceMappingSource=vite-generated\n//${comment}${text}\n`;
    };
    const dir = project({
      'node_modules/vite/package.json': '{"name":"vite"}',
      'lib/stock.ts': STOCK,
      'main.mjs': `
        import fs from 'fs';
        import path from 'path';
        const AsyncFunction = async function () {}.constructor;
        console.log(AsyncFunction.name, AsyncFunction === (async () => {}).constructor, (async () => {}) instanceof AsyncFunction, new AsyncFunction('a', 'return a') instanceof AsyncFunction);
        const run = async (code) => {
          const exports = {};
          await new AsyncFunction('exports', 'other', code.replaceAll('NAME', path.resolve('lib/stock.ts')))(exports);
          return exports;
        };
        const [first, second, plain] = JSON.parse(fs.readFileSync('versions.json', 'utf8'));
        const old = await run(first);
        await old.load('first');
        await (await run(second)).load('second');
        await old.load('old');
        await (await run(plain)).load('plain');
      `,
    });
    const versions = [evaluated(0, 'NAME'), evaluated(4, 'NAME'), evaluated(0, 'NAME').replace(/\/\/# sourceMappingURL.*/, '')];
    fs.writeFileSync(path.join(dir, 'versions.json'), JSON.stringify(versions));
    const { calls, output } = await callsOf(dir, 'main.mjs', 4);
    assert.match(output, /AsyncFunction true true true/);
    const line = lineOf(STOCK, 'fetch(');
    assert.deepEqual(['first', 'second', 'old', 'plain'].map((name) => places(calls[name])[0]), [`lib/stock.ts:${line}`, `lib/stock.ts:${line + 4}`, `lib/stock.ts:${line}`, 'lib/stock.ts']);
  });
});

describe('minified code', () => {
  const MENU = 'export const menu = (url) => {\n  return fetch(url);\n};\n';
  const inMenu = `src/menu.ts:${lineOf(MENU, 'fetch(')}`;
  const sources = ['../src/page.ts', '../src/menu.ts'];
  let calls;
  before(async () => {
    const inlined = 'exports.page=u=>(()=>{return fetch(u)})();\n';
    const renamed = 'const t=u=>fetch(u);exports.page=u=>t(u);\n';
    const dir = project({
      'src/menu.ts': MENU,
      'src/page.ts': "import { menu } from './menu';\n\nexport const page = (url) => menu(url);\n",
      'out/inlined.js': withMap({
        code: inlined,
        map: mapWith(sources, [
          [inlined.indexOf('(()'), 0, 2, 32],
          [inlined.indexOf('fetch('), 1, 1, 9],
          [inlined.indexOf('})()'), 1, 2, 0],
        ]),
      }),
      'out/renamed.js': withMap({
        code: renamed,
        map: mapWith(sources, [
          [renamed.indexOf('fetch('), 1, 1, 9],
          [renamed.indexOf('t(u)'), 0, 2, 29],
        ]),
      }),
      'main.js': `
        for (const name of ['inlined', 'renamed']) require('./out/' + name).page(process.env.TARGET_ORIGIN + '/json?call=' + name);
      `,
    });
    ({ calls } = await callsOf(dir, 'main.js', 2));
  });

  it('has no line for a call of a function that was written in its place', () => {
    assert.deepEqual(places(calls.inlined), [inMenu, 'main.js:2']);
  });

  it('has the names that are left, and not the letters the others became', () => {
    assert.deepEqual(places(calls.renamed), [inMenu, 'src/page.ts:3', 'main.js:2']);
    assert.deepEqual(
      calls.renamed.stack.map((l) => l.name),
      [undefined, 'page', undefined]
    );
  });
});

describe('a loader that has its maps in its own stack traces', () => {
  it('is asked for the line, whatever is in the name', async () => {
    const dir = project({
      // As ts-node and others have it. The columns tell the calls apart.
      'main.js': `
        const path = require('path');
        const url = process.env.TARGET_ORIGIN + '/json?call=';
        Error.prepareStackTrace = (err, sites) => err + sites.map((site) => {
          const file = path.join(__dirname, 'app', '(shop)', '[id]', 'page (1).tsx');
          return site.getFunctionName() === 'named' ? '\\n    at Page.named [as load] (' + file + ':12:7)' : '\\n    at async ' + file + ':34:5';
        }).join('');
        function named() { return fetch(url + 'named'); }
        named().then(() => fetch(url + 'bare'));
      `,
    });
    const { calls } = await callsOf(dir, 'main.js', 2);
    assert.equal(places(calls.named)[0], 'app/(shop)/[id]/page (1).tsx:12');
    assert.equal(places(calls.bare)[0], 'app/(shop)/[id]/page (1).tsx:34');
  });

  it('is asked for as long as it is there, also about a line that made a call before', async () => {
    const dir = project({
      'main.js': `
        const call = (name) => fetch(process.env.TARGET_ORIGIN + '/json?call=' + name);
        const page = require('path').join(__dirname, 'app', 'page.tsx');
        const hook = (line) => (err, sites) => err + sites.map(() => '\\n    at ' + page + ':' + line + ':3').join('');
        (async () => {
          for (const [name, prepare] of [['before', undefined], ['first', hook(7)], ['second', hook(8)], ['after', undefined]]) {
            Error.prepareStackTrace = prepare;
            await call(name);
          }
        })();
      `,
    });
    const { calls } = await callsOf(dir, 'main.js', 4);
    const lines = ['before', 'first', 'second', 'after'].map((name) => places(calls[name])[0]);
    assert.deepEqual(lines, ['main.js:2', 'app/page.tsx:7', 'app/page.tsx:8', 'main.js:2']);
  });
});

describe('the name of a function', () => {
  it('is left out when a bundler made it up', async () => {
    const dir = project({
      'main.js': `
        const send = (name) => fetch(process.env.TARGET_ORIGIN + '/json?call=' + name);
        const modules = {
          1234() { send('number'); },
          __TURBOPACK__module__evaluation__() { send('module'); },
          kullanıcıGetir() { send('letters'); },
        };
        for (const run of Object.values(modules)) run();
      `,
    });
    const { calls } = await callsOf(dir, 'main.js', 3);
    const names = Object.entries(calls).map(([name, e]) => [name, e.stack[1].name]);
    assert.deepEqual(Object.fromEntries(names), { number: undefined, module: undefined, letters: 'kullanıcıGetir' });
  });

  it('is what it goes by in the code, without all that V8 finds around it', async () => {
    const dir = project({
      'main.js': `
        const send = (name) => fetch(process.env.TARGET_ORIGIN + '/json?call=' + name);
        const routes = { users: {} };
        exports.load = () => send('exported');
        exports.jobs = { every: [() => send('listed')] };
        routes.users.get = () => send('kept');
        (0, exports.load)();
        (0, exports.jobs.every[0])();
        routes.users.get();
      `,
    });
    const { calls } = await callsOf(dir, 'main.js', 3);
    const names = Object.entries(calls).map(([name, e]) => [name, e.stack[1].name]);
    assert.deepEqual(Object.fromEntries(names), { exported: 'load', listed: undefined, kept: 'get' });
  });
});

describe('a folder that was opened through a link', () => {
  it('has its files by their names in there', async () => {
    const dir = project({ 'lib/main.mjs': "await (await fetch(process.env.TARGET_ORIGIN + '/json?call=linked')).text();\n" });
    const link = `${dir}-link`;
    fs.symlinkSync(dir, link, 'junction');
    try {
      const { calls } = await callsOf(link, 'lib/main.mjs', 1);
      assert.deepEqual(places(calls.linked), ['lib/main.mjs:1']);
    } finally {
      fs.unlinkSync(link);
    }
  });
});

describe('packages', () => {
  const RETRY = `exports.retry = (fn) => fn();
exports.heartbeat = function heartbeat(url) {
  return fetch(url);
};
`;
  let calls;
  before(async () => {
    const dir = project({
      'node_modules/retry/index.js': RETRY,
      'node_modules/axios/index.js': 'exports.get = (url) => fetch(url);\nexports.later = (url) => { setTimeout(() => fetch(url), 5); };\n',
      'node_modules/next/dist/compiled/edge-runtime/index.js': 'exports.run = (url) => { setTimeout(() => fetch(url), 5); };\n',
      'main.js': `
        const { retry, heartbeat } = require('retry');
        const axios = require('axios');
        const url = process.env.TARGET_ORIGIN + '/json?call=';
        retry(() => axios.get(url + 'app')); // the app's
        setTimeout(heartbeat, 5, url + 'package');
        axios.later(url + 'client');
        require('next/dist/compiled/edge-runtime').run(url + 'edge');
      `,
    });
    ({ calls } = await callsOf(dir, 'main.js', 4));
  });

  it('are left out where the app is on the stack', () => {
    assert.deepEqual(places(calls.app), ['main.js:5']);
  });

  it('are named where it is not', () => {
    assert.deepEqual(places(calls.package), [`node_modules/retry/index.js:${lineOf(RETRY, 'fetch(')}`]);
    assert.equal(calls.package.stack[0].name, 'heartbeat');
  });

  it('are not named for sending what others ask them to', () => {
    assert.equal(calls.client.stack, undefined);
    assert.equal(calls.edge.stack, undefined);
  });
});
