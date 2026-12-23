/**
 * The lines of the app's code that calls are made from, through compiled code
 * and packages, and the calls that Next.js answers without sending them.
 */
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

/** What a build makes of STOCK: its code, and a map that has it in `source`. */
function compile(source) {
  const { outputText, sourceMapText } = ts.transpileModule(STOCK, {
    fileName: 'stock.ts',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, sourceMap: true },
  });
  const code = outputText.replace(/\/\/# sourceMappingURL=.*/, '');
  return { code, map: JSON.stringify({ ...JSON.parse(sourceMapText), sources: [source] }) };
}
const inBase64 = (text) => `data:application/json;charset=utf-8;base64,${Buffer.from(text).toString('base64')}`;

describe('compiled code', () => {
  const SOURCE = 'src/(shop)/stock list.ts';
  const wanted = `${SOURCE}:${lineOf(STOCK, 'fetch(')}`;
  const { code, map } = compile(`../${SOURCE}`);
  const compiledLine = lineOf(code, 'fetch(');
  // The dev server of Next.js 13 and 14 evaluates each module from a string.
  const evaluated = (name, comment) =>
    `((exports) => { eval(${JSON.stringify(`${code}//# sourceURL=[module]\n${comment}//# sourceURL=webpack-internal:///(rsc)/./${name}\n`)}); })(exports);`;
  let calls;

  before(async () => {
    const dir = project({
      'out/file.js': `${code}//# sourceMappingURL=file.js.map\n`,
      'out/file.js.map': map,
      'out/inline.js': `${code}//# sourceMappingURL=${inBase64(map)}\n`,
      'out/none.js': code,
      'out/broken.js': `${code}//# sourceMappingURL=${inBase64('{"version":3}')}\n`,
      '.next/server/app/page.js': evaluated('lib/stock.ts', `//# sourceMappingURL=${inBase64(compile('webpack://shop/./lib/stock.ts?a1b2').map)}\n`),
      '.next/server/app/plain.js': evaluated('lib/plain.ts', ''),
      '.next/server/app/none.js': code,
      'main.js': `
        const files = { file: './out/file', inline: './out/inline', none: './out/none', broken: './out/broken',
          next: './.next/server/app/page', plain: './.next/server/app/plain', compiled: './.next/server/app/none' };
        (async () => {
          for (const [name, file] of Object.entries(files)) await require(file).load(name);
        })();
      `,
    });
    ({ calls } = await callsOf(dir, 'main.js', 7));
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

  it('is left out when it is what Next.js compiled, and there is no map', () => {
    assert.match(places(calls.compiled)[0], /^main\.js:\d+$/);
  });
});

describe('a package next to the app in a workspace', () => {
  const SOURCE = 'packages/api/src/stock.ts';
  const wanted = `../../${SOURCE}:${lineOf(STOCK, 'fetch(')}`;
  const built = (source) => {
    const { code, map } = compile(source);
    return `${code}//# sourceMappingURL=${inBase64(map)}\n`;
  };
  const { code, map } = compile(`../../../${SOURCE}`);
  const sections = [{ offset: { line: 0, column: 0 }, map: JSON.parse(map) }];
  const inSections = (more) => `${code}//# sourceMappingURL=${inBase64(JSON.stringify({ version: 3, ...more, sections }))}\n`;
  let dir;
  before(() => {
    dir = project({
      [SOURCE]: STOCK,
      'apps/web/out/webpack.js': built(`webpack://web/../../${SOURCE}`),
      'apps/web/out/turbopack.js': built(`turbopack:///[project]/${SOURCE}`),
      'apps/web/out/sections.js': inSections({}),
      // The way Turbopack writes it. Node reads this one, and leaves the names alone.
      'apps/web/out/sources.js': inSections({ sources: [] }),
      'apps/web/main.js': `
        (async () => {
          for (const name of ['webpack', 'turbopack', 'sections', 'sources']) await require('./out/' + name).load(name);
        })();
      `,
    });
  });

  // Node reads the maps itself with the flag, and has its own way with the names in them.
  for (const flags of [[], ['--enable-source-maps']]) {
    it(`is found from the names that bundlers give its files ${flags}`.trim(), async () => {
      const { calls } = await callsOf(path.join(dir, 'apps', 'web'), 'main.js', 4, flags);
      const found = Object.entries(calls).map(([name, e]) => [name, places(e)[0]]);
      assert.deepEqual(Object.fromEntries(found), { webpack: wanted, turbopack: wanted, sections: wanted, sources: wanted });
    });
  }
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

describe('minified code', () => {
  it('has no line for a call of a function that was written in its place', async () => {
    const MENU = "export const menu = (url) => {\n  return fetch(url + 'inlined');\n};\n";
    const code = "exports.page=u=>(()=>{return fetch(u+'inlined')})();";
    const map = mapWith(
      ['../src/page.ts', '../src/menu.ts'],
      [
        [code.indexOf('(()'), 0, 2, 32],
        [code.indexOf('fetch('), 1, 1, 9],
        [code.indexOf('})()'), 1, 2, 0],
      ]
    );
    const dir = project({
      'src/menu.ts': MENU,
      'src/page.ts': "import { menu } from './menu';\n\nexport const page = (url) => menu(url);\n",
      'out/page.js': `${code}\n//# sourceMappingURL=${inBase64(map)}\n`,
      'main.js': "require('./out/page').page(process.env.TARGET_ORIGIN + '/json?call=');\n",
    });
    const { calls } = await callsOf(dir, 'main.js', 1);
    assert.deepEqual(places(calls.inlined), [`src/menu.ts:${lineOf(MENU, 'fetch(')}`, 'main.js:1']);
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
      'main.js': `
        const { retry, heartbeat } = require('retry');
        const axios = require('axios');
        const url = process.env.TARGET_ORIGIN + '/json?call=';
        retry(() => axios.get(url + 'app')); // the app's
        setTimeout(heartbeat, 5, url + 'package');
        axios.later(url + 'client');
      `,
    });
    ({ calls } = await callsOf(dir, 'main.js', 3));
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
  });
});
