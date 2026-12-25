/** JWTs in a text. The capture layer looks for them in headers, the collector of a shared netbridge everywhere. */
import { REDACTED } from './protocol';

/** Three parts signed, five encrypted; the first is JSON. */
const JWT = /\beyJ[\w-]+(?:\.[\w-]*){2,4}/g;

function isJwt(text: string): boolean {
  try {
    return typeof JSON.parse(Buffer.from(text.split('.')[0], 'base64url').toString()).alg === 'string';
  } catch {
    return false;
  }
}

/** `text` without the JWTs in it. */
export function withoutJwts(text: string): string {
  return text.includes('eyJ') ? text.replace(JWT, (found) => (isJwt(found) ? REDACTED : found)) : text;
}
