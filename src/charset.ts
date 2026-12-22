/**
 * Bodies in a charset other than UTF-8 (ISO-8859-9, Shift_JIS, …). They are
 * shown and edited as text, and have to go out again as the bytes they were.
 */
import { asUtf8, otherCharset } from './protocol';
import type { MockResponse } from './protocol';

/** Bytes of each character of a charset. Node can only decode, so decoding is turned around. */
const tables = new Map<string, Map<string, number[]>>();

function tableOf(charset: string): Map<string, number[]> {
  const known = tables.get(charset);
  if (known) return known;
  const decoder = new TextDecoder(charset);
  const table = new Map<string, number[]>();
  const add = (...bytes: number[]): boolean => {
    const text = decoder.decode(Uint8Array.from(bytes));
    if (!text || text.includes('\ufffd')) return false;
    if (!table.has(text)) table.set(text, bytes);
    return true;
  };
  for (let first = 0; first < 256; first++) {
    if (add(first)) continue;
    // No character of its own: the first of two bytes, in the East Asian ones.
    for (let second = 0x40; second < 256; second++) add(first, second);
  }
  tables.set(charset, table);
  return table;
}

/** `bytes` as text; undefined when Node doesn't know the charset. */
export function decodeText(bytes: Uint8Array, charset: string): string | undefined {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return undefined;
  }
}

/** `text` in `charset`; undefined when that has no bytes for one of its characters. */
export function encodeText(text: string, charset: string): Buffer<ArrayBuffer> | undefined {
  try {
    const table = tableOf(charset.toLowerCase());
    const out: number[] = [];
    for (const character of text) {
      const bytes = table.get(character);
      if (!bytes) return undefined;
      for (const byte of bytes) out.push(byte);
    }
    return Buffer.from(out);
  } catch {
    return undefined;
  }
}

/** The body of a mocked response as bytes, and the headers to send with it. */
export function mockedBody({ body, bodyEncoding, headers = {} }: MockResponse) {
  if (body == null) return { bytes: undefined, headers };
  return bodyEncoding === 'base64' ? { bytes: Buffer.from(body, 'base64'), headers } : encodeBodyText(body, headers);
}

/**
 * The bytes of a text body, and its headers. In the charset the content-type
 * names, or else in UTF-8, with a content-type that says so.
 */
export function encodeBodyText<H extends Record<string, string | string[]>>(text: string, headers: H): { bytes: Buffer<ArrayBuffer>; headers: H } {
  const type = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
  const charset = type && otherCharset(String(headers[type]));
  const bytes = charset ? encodeText(text, charset) : undefined;
  if (!type || !charset || bytes) return { bytes: bytes ?? Buffer.from(text, 'utf8'), headers };
  return { bytes: Buffer.from(text, 'utf8'), headers: { ...headers, [type]: asUtf8(String(headers[type])) } };
}
