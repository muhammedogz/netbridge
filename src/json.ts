/**
 * Re-indenting JSON without changing it.
 *
 * JSON.parse followed by JSON.stringify rounds a 64-bit id, turns `10.00`
 * into `10` and drops a repeated key: the very details a debugger is opened
 * for. This keeps every token of the original text.
 *
 * Imported by the browser bundle too, so no Node APIs.
 */

const QUOTE = 34;
const BACKSLASH = 92;
/** Levels past this one are indented no further, and most of the text may be indentation. */
const MAX_INDENT = 40;
const INDENTS = Array.from({ length: MAX_INDENT + 1 }, (_, level) => '  '.repeat(level));
const MAX_PADDING = 64 * 1024 * 1024;

/** A string as JSON.stringify writes it, without needless escapes (`\/`, `\u015f`). */
function plainString(token: string): string {
  try {
    return JSON.stringify(JSON.parse(token));
  } catch {
    return token; // a string cut off in the middle
  }
}

/** The index after the string that starts at `from`, whether it ends there or is cut off. */
function afterString(text: string, from: number): number {
  let i = from + 1;
  while (i < text.length && text.charCodeAt(i) !== QUOTE) i += text.charCodeAt(i) === BACKSLASH ? 2 : 1;
  return i + 1;
}

/** Whether `text` is an object or an array, from its first bracket to its last. */
export function isWholeJson(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

const LITERAL = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

/**
 * Whether `text` is how a JSON object or array begins. It may end anywhere.
 * Logs, INI files and lines of JSON begin with a bracket too, and would be
 * garbled by indenting them.
 */
function beginsJson(text: string): boolean {
  if (!/^\s*[{[]/.test(text)) return false;
  const open: number[] = [];
  let next: 'value' | 'key' | 'colon' | 'end' = 'value';
  /** Right after an opening bracket, which may be closed at once. */
  let empty = false;
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    if (code <= 32) {
      i++;
      continue;
    }
    if (code === QUOTE) {
      if (next !== 'value' && next !== 'key') return false;
      next = next === 'key' ? 'colon' : 'end';
      i = afterString(text, i);
    } else if (code === 123 || code === 91) {
      // { or [
      if (next !== 'value') return false;
      open.push(code);
      next = code === 123 ? 'key' : 'value';
      empty = true;
      i++;
      continue;
    } else if (code === 125 || code === 93) {
      // } or ], both two after the one that opens
      if ((next !== 'end' && !empty) || open.pop() !== code - 2) return false;
      next = 'end';
      i++;
    } else if (code === 44) {
      // ,
      if (next !== 'end' || open.length === 0) return false;
      next = open[open.length - 1] === 123 ? 'key' : 'value';
      i++;
    } else if (code === 58) {
      // :
      if (next !== 'colon') return false;
      next = 'value';
      i++;
    } else {
      const from = i;
      while (i < text.length && /[\w.+-]/.test(text[i])) i++;
      const whole = i < text.length;
      if (next !== 'value' || i === from || (whole && !LITERAL.test(text.slice(from, i)))) return false;
      next = 'end';
    }
    empty = false;
  }
  return true;
}

/**
 * `text` with one item per line, or null when it isn't JSON. With `cut`, it
 * is the beginning of a JSON text, and may end anywhere.
 */
export function prettyJson(text: string, cut = false): string | null {
  if (cut) {
    if (!beginsJson(text)) return null;
  } else {
    try {
      JSON.parse(text);
    } catch {
      return null;
    }
  }
  let out = '';
  let depth = 0;
  let padding = 0;
  /** Start of the text not yet appended. */
  let from = 0;
  const breakLine = () => {
    const levels = Math.min(depth, MAX_INDENT);
    padding += 2 * levels;
    out += '\n';
    out += INDENTS[levels];
  };
  for (let i = 0; i < text.length; ) {
    if (padding > MAX_PADDING) return null;
    const code = text.charCodeAt(i);
    if (code === QUOTE) {
      const start = i;
      i = afterString(text, i);
      const token = text.slice(start, i);
      if (token.includes('\\')) {
        out += text.slice(from, start) + plainString(token);
        from = i;
      }
    } else if (code === 123 || code === 91) {
      // { or [
      let next = i + 1;
      while (text.charCodeAt(next) <= 32) next++;
      const close = text.charCodeAt(next);
      if (close === 125 || close === 93) {
        out += text.slice(from, i + 1) + text[next];
        from = i = next + 1;
        continue;
      }
      out += text.slice(from, ++i);
      from = i;
      depth++;
      breakLine();
    } else if (code === 125 || code === 93) {
      // } or ]
      out += text.slice(from, i);
      from = i++;
      depth = Math.max(0, depth - 1);
      breakLine();
    } else if (code === 44) {
      // ,
      out += text.slice(from, ++i);
      from = i;
      breakLine();
    } else if (code === 58) {
      // :
      out += text.slice(from, ++i);
      out += ' ';
      from = i;
    } else if (code <= 32) {
      out += text.slice(from, i);
      from = ++i;
    } else {
      i++;
    }
  }
  return out + text.slice(from);
}

/**
 * The parsed value, or undefined when `text` isn't JSON or when parsing would
 * lose something (see above). For writing a body out as a JS or JSON literal.
 */
export function losslessJson(text: string): unknown {
  const pretty = prettyJson(text);
  if (pretty === null) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return JSON.stringify(value, null, 2) === pretty ? value : undefined;
  } catch {
    return undefined; // nested too deep to write out
  }
}

/** In front of a number that exactJson() keeps as text. No string of a JSON text is likely to begin like that. */
const NUMBER_MARK = '\0#';

/** The parsed value with its numbers as they were written, for exactText(). Undefined when `text` isn't JSON. */
export function exactJson(text: string): unknown {
  try {
    JSON.parse(text);
    let out = '';
    /** Start of the text not yet appended. */
    let from = 0;
    for (let i = 0; i < text.length; ) {
      const code = text.charCodeAt(i);
      if (code === QUOTE) {
        i = afterString(text, i);
      } else if (code === 45 || (code >= 48 && code <= 57)) {
        const start = i;
        while (i < text.length && /[\d.eE+-]/.test(text[i])) i++;
        out += `${text.slice(from, start)}"\\u0000#${text.slice(start, i)}"`;
        from = i;
      } else {
        i++;
      }
    }
    return JSON.parse(out + text.slice(from));
  } catch {
    return undefined;
  }
}

/** A value of exactJson() as JSON. */
export function exactText(value: unknown): string {
  if (typeof value === 'string' && value.startsWith(NUMBER_MARK)) return value.slice(NUMBER_MARK.length);
  return JSON.stringify(value).replace(/"\\u0000#([\d.eE+-]+)"/g, '$1');
}
