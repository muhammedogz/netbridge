/**
 * What `--shared` hides before an event is stored. On the machine of one person
 * urls and bodies stay as they are, since they are what a debugger is opened
 * for. Where a team looks at a server they share, a password in one of them is
 * somebody else's.
 *
 * It goes by names: what is called a password, a token or a key has its value
 * replaced, wherever such a name stands in a url, a header, an error or a text
 * body. That works on JSON (also JSON within a string, and one that was cut off),
 * forms, multipart, XML, GraphQL and plain text alike, since nothing is parsed.
 * The rest of the text stays as it was. A secret without such a name in front of
 * it stays readable.
 */
import { withoutJwts } from '../jwt';
import { REDACTED } from '../protocol';
import type { NetbridgeEvent } from '../protocol';

const SECRET =
  /(?:password|passwd|pwd|passphrase|passcode|secret|token|jwt|authorization|cookies?|credentials?|signature|assertion|verifier|otp|cvv|cvc|sessionid|cardnumber|(?:api|access|auth|secret|private|master|signing|encryption|subscription|account|shared)key)$|^(?:pass|pin|sid|sig)$/;
/** Tokens that open nothing: where a list goes on, and the words of a language model. */
const HARMLESS = /(?:page|next|continuation|cursor|sync|cancellation|pad|eos|bos|stop)token$/;

/** Whether something of this name is a secret: `access_token`, `apiKey`, `user.password`. */
export function isSecretName(name: string): boolean {
  const plain = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET.test(plain) && !HARMLESS.test(plain);
}

/**
 * How such a name ends, up to the `:` or `=` behind it. Looked for by its end, as
 * that takes one pass over a large body. Groups: what closes the name's quote, and
 * the sign.
 */
