/** Reads the stack traces of Dart: which lines of the app led to a call. */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import type { CodeLine } from './protocol';

const MAX_LINES = 5;
/** `#3      Shop.load.<anonymous closure> (package:shop/shop.dart:12:5)` */
const FRAME = /^#\d+\s+(.*) \(((?:package|file):.*?)(?::(\d+))?(?::\d+)?\)$/;
/** Packages that send what others ask them to. */
const CLIENTS = new Set(['http', 'dio', 'http_parser', 'retry', 'http_retry', 'chopper', 'retrofit', 'cronet_http', 'cupertino_http', 'stream_transform', 'async', 'stack_trace']);
/** Where Dart keeps the packages that it downloads. */
const CACHE = /[\\/](?:\.pub-cache|Pub[\\/]Cache)[\\/]|[\\/]hosted[\\/]pub\.(?:dev|flutter-io\.cn|dartlang\.org)[\\/]/i;
const AGENT = /[\\/]agents[\\/]+dart[\\/]|[\\/]netbridge-dart-\w+[\\/]/;

/** The folder of each package's code, from the nearest package_config.json. */
function packagesOf(folder: string): Map<string, string> {
  const packages = new Map<string, string>();
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const file = path.join(dir, '.dart_tool', 'package_config.json');
    try {
      for (const { name, rootUri, packageUri = '' } of JSON.parse(fs.readFileSync(file, 'utf8')).packages) {
        const root = new URL(`${String(rootUri).replace(/\/?$/, '/')}`, pathToFileURL(file));
        packages.set(name, new URL(packageUri, root).href);
      }
      return packages;
    } catch {
      if (dir === path.dirname(dir)) return packages;
    }
  }
}

const inFolder = (uri: string | undefined) => (uri?.startsWith('file:') ? path.dirname(fileURLToPath(uri)) : undefined);

export class DartStack {
  /** The file with main(). */
  root: string | undefined;
  private packages: Map<string, string> | undefined;

  constructor(private readonly folder?: string) {}

  /**
   * At most five of the app, the innermost first. Without any, those that led to
   * the client that made the call later, or the one of a package.
   */
  lines(trace: string, origin = ''): CodeLine[] {
    const { own, guest } = this.read(trace);
    if (own.length) return own;
    const before = this.read(origin);
    const other = before.guest ?? guest;
    return before.own.length ? before.own : other ? [other] : [];
  }

  private read(trace: string): { own: CodeLine[]; guest?: CodeLine } {
    const own: CodeLine[] = [];
    let guest: CodeLine | undefined;
    for (const text of trace.split('\n')) {
      const [, name, uri, line] = FRAME.exec(text.trim()) ?? [];
      if (!uri) continue;
      const file = this.fileOf(uri);
      if (!file || AGENT.test(file)) continue;
      const pack = /^package:([^/]+)/.exec(uri)?.[1];
      if (pack && CLIENTS.has(pack)) continue;
      const found = { file, line: Number(line) || undefined, name: name.replace(/(?:\.<[^>]+>)+$/, '').replace(/^<.*>$/, '') || undefined } as CodeLine;
      if (CACHE.test(file)) guest ??= found;
      else if (own.length < MAX_LINES && !(own.length && own[own.length - 1].file === file && own[own.length - 1].line === found.line)) own.push(found);
    }
    return { own, guest };
  }

  private fileOf(uri: string): string | undefined {
    try {
      if (uri.startsWith('file:')) return fileURLToPath(uri);
      this.packages ??= packagesOf(this.folder ?? inFolder(this.root) ?? process.cwd());
      const [, name, rest] = /^package:([^/]+)\/(.*)$/.exec(uri)!;
      const root = this.packages.get(name);
      return root && fileURLToPath(new URL(rest, root));
    } catch {
      return undefined;
    }
  }
}
