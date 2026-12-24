/**
 * The app's objects as JSON text, for the messages of a gRPC call. A message
 * can have a million values, and all of this happens while the app waits: so
 * it stops where there is no more room for the text.
 */

/** `Long`, the class for long numbers in protobuf.js. */
const isLong = (value: object) => 'low' in value && 'high' in value && 'unsigned' in value;

class Writer {
  text = '';
  /** The objects that the current one is in. */
  private readonly around: object[] = [];

  constructor(private readonly room: number) {}

  /** Characters that there is still room for. */
  private get left(): number {
    return Math.max(0, this.room - this.text.length);
  }

  /** What stands for an object that JSON has no form for. Protobuf writes bytes in base64 there, and long numbers as text. */
  private plain(value: object): unknown {
    if (value instanceof Uint8Array) {
      return Buffer.from(value.buffer, value.byteOffset, Math.min(value.byteLength, this.left)).toString('base64');
    }
    if (value instanceof Map) return Object.fromEntries(value);
    if (isLong(value)) return String(value);
    const { toJSON } = value as { toJSON?: unknown };
    return typeof toJSON === 'function' ? toJSON.call(value) : value;
  }

  /** Write a value with `before` in front of it. Returns false if it has no place in JSON, as a function has none. */
  write(given: unknown, before = ''): boolean {
    const value = given !== null && typeof given === 'object' ? this.plain(given) : given;
    switch (typeof value) {
      case 'string':
        this.text += before + JSON.stringify(value.length > this.left ? value.slice(0, this.left) : value);
        return true;
      case 'number':
      case 'bigint':
        // Not every number has a form there either: `NaN`.
        this.text += before + (Number.isFinite(value) ? value : `"${value}"`);
        return true;
      case 'boolean':
        this.text += before + value;
        return true;
      case 'object':
        this.text += before;
        if (value) this.writeAll(value);
        else this.text += 'null';
        return true;
      default:
        return false;
    }
  }

  private writeAll(value: object): void {
    if (this.around.includes(value)) {
      this.text += '"(circular)"';
      return;
    }
    this.around.push(value);
    const isList = Array.isArray(value);
    let comma = '';
    this.text += isList ? '[' : '{';
    for (const key of isList ? value.keys() : Object.keys(value)) {
      if (this.left === 0) break;
      const written = this.write((value as Record<string, unknown>)[key], isList ? comma : `${comma}${JSON.stringify(key)}:`);
      // In a list it would be missed.
      if (!written && isList) this.text += `${comma}null`;
      if (written || isList) comma = ',';
    }
    this.text += isList ? ']' : '}';
    this.around.pop();
  }
}

/** A value as JSON. With more than `room` characters it is only the beginning of that, in at least so many. */
export function asJson(value: unknown, room: number): string {
  const writer = new Writer(room);
  return writer.write(value) ? writer.text : 'null';
}