const NAME_END =
  /(?:password|passwd|pwd|passphrase|passcode|secret|token|jwt|authorization|cookies?|credentials?|signature|assertion|verifier|otp|cvv|cvc|session[_-]?id|card[_-]?number|key|pass|pin|sid|sig)(?:\]|%5D)?(\\{0,15}["'])?\s{0,20}(:|=(?![=>]))\s{0,20}/gi;
const MAX_NAME = 80;
const NAME_CHAR = /[\w$.-]/;

const QUOTE = /(\\{0,15})(["'])/y;
const NUMBER = /-?\d[\d.eE+-]*/y;
const WORD = /[^\s&"'<>;,#\\{}[\]()]+/y;
/** `Authorization: Bearer abc` has its secret in the second word. */
const SCHEME = /(?:basic|bearer|digest|dpop|negotiate|token)\s+/iy;
const LITERAL = /^(?:true|false|null|undefined)$/;

function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

/** The name that ends before `end`, whose last characters begin at `from`. */
function nameBefore(text: string, from: number, end: number): string {
  let start = from;
  while (start > 0 && end - start < MAX_NAME && NAME_CHAR.test(text[start - 1])) start--;
  return text.slice(start, end);
}

/**
 * Where the string ends that a quote behind `slashes` backslashes has opened. A
 * quote of JSON within JSON has one backslash, a level deeper there are three. One
 * with fewer ends the text around it, which was cut off.
 */
function endOfString(text: string, from: number, quote: string, slashes: number): number {
  for (let at = text.indexOf(quote, from); at >= 0; at = text.indexOf(quote, at + 1)) {
    let before = 0;
    while (at - before > from && text[at - before - 1] === '\\') before++;
    if (before < slashes) return at - before;
    if (before % (2 * (slashes + 1)) === slashes) return at - slashes;
  }
  return text.length;
}

/** The values that stand behind a name: `"password": "x"`, `token=x`, `apiKey: x`. */
function withoutNamed(text: string): string {
  let out = '';
  /** Start of the text not yet appended. */
  let from = 0;
  NAME_END.lastIndex = 0;
  for (let m = NAME_END.exec(text); m; m = NAME_END.exec(text)) {
    const at = NAME_END.lastIndex;
    const [found, closing, sign] = m;
    const letters = /^[\w-]+/.exec(found) as RegExpExecArray;
    if (!isSecretName(nameBefore(text, m.index, m.index + letters[0].length))) continue;
    let [start, end, put] = [at, at, REDACTED];
    const quote = matchAt(QUOTE, text, at);
    if (quote) {
      start = at + quote[0].length;
      end = endOfString(text, start, quote[2], quote[1].length);
    } else if (closing && sign === ':') {
      // JSON. A number becomes a string, so that it stays JSON. What is in an object
      // has names of its own, and a list under `password` says what is wrong with one.
      const number = matchAt(NUMBER, text, at);
      if (number) {
        end = at + number[0].length;
        put = closing + REDACTED + closing;
      }
    } else {
      start += matchAt(SCHEME, text, at)?.[0].length ?? 0;
      const word = matchAt(WORD, text, start)?.[0] ?? '';
      if (!LITERAL.test(word)) end = start + word.length;
    }
    if (end <= start) continue;
    out += text.slice(from, start) + put;
    from = end;
    NAME_END.lastIndex = end;
  }
  return from === 0 ? text : out + text.slice(from);
}

const ELEMENT = /<((?:[\w-]{1,40}:)?[\w.-]{1,80})((?:\s[^<>]{0,300})?>)([^<]+)(?=<|$)/g;
const FORM_PART = /(\bname="([^"\r\n]{1,80})"[^\r\n]*(?:\r?\n[^\r\n]+){0,4}\r?\n\r?\n)([\s\S]*?)(?=\r?\n--|$)/g;
const BEARER = /\b(bearer\s+)[\w.~+/-]{16,}=*/gi;
/** `postgres://user:password@host` */
const USER_INFO = /(:\/\/[^\s/?#:@"'<>]{0,200}:)[^\s/?#@"'<>]{1,200}(?=@)/g;

/** `text` without the secrets in it. */
export function maskText(text: string): string {
  let out = text;
  if (out.includes('form-data')) {
    out = out.replace(FORM_PART, (all, head: string, name: string, value: string) => (value && isSecretName(name) ? head + REDACTED : all));
  }
  if (out.includes('</')) {
    out = out.replace(ELEMENT, (all, name: string, rest: string) => (isSecretName(name) ? `<${name}${rest}${REDACTED}` : all));
  }
  if (out.includes('://')) out = out.replace(USER_INFO, `$1${REDACTED}`);
  return withoutJwts(withoutNamed(out).replace(BEARER, `$1${REDACTED}`));
}

/** In a url `key` alone is a secret, too: that is how Google has it. */
const URL_KEY = /([?&]key=)[^&#]+/gi;

export const maskUrl = (url: string): string => maskText(url).replace(URL_KEY, `$1${REDACTED}`);

function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, isSecretName(name) ? REDACTED : maskUrl(value)]));
}

/**
 * The event as others may see it. A binary body is left out: a secret in one, such
 * as in a protobuf message, can be read by anyone but not found by its name.
 */
export function maskEvent(event: NetbridgeEvent): NetbridgeEvent {
  const e = { ...event };
  if (typeof e.url === 'string') e.url = maskUrl(e.url);
  if (typeof e.error === 'string') e.error = maskText(e.error);
  if (Array.isArray(e.hops)) e.hops = e.hops.map((hop) => ({ ...hop, url: maskUrl(String(hop?.url)) }));
  if (e.grpc) e.grpc = { ...e.grpc, ...(typeof e.grpc.message === 'string' ? { message: maskText(e.grpc.message) } : {}) };
  for (const key of ['reqHeaders', 'resHeaders', 'resTrailers'] as const) {
    const headers = e[key];
    if (headers) e[key] = maskHeaders(headers);
  }
  for (const side of ['req', 'res'] as const) {
    const body = e[`${side}Body`];
    if (typeof body !== 'string') continue;
    if (e[`${side}BodyEncoding`] === 'base64') {
      e[`${side}BodySize`] ??= Buffer.byteLength(body, 'base64');
      e[`${side}BodyTruncated`] = true;
      e[`${side}Body`] = undefined;
      e[`${side}BodyEncoding`] = undefined;
    } else e[`${side}Body`] = maskText(body);
  }
  return e;
}
