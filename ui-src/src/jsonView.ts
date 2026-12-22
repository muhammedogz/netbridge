/**
 * The model behind the foldable JSON view: the body as prettyJson() wrote
 * it, one item per line, and which lines open a block and where it closes.
 *
 * It reads the indented text, never a parsed value, so every token stays as
 * it was sent: 12345678901234567890, 1.50 and a repeated key alike. A body
 * cut off at the limit works too: blocks it never closes just can't fold.
 */

export interface JsonLines {
  lines: string[];
  /** For a line that opens a block, the line that closes it; -1 for any other line. */
  close: Int32Array;
  /** For a line that opens a block, how many items it holds. */
  items: Int32Array;
  /** For a line that opens a block, how deep it is: 0 for the outermost. */
  depth: Int32Array;
  /** Characters in the longest line, for the width of the view. */
  widest: number;
}

const OPEN = /[[{]$/;

export function jsonLines(pretty: string): JsonLines {
  const lines = pretty.split('\n');
  const n = lines.length;
  const close = new Int32Array(n).fill(-1);
  const items = new Int32Array(n);
  const depth = new Int32Array(n);
  const open: number[] = [];
  let widest = 0;
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    if (line.length > widest) widest = line.length;
    const t = line.trimStart();
    const first = t.charCodeAt(0);
    if ((first === 125 || first === 93) && open.length) {
      // } or ]
      close[open.pop() as number] = i;
    } else if (open.length) {
      items[open[open.length - 1]]++;
    }
    if (OPEN.test(t)) {
      depth[i] = open.length;
      open.push(i);
    }
  }
  return { lines, close, items, depth, widest };
}

/** Whether line `i` opens a block that can be folded. */
export function foldable(j: JsonLines, i: number): boolean {
  return j.close[i] > i + 1;
}

/** Lines that open a block deeper than `level`: what folding to that level folds. */
export function foldedBelow(j: JsonLines, level: number): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < j.lines.length; i++) if (foldable(j, i) && j.depth[i] >= level) out.add(i);
  return out;
}

/** The lines left to draw with `folded` blocks shut, in order. */
export function visibleLines(j: JsonLines, folded: ReadonlySet<number>): Int32Array {
  const out = new Int32Array(j.lines.length);
  let n = 0;
  for (let i = 0; i < j.lines.length; ) {
    out[n++] = i;
    i = folded.has(i) && foldable(j, i) ? j.close[i] + 1 : i + 1;
  }
  return out.subarray(0, n);
}

export type TokenKind = 'key' | 'str' | 'num' | 'lit' | 'punct';
export interface Token {
  kind: TokenKind;
  text: string;
}

// Sticky: they match at lastIndex, so a long line is not copied per token.
const WORD = /(-?\d[\d.eE+-]*)|(true|false|null)\b/y;

/** One line split into what to colour; the texts joined give the line back. */
export function lineTokens(line: string): Token[] {
  const out: Token[] = [];
  const push = (kind: TokenKind, text: string) => {
    const last = out[out.length - 1];
    if (kind === 'punct' && last?.kind === 'punct') last.text += text;
    else out.push({ kind, text });
  };
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === '"') {
      let end = i + 1;
      while (end < line.length && line[end] !== '"') end += line[end] === '\\' ? 2 : 1;
      end = Math.min(end + 1, line.length);
      let after = end;
      while (line[after] === ' ') after++;
      push(line[after] === ':' ? 'key' : 'str', line.slice(i, end));
      i = end;
      continue;
    }
    WORD.lastIndex = i;
    const word = WORD.exec(line);
    if (word) {
      push(word[1] ? 'num' : 'lit', word[0]);
      i += word[0].length;
    } else {
      push('punct', c);
      i++;
    }
  }
  return out;
}
