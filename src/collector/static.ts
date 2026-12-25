/** Serves the built web UI (the package's ui/ directory). */
import * as fs from 'fs';
import type * as http from 'http';
import * as path from 'path';

const UI_DIR = path.join(__dirname, '..', '..', 'ui');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.json': 'application/json',
};

/**
 * Who may show the UI in a frame: local pages, the DevTools panel and editors.
 * Any other site could lay it, invisible, over a button of its own and have
 * the developer click "resend". The overlay (overlay.html) is meant to be
 * framed, and holds nothing to click but a link.
 */
const FRAME_ANCESTORS = [
  "'self'",
  'http://localhost:*',
  'http://127.0.0.1:*',
  'chrome-extension:',
  'devtools:',
  'vscode-webview:',
  'vscode-file:',
].join(' ');

/**
 * What the pages may load and talk to: the collector, and nobody else. They show
 * what strangers have sent. If one of these ever got tags of its own into a page,
 * no script in there would run, and no image or form would reach anybody. What
 * may be in `data:` is the image that a body has.
 */
const CONTENT = "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'";

/** Serve a file from the UI build; false when there is no such file. */
export function serveStatic(urlPath: string, res: http.ServerResponse): boolean {
  const clean = urlPath.split('?')[0];
  const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
  const file = path.normalize(path.join(UI_DIR, rel));
  // Trailing separator: a bare prefix check also matches a sibling like
  // `<uiDir>-secret`, so require the path to live strictly *inside* uiDir.
  if (!file.startsWith(UI_DIR + path.sep)) return false; // no traversal
  let content: Buffer;
  try {
    content = fs.readFileSync(file);
  } catch {
    return false;
  }
  const ext = path.extname(file).toLowerCase();
  // Asked by the file's type: some disks have it under /Index.HTML, too.
  const isPage = ext === '.html';
  const isFramedByAll = path.basename(file).toLowerCase() === 'overlay.html';
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    ...(isPage ? { 'content-security-policy': isFramedByAll ? CONTENT : `${CONTENT}; frame-ancestors ${FRAME_ANCESTORS}` } : {}),
  });
  res.end(content);
  return true;
}
