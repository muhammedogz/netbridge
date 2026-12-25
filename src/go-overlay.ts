/**
 * Works out what the go command is started with, for agents/go/bin/go:
 *
 *   node go-overlay.js <the real go> run -race .
 *
 * It prints the arguments with an -overlay among them, each with a zero byte
 * behind it, and GOROOT=<folder> in front if it takes the `go` in there. The overlay is a file that names others: those of our agent, which
 * are new in net/http and runtime, and copies of a few files of the standard
 * library with calls to the agent put in. Go keeps what it builds by what is in
 * the files, so a run without netbridge never gets any of this.
 *
 * If something isn't as expected, nothing is printed, and the app is built as
 * ever. The first time for a version of Go the files are compiled here, so that
 * a mistake in them can't become an error in the build of the user.
 */
import { execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const AGENT = path.join(__dirname, 'agents', 'go');
/** Go prints the longest of them, `go: updates to go.mod needed`, without looking at it. */
const MAX_OUTPUT = 64 << 20;

/** The path of a file as the go command looks for it, and the one that it reads instead. */
type Replace = Record<string, string>;

interface GoEnv {
  GOROOT: string;
  GOVERSION: string;
  GOFLAGS: string;
  GOMOD: string;
  GOWORK: string;
  GOMODCACHE: string;
  GOOS: string;
  GOARCH: string;
  GOHOSTOS: string;
  GOHOSTARCH: string;
  GOEXPERIMENT: string;
}
const NAMES: (keyof GoEnv)[] = ['GOROOT', 'GOVERSION', 'GOFLAGS', 'GOMOD', 'GOWORK', 'GOMODCACHE', 'GOOS', 'GOARCH', 'GOHOSTOS', 'GOHOSTARCH', 'GOEXPERIMENT'];

/** A reason to leave the build alone. */
class NotThis extends Error {}

function debug(text: string): void {
  if (process.env.NETBRIDGE_DEBUG) process.stderr.write(`[netbridge] Go: ${text}\n`);
}

/** The value of a flag, which can have one or two dashes, and its value in the next argument. The last one counts. */
function flagIn(args: string[], name: string): string | undefined {
  let value: string | undefined;
  args.forEach((arg, i) => {
    const [, found, , own] = /^--?([\w.]+)(=(.*))?$/s.exec(arg) ?? [];
    if (found === name) value = own ?? args[i + 1] ?? '';
  });
  return value;
}

/** Flags of `go run` and `go build` that have no value in the next argument. */
const SWITCHES = /^--?(?:a|n|race|msan|asan|cover|v|work|x|json|modcacherw|trimpath|buildvcs|linkshared)$/;

/** The flags of the go command, and the first thing they are for. What comes behind may be for the app. */
function flagsOf(command: string, args: string[]): string[] {
  if (command === 'test') {
    const end = args.findIndex((arg) => /^--?args$/.test(arg));
    return end < 0 ? args : args.slice(0, end);
  }
  let at = 0;
  while (at < args.length && /^-./.test(args[at]) && args[at] !== '--') at += args[at].includes('=') || SWITCHES.test(args[at]) ? 1 : 2;
  return args.slice(0, at + 1);
}

/** `text` with `to` in place of the only thing in there that `from` matches. */
function edit(text: string, from: RegExp, to: string): string {
  const found = text.match(new RegExp(from.source, 'gm'))?.length ?? 0;
  if (found !== 1) throw new NotThis(`${from} is in there ${found} times`);
  return text.replace(new RegExp(from.source, 'm'), to);
}

const nameFor = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** A folder of ours. What is in there is compiled into the user's programs, so it has to be theirs alone. */
function ownFolder(): string {
  const home = process.env.XDG_CACHE_HOME || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache');
  if (!path.isAbsolute(home)) throw new NotThis('no folder to keep the files in');
  const folder = path.join(home, 'netbridge', 'go');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const { uid, mode } = fs.statSync(folder);
  if (uid !== process.getuid?.() || mode & 0o022) throw new NotThis(`others can write to ${folder}`);
  return folder;
}

/** Collects the files of an overlay. They are named after what is in them, so none ever changes. */
class Overlay {
  constructor(
    readonly folder: string,
    readonly home: string,
    readonly replace: Replace = {},
    /** A folder that a program isn't to know, and the one that it has in its traces instead. */
    readonly shown?: { root: string; as: string }
  ) {}

  /** Have the go command find that text in a file. */
  put(file: string, text: string): void {
    if (this.shown && file.startsWith(this.shown.root + path.sep)) text = `//line ${this.shown.as}${file.slice(this.shown.root.length)}:1\n${text}`;
    const own = path.join(this.folder, `${nameFor(text)}-${path.basename(file)}`);
    write(own, text);
    this.replace[file] = own;
  }

  /** Files of the agent that are new in a package. */
  add(folder: string, ...names: string[]): void {
    for (const name of names) {
      const text = fs.readFileSync(path.join(AGENT, name), 'utf8').replace('"net/http/netbridge"', `netbridge "${this.home}"`);
      this.put(path.join(folder, name.startsWith('netbridge/') ? path.basename(name) : `netbridge_${name.replace(/\//g, '_')}`), text);
    }
  }

  /** Change a file of a package in a few places. */
  change(file: string, ...edits: [from: RegExp, to: string][]): void {
    let text = fs.readFileSync(file, 'utf8');
    for (const [from, to] of edits) text = edit(text, from, to);
    this.put(file, text);
  }

  /** The file for the option -overlay. */
  save(): string {
    const text = JSON.stringify({ Replace: this.replace });
    const file = path.join(this.folder, `${nameFor(text)}.json`);
    write(file, text);
    return file;
  }
}

/** Several of these can run at the same time: none may find half a file. */
function write(file: string, text: string): void {
  if (has(file) && fs.readFileSync(file, 'utf8') === text) return;
  replace(file, (draft) => fs.writeFileSync(draft, text, { mode: 0o600 }));
}

function replace(file: string, make: (draft: string) => void): void {
  const draft = `${file}.${process.pid}`;
  try {
    make(draft);
    fs.renameSync(draft, file);
  } catch (error) {
    fs.rmSync(draft, { recursive: true, force: true });
    throw error;
  }
}

const has = (file: string) => fs.existsSync(file);

/**
 * Our package can't have a folder of its own: `go vet`, which `go test` runs,
 * starts in it, and older versions of Go look for it too. These have been there
 * forever, with nothing but other packages in them. One is a package of its own
 * then, which it can't be if a module of the user has that name.
 */
function homeFor({ GOMOD, GOWORK }: GoEnv, run: (...args: string[]) => string, modfile?: string): string {
  const files = [GOMOD, GOWORK, modfile].filter((file): file is string => !!file && file !== '/dev/null' && has(file));
  let text = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  if (files.includes(GOWORK)) text += run('list', '-m');
  const names = new Set(text.split(/[\s"`]+/));
  const home = ['debug', 'index', 'container'].find((name) => !names.has(name));
  if (!home) throw new NotThis('the modules have all the names that would do');
  return home;
}

const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

/**
 * A GOROOT for a toolchain that Go has downloaded, since go.mod asks for a newer
 * one. That is in the module cache, where Go lets nobody replace a file. So this
 * is a folder outside of it, with links to all that is in there. Only the linker
 * is a script: it is told of the real folder, which a program has in its traces
 * and in runtime.GOROOT().
 */
function linkedRoot(folder: string, { GOROOT, GOOS, GOARCH }: GoEnv): string {
  const root = path.join(folder, 'toolchains', nameFor(GOROOT));
  if (has(root)) return root;
  const tools = path.join('pkg', 'tool', `${GOOS}_${GOARCH}`);
  const linker = path.join(tools, 'link');
  fs.mkdirSync(path.dirname(root), { recursive: true });
  try {
    replace(root, (draft) => {
      const link = (inside: string) => {
        fs.mkdirSync(path.join(draft, inside));
        for (const name of fs.readdirSync(path.join(GOROOT, inside))) {
          const one = path.join(inside, name);
          if (one === linker) continue;
          if (`${tools}/`.startsWith(`${one}/`)) link(one);
          else fs.symlinkSync(path.join(GOROOT, one), path.join(draft, one));
        }
      };
      link('');
      const script = `#!/bin/sh\nif [ "$GOROOT" = ${quote(root)} ]; then export GOROOT=${quote(GOROOT)}; fi\nexec ${quote(path.join(GOROOT, linker))} "$@"\n`;
      fs.writeFileSync(path.join(draft, linker), script, { mode: 0o700 });
      // A disk may allow no programs.
      execFileSync(path.join(draft, linker), ['-V=full'], { stdio: 'ignore' });
    });
  } catch (error) {
    if (!has(root)) throw error; // or another one of these was faster
  }
  return root;
}

/** The standard library: the agent itself, net/http that calls it, and goroutines that inherit what they work for. */
function standardLibrary(overlay: Overlay, env: GoEnv, root: string): void {
  const src = path.join(root, 'src');
  if (fs.readdirSync(path.join(src, overlay.home)).some((name) => name.endsWith('.go'))) throw new NotThis(`there is something in ${overlay.home}`);
  const http = path.join(src, 'net', 'http');
  const runtime = path.join(src, 'runtime');

  // All edits stay on their line: those in a trace of the app are the same as ever.
  overlay.change(path.join(runtime, 'runtime2.go'), [/^(\tlabels +unsafe\.Pointer)( \/\/.*)$/, '$1; netbridge unsafe.Pointer$2']);
  // The function itself, as the hooks of the runtime can't be used: in Go 1.22 the app crashes if two goroutines end it at the same time.
  const exits = ['proc.go', 'exithook.go'].map((name) => path.join(runtime, name)).find((file) => has(file) && /^func runExitHooks\(/m.test(fs.readFileSync(file, 'utf8')));
  if (!exits) throw new NotThis('no runExitHooks');
  const ending: [RegExp, string] = [/^(func runExitHooks\(\w+ int\) \{)$/, '$1 netbridgeEnds(); defer netbridgeEnded();'];
  overlay.change(
    path.join(runtime, 'proc.go'),
    [/^(\tgp\.labels = nil)$/, '$1; gp.netbridge = nil'],
    [/^(\t\t\tnewg\.labels = mp\.curg\.labels)$/, '$1; newg.netbridge = mp.curg.netbridge'],
    ...(exits.endsWith('proc.go') ? [ending] : [])
  );
  if (!exits.endsWith('proc.go')) overlay.change(exits, ending);
  const g = fs.readFileSync(path.join(runtime, 'runtime2.go'), 'utf8');
  const bubble = /^\t(bubble|syncGroup) +\*/m.exec(g)?.[1];
  overlay.add(runtime, 'runtime/netbridge.go');
  overlay.put(
    path.join(runtime, 'netbridge_version.go'),
    `package runtime

// NetbridgeInBubble says whether this goroutine is one of testing/synctest.
func NetbridgeInBubble() bool { return ${bubble ? `getg().${bubble} != nil` : 'false'} }
`
  );

  if (root !== env.GOROOT) {
    // The go command gives its variables to the program that it runs.
    overlay.change(path.join(runtime, 'runtime1.go'), [/^(\t\tenvs\[i\] = )(gostring\(argv_index\(argv, argc\+1\+i\)\))$/, '$1netbridgeVariable($2)']);
    const [ours, real] = [root, env.GOROOT].map((one) => JSON.stringify(one));
    overlay.put(
      path.join(runtime, 'netbridge_root.go'),
      `package runtime

func netbridgeVariable(one string) string {
	if one == "GOROOT="+${ours} {
		return "GOROOT=" + ${real}
	}
	if start := "PATH=" + ${ours} + "/bin"; len(one) > len(start) && one[:len(start)] == start {
		return "PATH=" + ${real} + "/bin" + one[len(start):]
	}
	return one
}
`
    );
  }

  overlay.add(path.join(runtime, 'debug'), 'runtime/debug/modules.go');
  overlay.change(path.join(runtime, 'debug', 'mod.go'), [/^\tdata := modinfo\(\)$/, '\tdata := netbridgeModules(modinfo())']);

  const agent = path.join(src, overlay.home);
  overlay.add(agent, ...['start', 'link', 'conn', 'call', 'rules', 'lines'].map((name) => `netbridge/${name}.go`));
  overlay.put(
    path.join(agent, 'paths.go'),
    `package netbridge

const (
	goRoot      = ${JSON.stringify(env.GOROOT)}
	moduleCache = ${JSON.stringify(env.GOMODCACHE)}
	ownCache    = ${JSON.stringify(overlay.folder)}
)
`
  );

  overlay.add(http, 'http/netbridge.go');
  overlay.change(path.join(http, 'roundtrip.go'), [
    /^\treturn t\.roundTrip\(req\)$/,
    '\tif nbCall := nbBegin(t, req); nbCall != nil { if nbCall.IsDiverted() { return nbCall.Divert() }; return nbCall.Answered(t.roundTrip(nbCall.Out())) }; return t.roundTrip(req)',
  ]);
  const transport = path.join(http, 'transport.go');
  overlay.change(transport, [/^(\torigReq := )req$/, '$1nbOriginal(req)']);
  // Go 1.22 has no other error for the app than that of the context.
  const cause = /context\.Cause\(/.test(fs.readFileSync(transport, 'utf8')) ? 'context.Cause(ctx)' : 'ctx.Err()';
  overlay.put(path.join(http, 'netbridge_version.go'), `package http\n\nimport "context"\n\n// nbOver is why a context is over, as a Transport says it.\nfunc nbOver(ctx context.Context) error { return ${cause} }\n`);
  overlay.change(
    path.join(http, 'server.go'),
    [/^(func \(sh serverHandler\) ServeHTTP\(rw ResponseWriter, req \*Request\) \{)$/, '$1 nbServed := NetbridgeServe(rw, req); defer nbServed.End()'],
    [/^(\thandler\.ServeHTTP\(rw, req\))$(?=\n\}\n\n(?:func badServeHTTP|\/\/ AllowQuerySemicolons))/, '$1; nbServed.Returned()'],
    [/^(func \(\w+ \*Server\) Serve\(l net\.Listener\) error \{)$/, '$1 nbListensAt(l)']
  );
  if (has(path.join(http, 'internal', 'http2', 'server.go'))) {
    overlay.add(path.join(http, 'internal', 'http2'), 'http2/answer.go');
    // A server of golang.org/x/net/http2 hands its requests on to here.
    overlay.change(path.join(http, 'http2.go'), [
      /^\th\.h\.ServeHTTP\(http2ResponseWriter\{w\}, &Request\{$/,
      '\tNetbridgeHandler(h.h).ServeHTTP(http2ResponseWriter{w}, &Request{',
    ]);
  } else {
    overlay.add(http, 'http/netbridge_h2.go');
  }
}

/** Flags that say where the modules are. */
const MODULE_FLAGS = ['mod', 'modfile'];

interface Module {
  Path: string;
  Version?: string;
  Dir?: string;
  Sum?: string;
  Replace?: Module;
}

/** Modules, as `go list -m -json` prints them one after the other. */
const parsed = (text: string): Module[] => text.split(/^(?=\{)/m).filter((one) => one.trim()).map((one) => JSON.parse(one));

/**
 * What the build info of a program has behind the path and the version of a
 * module, if that comes from the cache as ever. It is in the name of our folder
 * for it, from where agents/go/runtime/debug/modules.go puts it back.
 */
function behind(module: Module, sums: string): string {
  const sum = ({ Path, Version, Sum }: Module) => Sum ?? sums.split('\n').find((line) => line.startsWith(`${Path} ${Version} `))?.split(' ')[2].trim() ?? '';
  const by = module.Replace;
  const text = by ? `\n=>\t${by.Path}\t${by.Version}\t${sum(by)}` : `\t${sum(module)}`;
  const name = text.replace(/\//g, '!').replace(/\t/g, '$').replace(/\n/g, '&');
  // As long as a name may be. Not in there, it shows our folder.
  return name.length > 255 ? 'long' : name;
}

/**
 * Packages of other modules that make calls by themselves. The go command
 * refuses to replace files in its module cache. So go.mod gets a line that
 * takes the module from a folder of ours, which is a link to the one in the
 * cache. That go.mod is another one of the overlay: the real one stays as it is.
 */
function modules(overlay: Overlay, env: GoEnv, run: (...args: string[]) => string, args: string[]): string[] {
  const { GOMOD, GOWORK } = env;
  if (!GOMOD || GOMOD === '/dev/null') return [];
  const main = GOWORK && GOWORK !== 'off' ? GOWORK : GOMOD;
  const given = `${env.GOFLAGS} ${args.join(' ')}`;
  // These are about the go.mod that is on the disk, and `go run tool@v1` about none.
  if (/(?:^|\s)--?(?:mod=mod|modfile\b)/.test(given) || args.some((arg) => /^[^-./][^=]*@/.test(arg))) return [];
  const vendor = path.join(path.dirname(main), 'vendor');
  const isVendored = has(path.join(vendor, 'modules.txt')) && !/(?:^|\s)--?mod=readonly/.test(given);
  const wanted = Object.keys(MODULES);
  let found: Module[];
  if (isVendored) {
    found = wanted.map((Path) => ({ Path, Dir: path.join(vendor, Path) }));
  } else {
    const text = fs.readFileSync(GOMOD, 'utf8');
    const named = main === GOWORK ? wanted : wanted.filter((name) => text.includes(name));
    if (!named.length) return [];
    // Those that aren't there, or not downloaded, have no folder.
    found = parsed(run('list', '-e', '-m', '-json', ...named));
  }
  // Older versions of Go don't say the sum.
  const sums = [GOMOD.replace(/mod$/, 'sum'), `${main}.sum`].filter(has).map((file) => fs.readFileSync(file, 'utf8')).join('\n');

  const packages: string[] = [];
  const replaced: string[] = [];
  for (const module of found) {
    const { Path, Version, Dir } = module;
    const { inside, change } = MODULES[Path];
    if (!Dir || !has(path.join(Dir, inside, 'server.go'))) continue;
    let folder = Dir;
    if (Dir.startsWith(env.GOMODCACHE + path.sep)) {
      // `go work edit` would take an @ in the name for the start of a version.
      folder = path.join(overlay.folder, 'modules', nameFor(Dir), behind(module, sums), path.basename(Dir).split('@')[0]);
      fs.mkdirSync(path.dirname(folder), { recursive: true });
      if (!has(folder)) replace(folder, (draft) => fs.symlinkSync(Dir, draft));
      replaced.push(`${Path}@${Version}=${folder}`);
    }
    const before = { ...overlay.replace };
    try {
      change(overlay, path.join(folder, inside));
      packages.push(path.posix.join(Path, inside));
    } catch (error) {
      debug(`${Path}: ${(error as Error).message}`);
      if (folder !== Dir) replaced.pop();
      for (const file of Object.keys(overlay.replace)) if (!(file in before)) delete overlay.replace[file];
    }
  }
  if (replaced.length) {
    const command = main === GOWORK ? 'work' : 'mod';
    const text = run(command, 'edit', ...replaced.map((one) => `-replace=${one}`), '-print', main);
    overlay.put(main, text);
  }
  return packages;
}

function grpc(overlay: Overlay, folder: string): void {
  // Older versions have no options for all clients and servers.
  if (!/^var globalDialOptions /m.test(fs.readFileSync(path.join(folder, 'dialoptions.go'), 'utf8'))) throw new NotThis('too old');
  overlay.add(folder, 'grpc/netbridge.go');
}

/** golang.org/x/net/http2, which has a transport and a server of its own. With Go 1.27 its newest version hands on to net/http. */
function http2(overlay: Overlay, folder: string): void {
  const file = ['transport_common.go', 'transport.go'].map((name) => path.join(folder, name)).find((one) => has(one) && /^func \(t \*Transport\) RoundTripOpt\(/m.test(fs.readFileSync(one, 'utf8')));
  if (!file) throw new NotThis('no RoundTripOpt');
  const signature = '(req *http.Request, opt RoundTripOpt) (*http.Response, error) {';
  overlay.change(file, [
    /^func \(t \*Transport\) RoundTripOpt\(req \*http\.Request, opt RoundTripOpt\) \(\*http\.Response, error\) \{$/,
    `func (t *Transport) RoundTripOpt${signature} if nbCall := http.NetbridgeBegin(req, 0); nbCall != nil { if nbCall.IsDiverted() { return nbCall.Divert() }; return nbCall.Answered(t.nbRoundTripOpt(nbCall.Out(), opt)) }; return t.nbRoundTripOpt(req, opt) }; func (t *Transport) nbRoundTripOpt${signature}`,
  ]);
  const server = path.join(folder, 'server.go');
  overlay.change(server, [/^\thandler\(rw, req\)$/, '\tnbServed := http.NetbridgeServe(rw, req); defer nbServed.End(); handler(rw, req); nbServed.Returned()']);
  // It is left out where the server is.
  const constraint = /^\/\/go:build .*$/m.exec(fs.readFileSync(server, 'utf8'))?.[0] ?? '';
  overlay.put(path.join(folder, 'netbridge_answer.go'), `${constraint}\n\n${fs.readFileSync(path.join(AGENT, 'http2', 'answer.go'), 'utf8')}`);
}

/** What Fiber has for a server. Its client makes calls that the agent can only say there are. */
function fasthttp(overlay: Overlay, folder: string): void {
  overlay.add(folder, 'fasthttp/netbridge.go');
  overlay.change(
    path.join(folder, 'server.go'),
    [/^(\t+)s\.Handler\(ctx\)$/, '$1nbServed := nbServe(ctx); s.Handler(ctx); nbServed.end(ctx)'],
    [/^(func \(s \*Server\) Serve\(ln net\.Listener\) error \{)$/, '$1 nbListensAt(ln)']
  );
  overlay.change(
    path.join(folder, 'client.go'),
    [/^(func \(c \*HostClient\) do\(req \*Request, resp \*Response\) \(bool, error\) \{)$/, '$1 nbCalls()'],
    [/^(func \(c \*pipelineConnClient\) Do\(req \*Request, resp \*Response\) error \{)$/, '$1 nbCalls()']
  );
}

/** Modules that make calls or get requests by themselves: which package of them, and what changes in it. */
const MODULES: Record<string, { inside: string; change(overlay: Overlay, folder: string): void }> = {
  'google.golang.org/grpc': { inside: '', change: grpc },
  'golang.org/x/net': { inside: 'http2', change: http2 },
  'github.com/valyala/fasthttp': { inside: '', change: fasthttp },
};

/** The files that the user has in an overlay of their own. */
function given(file: string, cwd: string): Replace {
  const { Replace: replace = {} } = JSON.parse(fs.readFileSync(path.resolve(cwd, file), 'utf8')) as { Replace?: Replace };
  // An empty path stands for a file that isn't there.
  return Object.fromEntries(Object.entries(replace).map(([from, to]) => [path.resolve(cwd, from), to && path.resolve(cwd, to)]));
}

/** Whether a pattern is about packages of the user alone. */
function isOwn(pattern: string, { GOMOD }: GoEnv): boolean {
  if (/^\.\.?(\/|$)/.test(pattern)) return true;
  const module = has(GOMOD) && /^module\s+"?([^\s"]+)/m.exec(fs.readFileSync(GOMOD, 'utf8'))?.[1];
  return !!module && (pattern === module || pattern.startsWith(`${module}/`));
}

/** What to start the go command with. */
async function argumentsFor(go: string, [command, ...rest]: string[]): Promise<string[]> {
  // -C has to be the first one, and says where all paths start.
  const inFront = /^--?C$/.test(rest[0] ?? '') ? 2 : /^--?C=/.test(rest[0] ?? '') ? 1 : 0;
  const folder = rest.slice(0, inFront);
  const others = rest.slice(inFront);
  const flags = flagsOf(command, others);
  const cwd = path.resolve(inFront ? (folder[1] ?? folder[0].replace(/^--?C=/, '')) : '.');
  const run = (...args: string[]) => execFileSync(go, args, { cwd, encoding: 'utf8', maxBuffer: MAX_OUTPUT, stdio: ['ignore', 'pipe', 'ignore'] });
  const env: GoEnv = JSON.parse(run('env', '-json', ...NAMES));

  const minor = Number(/^go1\.(\d+)/.exec(env.GOVERSION)?.[1]);
  if (!(minor >= 22)) throw new NotThis(`${env.GOVERSION} is older than Go 1.22`);
  if (!['linux', 'darwin'].includes(env.GOOS)) throw new NotThis(`${env.GOOS} was never tried`);
  // That is not for this machine, so nobody is going to run it here.
  if (env.GOOS !== env.GOHOSTOS || env.GOARCH !== env.GOHOSTARCH) throw new NotThis(`it is built for ${env.GOOS}/${env.GOARCH}`);
  if (cwd === env.GOROOT || cwd.startsWith(env.GOROOT + path.sep)) throw new NotThis('that is Go itself');
  const options = env.GOFLAGS.split(/\s+/).map((flag) => flag.replace(/^(['"])(.*)\1$/, '$2'));
  const flag = (name: string) => flagIn(flags, name) ?? flagIn(options, name);
  // Those change the packages themselves, and look for them where ours aren't.
  if (flag('toolexec')) throw new NotThis('it has a -toolexec');
  if (flag('compiler') === 'gccgo') throw new NotThis('that is another compiler');
  // Parts of a program have to be built from the same files as the rest of it.
  if (!['default', 'exe', 'pie'].includes(flag('buildmode') || 'default') || flag('linkshared') !== undefined) throw new NotThis('that is not a program');
  // The tool for that reads all files from the disk, where ours aren't.
  if (flag('coverpkg')?.split(',').some((name) => !isOwn(name, env))) throw new NotThis('it measures the coverage of other packages');
  // `go test` runs `go vet`, which looks for our files on the disk before Go 1.24, and fails without them.
  if (command === 'test' && minor < 24 && flag('vet') !== 'off') throw new NotThis('go test needs Go 1.24, or -vet=off');
  const own = flag('overlay');

  const folderOfOurs = ownFolder();
  const replaced = own ? given(own, cwd) : {};
  const before = Object.keys(replaced);
  if (before.some((file) => file.startsWith(env.GOROOT + path.sep) || /go\.(mod|work)$/.test(file))) throw new NotThis('the overlay of the user is about the same files');
  const isDownloaded = env.GOROOT.startsWith(env.GOMODCACHE + path.sep);
  const root = isDownloaded ? linkedRoot(folderOfOurs, env) : env.GOROOT;
  if (isDownloaded) {
    go = path.join(root, 'bin', 'go');
    process.env.GOROOT = root;
  }
  const isTrimmed = !['false', undefined].includes(flag('trimpath'));
  const home = homeFor(env, run, flag('modfile') && path.resolve(cwd, flag('modfile')!));
  const overlay = new Overlay(folderOfOurs, home, replaced, isDownloaded && !isTrimmed ? { root, as: env.GOROOT } : undefined);
  standardLibrary(overlay, env, root);
  const withoutModules = { ...overlay.replace };

  const more: string[] = [];
  for (const name of ['race', 'msan', 'asan', 'trimpath']) if (flagIn(flags, name) !== undefined && flagIn(flags, name) !== 'false') more.push(`-${name}`);
  for (const name of [...MODULE_FLAGS, 'tags']) {
    const value = flagIn(flags, name);
    if (value !== undefined) more.push(`-${name}=${value}`);
  }

  let file: string | undefined;
  try {
    const packages = modules(overlay, env, run, flags);
    if (packages.length) file = await tried(go, cwd, env, overlay, more, packages);
  } catch (error) {
    debug((error as Error).message);
  }
  file ??= await tried(go, cwd, env, new Overlay(overlay.folder, overlay.home, withoutModules), more, ['net/http']);
  if (!file) throw new NotThis('the files of netbridge could not be compiled');

  // The last one counts, and that is the user's own.
  const kept = own && flagIn(flags, 'overlay') ? withoutOverlay(others, flags.length) : others;
  return [...(isDownloaded ? [`GOROOT=${root}`] : []), command, ...folder, `-overlay=${file}`, ...kept];
}

function withoutOverlay(args: string[], end: number): string[] {
  return args.filter((arg, i) => i >= end || !(/^--?overlay(=|$)/.test(arg) || /^--?overlay$/.test(args[i - 1] ?? '')));
}

/** The file for -overlay, once it was seen to compile. Go keeps the result, so the build of the user goes on from there. */
async function tried(go: string, cwd: string, env: GoEnv, overlay: Overlay, more: string[], packages: string[]): Promise<string | undefined> {
  const file = overlay.save();
  const how = nameFor(JSON.stringify([file, env.GOROOT, env.GOVERSION, env.GOEXPERIMENT, packages]));
  const works = path.join(overlay.folder, `${how}.works`);
  const fails = path.join(overlay.folder, `${how}.fails`);
  if (has(works)) return file;
  // Not for good, as the reason may have been another one after all.
  if (has(fails) && Date.now() - fs.statSync(fails).mtimeMs < RETRY_MS) return undefined;
  if (process.stderr.isTTY) process.stderr.write(`[netbridge] preparing ${env.GOVERSION}, which takes a while the first time\n`);
  const { status, stderr } = await compile(go, ['build', `-overlay=${file}`, ...more, ...packages], cwd);
  if (status === 0) {
    write(works, '');
    return file;
  }
  debug(stderr);
  if (isAboutCode(stderr)) {
    fs.rmSync(fails, { force: true });
    write(fails, stderr);
  }
  return undefined;
}

const RETRY_MS = 3_600_000;

/** Whether the compiler didn't take a line of code. A full disk, or a package that can't be downloaded, is over some time. */
function isAboutCode(stderr: string): boolean {
  return /^# .+\n(?:.*\n)*?.*\.go:\d+:\d+: /m.test(stderr) && !/no space left|signal: |cannot allocate|too many open files|input\/output error/.test(stderr);
}

/** Runs the go command. If this process is told to end, all that it has started ends too. */
function compile(go: string, args: string[], cwd: string): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    // With a group of its own, that has the compilers in it.
    const child = spawn(go, args, { cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.once(signal, () => {
        try {
          process.kill(-child.pid!, 'SIGTERM');
        } catch {}
        process.exit(1);
      });
    }
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', (text: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += text;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

if (require.main === module) {
  const [go, ...args] = process.argv.slice(2);
  argumentsFor(go, args).then(
    (all) => process.stdout.write([...all, 'netbridge'].map((arg) => `${arg}\0`).join('')),
    (error: Error) => debug(error.message)
  );
}
