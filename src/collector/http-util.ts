/** Small request/response helpers shared by the collector's routes. */
import type * as http from 'http';

export function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

export function jsonError(res: http.ServerResponse, code: number, error: string): void {
  sendJson(res, code, { error });
}

/**
 * Buffer a request body, bounded by `cap` bytes. Collects raw Buffers (not
 * string concat) so multi-byte utf8 split across chunks is never corrupted and
 * the cap counts real bytes. On overflow it replies 413, cuts the socket and
 * resolves null; a client that vanishes mid-send also resolves null.
 */
export function readBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cap: number
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > cap) {
        res.writeHead(413).end();
        req.destroy();
        finish(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(Buffer.concat(chunks)));
    req.on('error', () => finish(null));
    req.on('close', () => finish(null));
  });
}

/** readBody + JSON.parse; replies 400 on malformed JSON and resolves undefined. */
export async function readJson(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cap: number
): Promise<unknown> {
  const buf = await readBody(req, res, cap);
  if (!buf) return undefined;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    jsonError(res, 400, 'invalid JSON body');
    return undefined;
  }
}

/**
 * `res.write()` for text that `drained` may be waited for after. Since Node 24.22
 * an answer counts what it holds back in bytes, but its socket counts text in
 * characters. So with letters of more than one byte the answer can be full
 * while the socket isn't, and then nobody ever says that there is room again.
 */
export function writeText(res: http.ServerResponse, text: string): boolean {
  return res.write(Buffer.from(text));
}

/** Resolves once `res` can take more data (or has gone away). */
export function drained(res: http.ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

/** Longest stretch of work on one answer while other requests wait, in ms. */
const MAX_TURN_MS = 25;

/**
 * Write a JSON array one item at a time, waiting for the socket to drain.
 * One JSON.stringify over the whole table can pass V8's maximum string
 * length (~512M chars) and throw; this never builds more than one item. An
 * item that cannot be serialized is skipped. `view` is what to write of an
 * item, worked out as its turn comes: with a table full of large bodies all
 * of them together take seconds, and calls keep coming in meanwhile.
 */
export async function streamJsonArray<T>(
  res: http.ServerResponse,
  items: readonly T[],
  view: (item: T) => unknown = (item) => item
): Promise<void> {
  res.writeHead(200, { 'content-type': 'application/json' });
  let sep = '[';
  let turn = Date.now();
  for (const item of items) {
    let json: string;
    try {
      json = JSON.stringify(view(item));
    } catch {
      continue;
    }
    const full = !writeText(res, sep + json);
    sep = ',';
    if (full) await drained(res);
    else if (Date.now() - turn > MAX_TURN_MS) await new Promise(setImmediate);
    else continue;
    if (res.destroyed) return;
    turn = Date.now();
  }
  res.end(sep === '[' ? '[]' : ']');
}
