/**
 * A stand-in for Metro, by the name of the file that netbridge knows it by. Its
 * bundles are laid out like Metro's, and it answers like Metro does: with a
 * middleware that asks for the headers before the bundle is there, in parts
 * when a phone wants that, and with /symbolicate for the lines of a stack.
 *
 *   node metro/src/Server.js <port> [an answer to give for /symbolicate]
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const [, , port = '0', symbolicate = 'right'] = process.argv;
const folder = path.join(__dirname, '..', '..');
const BOUNDARY = '3beqjf3apnqeu3h5jqorms4i';

/** By the name that Metro gives the module, what it is made of. */
const MODULES = [
  ['node_modules/react-native/Libraries/Core/InitializeCore.js', 'globals.js'],
  ['calls.js', 'calls.js'],
  ['node_modules/expo/src/winter/fetch/ExpoFetchModule.ts', 'expofetch.js'],
];

const PRELUDE = `var __BUNDLE_START_TIME__=Date.now(),__DEV__=true;
(function (global) {
  const modules = new Map();
  global.__d = (factory, id, deps, verboseName) => modules.set(id, { factory, verboseName, isInitialized: false, publicModule: { exports: {} } });
  global.__r = (id) => {
    const mod = modules.get(id);
    if (!mod.isInitialized) {
      mod.isInitialized = true;
      mod.factory(global, global.__r, undefined, undefined, mod.publicModule, mod.publicModule.exports, []);
    }
    return mod.publicModule.exports;
  };
  global.__r.getModules = () => modules;
})(globalThis);`;

/** The bundle, and where in it each file begins. */
function build(url) {
  const lines = PRELUDE.split('\n');
  const starts = [];
  MODULES.forEach(([name, file], id) => {
    lines.push('__d(function (global, require, _importDefault, _importAll, module, exports, _dependencyMap) {');
    starts.push({ from: lines.length, file: name.startsWith('node_modules') ? path.join('/project', name) : path.join(folder, file) });
    lines.push(...fs.readFileSync(path.join(folder, file), 'utf8').split('\n'));
    lines.push(`},${id},[],"${name}");`);
  });
  const isPart = url.searchParams.get('modulesOnly') === 'true';
  if (!isPart) lines.push('__r(0);', '__r(1);');
  lines.push(`//# sourceMappingURL=${url.href.replace('.bundle', '.map')}`, `//# sourceURL=${url.href.replace('?', '//&')}`);
  return { text: lines.join('\n'), starts };
}

/** What the `compression` package does to a response: it wants the headers out before it hands on the end. */
function likeCompression(res) {
  const { end } = res;
  res.end = function (...args) {
    if (!this._header) this._implicitHeader();
    return end.apply(this, args);
  };
}

const lastModified = new Date().toUTCString();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  likeCompression(res);
  if (url.pathname === '/status') {
    res.end('packager-status:running');
  } else if (url.pathname === '/symbolicate') {
    if (symbolicate === 'never') return;
    if (symbolicate === 'nonsense') {
      res.end('<html>');
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const { stack } = JSON.parse(Buffer.concat(chunks));
      const { starts } = build(new URL('http://localhost/x.bundle'));
      const found = stack.map((frame) => {
        const at = starts.filter(({ from }) => from < frame.lineNumber).pop();
        return at ? { ...frame, file: at.file, lineNumber: frame.lineNumber - at.from } : frame;
      });
      res.end(JSON.stringify({ stack: found, codeFrame: null }));
    });
  } else if (url.pathname.endsWith('.bundle')) {
    if (req.headers['if-modified-since'] === lastModified) {
      res.writeHead(304).end();
      return;
    }
    const { text } = build(url);
    const headers = {
      'X-Metro-Files-Changed-Count': '3',
      'X-Metro-Delta-ID': 'abcdef',
      'Content-Type': 'application/javascript; charset=UTF-8',
      'Last-Modified': lastModified,
      'Content-Length': String(Buffer.byteLength(text)),
    };
    if (!/multipart\/mixed/.test(req.headers.accept)) {
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      res.end(text);
      return;
    }
    const part = (some) => `${Object.entries(some).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`;
    res.writeHead(200, { 'Content-Type': `multipart/mixed; boundary="${BOUNDARY}"` });
    res.write('If you are seeing this, your client does not support multipart response');
    res.write(`\r\n--${BOUNDARY}\r\n`);
    res.write(part({ 'Content-Type': 'application/json' }));
    res.write('{"done":1,"total":3}');
    res.write(`\r\n--${BOUNDARY}\r\n`);
    res.write(part(headers));
    res.write(text);
    res.write(`\r\n--${BOUNDARY}--\r\n`);
    res.end();
  } else {
    res.writeHead(404).end(`Metro has no ${url.pathname}`);
  }
});
// Metro has some for the debugger and for hot reloading, and ends all others.
server.on('upgrade', (_req, socket) => socket.destroy());
server.listen(Number(port), '127.0.0.1', () => console.log(`Metro on ${server.address().port}`));
