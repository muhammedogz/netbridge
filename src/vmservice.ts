/**
 * A client for the VM service of Dart, by which its debugger works. It speaks
 * JSON-RPC over a WebSocket. Node has one of its own since version 22 only, and
 * this needs little of it.
 */
import { randomBytes } from 'crypto';
import * as http from 'http';
import type { Socket } from 'net';

/** An answer or event, of which each kind has fields of its own. */
export type Answer = Record<string, any>;

const TEXT = 1;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

/** One frame. A client has to mask what it sends. */
function frame(kind: number, data: Buffer): Buffer {
  const { length } = data;
  const head = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
  head[0] = 0x80 | kind;
  if (length < 126) head[1] = length;
  else if (length < 65536) {
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  head[1] |= 0x80;
  const mask = randomBytes(4);
  const masked = Buffer.from(data);
  for (let i = 0; i < length; i++) masked[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, masked]);
}

export class VmService {
  private count = 0;
  private readonly waiting = new Map<string, { resolve(answer: Answer): void; reject(error: Error): void }>();
  private read: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private isClosed = false;

  private constructor(
    private readonly socket: Socket,
    private readonly onEvent: (event: Answer) => void,
    private readonly onClose: () => void
  ) {
    socket.setNoDelay(true);
    socket.on('data', (data) => this.take(data));
    socket.on('error', () => {});
    socket.on('close', () => this.close());
  }

  /** `uri` is the one that Dart prints: `http://127.0.0.1:8181/<code>=/`. */
  static connect(uri: string, onEvent: (event: Answer) => void, onClose: () => void): Promise<VmService> {
    return new Promise((resolve, reject) => {
      const url = new URL(uri.replace(/^ws/, 'http'));
      url.pathname = `${url.pathname.replace(/\/(?:ws)?$/, '')}/ws`;
      const headers = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') };
      const req = http.get(url, { headers, agent: false });
      req.setTimeout(5000, () => req.destroy(new Error('the VM service does not answer')));
      req.on('error', reject);
      req.on('response', (res) => {
        res.resume();
        reject(new Error(`the VM service said ${res.statusCode}`));
      });
      req.on('upgrade', (_, socket, first) => {
        socket.setTimeout(0);
        const service = new VmService(socket as Socket, onEvent, onClose);
        if (first.length) service.take(first);
        resolve(service);
      });
    });
  }

  /** Fails with what the service says is wrong, or once the connection is gone. */
  call(method: string, params: Answer = {}): Promise<Answer> {
    if (this.isClosed) return Promise.reject(new Error('the VM service is gone'));
    const id = String(++this.count);
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.socket.write(frame(TEXT, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }))));
    });
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.socket.destroy();
    for (const { reject } of this.waiting.values()) reject(new Error('the VM service is gone'));
    this.waiting.clear();
    this.onClose();
  }

  private take(data: Buffer): void {
    this.read = this.read.length ? Buffer.concat([this.read, data]) : data;
    for (;;) {
      const { read } = this;
      if (read.length < 2) return;
      let length = read[1] & 0x7f;
      let at = 2;
      if (length > 125) {
        at = length === 126 ? 4 : 10;
        if (read.length < at) return;
        length = length === 126 ? read.readUInt16BE(2) : Number(read.readBigUInt64BE(2));
      }
      if (read.length < at + length) return;
      const body = read.subarray(at, at + length);
      this.read = read.subarray(at + length);
      const kind = read[0] & 0x0f;
      if (kind === CLOSE) {
        this.close();
        return;
      }
      if (kind === PING) this.socket.write(frame(PONG, body));
      if (kind > TEXT + 1) continue; // of the rest, 2 has bytes and 0 goes on with the one before
      this.parts.push(body);
      if (!(read[0] & 0x80)) continue;
      const text = Buffer.concat(this.parts).toString('utf8');
      this.parts = [];
      this.handle(text);
    }
  }

  private handle(text: string): void {
    let message: Answer;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.method === 'streamNotify') {
      this.onEvent(message.params.event);
      return;
    }
    const waiting = this.waiting.get(String(message.id));
    this.waiting.delete(String(message.id));
    if (message.error) waiting?.reject(new Error(`${message.error.message} ${JSON.stringify(message.error.data ?? '')}`));
    else waiting?.resolve(message.result ?? {});
  }
}
