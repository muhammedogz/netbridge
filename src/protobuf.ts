/**
 * Protobuf messages with the names of their fields. Those are in the .proto
 * files, which protoc makes descriptors of. Every program that uses them has
 * the descriptors in it, and an agent sends them along (see docs/agents.md).
 *
 * The JSON is the one that protobuf has a mapping for, with the names as they
 * are in the .proto file.
 */
import { byNumber, shortest, toBase64 } from './grpc';

interface Field {
  name: string;
  /** What it holds, by the numbers of FieldDescriptorProto.Type. */
  kind: number;
  isList: boolean;
  /** The full name of its type, for messages and enums. */
  of: string;
}

interface MessageType {
  fields: Map<number, Field>;
  /** One entry of a map: a key and a value. */
  isEntry: boolean;
}

type Json = Record<string, unknown>;

// How a value is written, which is the last three bits of its key.
const VARINT = 0;
const EIGHT_BYTES = 1;
const SIZED = 2;
const GROUP = 3;
const FOUR_BYTES = 5;

// What a field holds, for those that aren't numbers.
const TEXT = 9;
const MESSAGE = 11;
const ENUM = 14;

const MAX_DEPTH = 100;

/** Reads the parts of a message one by one. It throws a RangeError where one isn't all there. */
class Reader {
  constructor(
    readonly bytes: Uint8Array,
    /** There was more to it. */
    readonly isCut = false,
    public at = 0,
    private readonly end = bytes.length,
    private readonly view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  ) {}

  get isDone(): boolean {
    return this.at >= this.end;
  }

  /** What has not been read yet. */
  get rest(): Uint8Array {
    return this.bytes.subarray(this.at, this.end);
  }

  /** Bytes are base64 in JSON. */
  toJSON(): string {
    return toBase64(this.rest);
  }

  /** Go on for that many bytes. Returns where they start. */
  private pass(size: number): number {
    const start = this.at;
    if (start + size > this.end) throw new RangeError('the message ends too early');
    this.at += size;
    return start;
  }

  /** A whole number that takes one byte or more, or the lower 32 bits of it. */
  short(): number {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const byte = this.bytes[this.pass(1)];
      if (shift < 32) value |= (byte & 0x7f) << shift;
      if (byte < 0x80) return value >>> 0;
    }
    throw new RangeError('a number that is too long');
  }

  /** The same with all of its 64 bits. */
  long(): bigint {
    const start = this.at;
    const lower = this.short();
    if (this.at - start < 5) return BigInt(lower);
    let value = 0n;
    for (let at = this.at - 1; at >= start; at--) value = (value << 7n) | BigInt(this.bytes[at] & 0x7f);
    return BigInt.asUintN(64, value);
  }

  eight = () => this.view.getBigUint64(this.pass(8), true);
  four = () => this.view.getUint32(this.pass(4), true);
  double = () => this.view.getFloat64(this.pass(8), true);
  float = () => this.view.getFloat32(this.pass(4), true);

  /** What has its size in front of it: text, bytes, a message, or a list of numbers. */
  part(): Reader {
    const size = this.short();
    const left = this.end - this.at;
    const isCut = this.isCut && size > left;
    const start = this.pass(isCut ? left : size);
    return new Reader(this.bytes, isCut, start, this.at, this.view);
  }

  /** Go past the value of a key. */
  skip(key: number): void {
    const wire = key & 7;
    if (wire === VARINT) this.short();
    else if (wire === EIGHT_BYTES) this.pass(8);
    else if (wire === FOUR_BYTES) this.pass(4);
    else if (wire === SIZED) this.part();
    // Past all that is in it, up to the key that ends it.
    else if (wire === GROUP) for (let next = this.short(); next !== key + 1; next = this.short()) this.skip(next);
    else throw new RangeError('that is no message');
  }
}

/** JSON has no numbers for `NaN` and `Infinity`. */
const orText = (n: number) => (Number.isFinite(n) ? n : String(n));

/** Numbers by what the field holds: how they are written, and how to read one. The long ones are text in JSON. */
const NUMBERS: Record<number, [wire: number, read: (from: Reader) => unknown] | undefined> = {
  1: [EIGHT_BYTES, (from) => orText(from.double())],
  2: [FOUR_BYTES, (from) => orText(shortest(from.float()))],
  3: [VARINT, (from) => String(BigInt.asIntN(64, from.long()))],
  4: [VARINT, (from) => String(from.long())],
  5: [VARINT, (from) => from.short() | 0],
  6: [EIGHT_BYTES, (from) => String(from.eight())],
  7: [FOUR_BYTES, (from) => from.four()],
  8: [VARINT, (from) => from.long() !== 0n],
  13: [VARINT, (from) => from.short()],
  [ENUM]: [VARINT, (from) => from.short() | 0],
  15: [FOUR_BYTES, (from) => from.four() | 0],
  16: [EIGHT_BYTES, (from) => String(BigInt.asIntN(64, from.eight()))],
  // Small negative numbers are short in these: 0, -1, 1, -2, …
  17: [VARINT, (from) => unfold(from.short())],
  18: [VARINT, (from) => String(unfoldLong(from.long()))],
};
const unfold = (n: number) => (n >>> 1) ^ -(n & 1);
const unfoldLong = (n: bigint) => (n >> 1n) ^ -(n & 1n);

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

/** `.5` for half a second: with three, six or nine digits, or nothing for none. */
const fraction = (nanos: number) => (nanos ? `.${String(nanos).padStart(9, '0').replace(/(?:000){1,2}$/, '')}` : '');

/** The forms that types of google.protobuf have in JSON. That of Any is in the class Types. */
const FORMS: Record<string, (message: any, types: Types) => unknown> = {
  Timestamp({ seconds = '0', nanos = 0 }) {
    const date = new Date(Number(seconds) * 1000).toISOString();
    return date.length === 24 ? `${date.slice(0, 19)}${fraction(nanos)}Z` : undefined;
  },
  Duration: ({ seconds = '0', nanos = 0 }) => `${nanos < 0 && seconds === '0' ? '-' : ''}${seconds}${fraction(Math.abs(nanos))}s`,
  FieldMask: ({ paths = [] }) => paths.join(',').replace(/_([a-z])/g, (_: string, letter: string) => letter.toUpperCase()),
  Struct: ({ fields = {} }) => fields,
  ListValue: ({ values = [] }) => values,
  Value: (message) => ('null_value' in message ? null : (Object.values(message)[0] ?? null)),
};
for (const name of ['Double', 'Float', 'Int64', 'UInt64', 'Int32', 'UInt32', 'Bool', 'String', 'Bytes']) {
  FORMS[`${name}Value`] = ({ value }, types) => value ?? types.emptyIn(`google.protobuf.${name}Value`);
}
const WELL_KNOWN = new Map(Object.entries(FORMS).map(([name, form]) => [`google.protobuf.${name}`, form]));
const ANY = 'google.protobuf.Any';

/** Message types and enums, by their full names. */
export class Types {
  private readonly messages = new Map<string, MessageType>();
  private readonly enums = new Map<string, Map<number, string>>();
  /** Fields that a file adds to a message of another one. */
  private readonly extensions = new Map<string, Field>();

  /** Take in a .proto file, as the FileDescriptorProto that protoc made of it. */
  addFile(file: Uint8Array): void {
    const { package: scope, ...rest } = (DESCRIPTORS.message(file, 'File') ?? {}) as Json;
    try {
      this.add(rest, scope ? `${scope}.` : '');
    } catch {
      /* that was something else: its messages get numbers for names */
    }
  }

  /** The types that are in a file or in a message, whose name is in front of theirs. */
  private add({ message_type: messages, nested_type: nested, enum_type: enums, extension: extensions }: any, scope: string): void {
    const asField = ({ name, number, label, type: kind, type_name: of = '' }: any): [number, Field] => [number, { name, kind, isList: label === 3, of: of.slice(1) }];
    for (const { name, value = [] } of enums ?? []) {
      this.enums.set(scope + name, new Map(value.map((one: any) => [one.number ?? 0, one.name])));
    }
    for (const extension of extensions ?? []) {
      const [number, field] = asField(extension);
      this.extensions.set(`${extension.extendee.slice(1)} ${number}`, { ...field, name: `[${scope}${field.name}]` });
    }
    for (const message of messages ?? nested ?? []) {
      const type = { fields: new Map((message.field ?? []).map(asField)), isEntry: message.options?.map_entry === true } as MessageType;
      this.messages.set(scope + message.name, type);
      this.add({ ...message, message_type: undefined }, `${scope}${message.name}.`);
    }
  }

  /** Types that there is no file for. */
  static of(messages: Record<string, Record<number, Field>>): Types {
    const types = new Types();
    for (const [name, fields] of Object.entries(messages)) {
      types.messages.set(name, { fields: new Map(Object.entries(fields).map(([number, field]) => [Number(number), field])), isEntry: false });
    }
    return types;
  }

  /** The message as an object to make JSON of. Undefined if nothing is known of its type, or if it is of another one. */
  message(bytes: Uint8Array, type: string, isCut = false): unknown {
    if (!this.messages.has(type)) return undefined;
    try {
      return this.read(new Reader(bytes, isCut), type, 0);
    } catch {
      return undefined;
    }
  }

  /** What the only field of a message is when it isn't written, as those with a value of zero aren't. */
  emptyIn(type: string): unknown {
    return this.empty(this.messages.get(type)!.fields.get(1)!);
  }

  private empty(field: Field): unknown {
    return this.value(field, new Reader(new Uint8Array(NUMBERS[field.kind] ? 8 : 0)), 0);
  }

  /** `end`: the key that ends the message, if it is a group. */
  private read(from: Reader, name: string, depth: number, end?: number): unknown {
    const type = this.messages.get(name);
    if (!type || depth > MAX_DEPTH) throw new RangeError('not to be read');
    // No prototype: a map can have any key, `__proto__` too.
    const out: Json = Object.create(null);
    const unknown: Uint8Array[] = [];
    try {
      while (!from.isDone) {
        const start = from.at;
        const key = from.short();
        if (key === end) break;
        const number = key >>> 3;
        const field = type.fields.get(number) ?? this.extensions.get(`${name} ${number}`);
        if (field && this.take(out, field, from, key, depth)) continue;
        from.skip(key);
        unknown.push(from.bytes.subarray(start, from.at));
      }
    } catch (err) {
      if (!from.isCut) throw err;
    }
    if (unknown.length > 0) Object.assign(out, byNumber(joined(unknown)));
    if (type.isEntry) return { key: this.empty(type.fields.get(1)!), value: this.empty(type.fields.get(2)!), ...out };
    return name === ANY ? this.any(out, depth) : this.wellKnown(name, out);
  }

  /** The message in the form that its type has in JSON, if it is one of those. */
  private wellKnown(name: string, message: Json): unknown {
    try {
      const own = WELL_KNOWN.get(name)?.(message, this);
      return own === undefined ? message : own;
    } catch {
      return message; // such as a year that dates don't have
    }
  }

  /** An Any has another message in it, and the name of its type. */
  private any(message: Json, depth: number): Json {
    const { type_url: url, value = new Reader(new Uint8Array()) } = message as { type_url?: string; value?: Reader };
    if (!url) return message;
    const type = url.slice(url.lastIndexOf('/') + 1);
    const { rest } = value;
    try {
      const inner = this.read(value, type, depth + 1);
      return type === ANY || WELL_KNOWN.has(type) ? { '@type': url, value: inner } : { '@type': url, ...(inner as Json) };
    } catch {
      return { '@type': url, value: toBase64(rest) }; // nothing is known of that type, or it is of another one
    }
  }

  /** Read what a key says is there. False if the field doesn't hold what is written like this. */
  private take(out: Json, field: Field, from: Reader, key: number, depth: number): boolean {
    const wire = key & 7;
    const number = NUMBERS[field.kind];
    if (wire === GROUP && this.messages.has(field.of)) this.put(out, field, this.read(from, field.of, depth + 1, key + 1));
    else if (number && wire === number[0]) this.put(out, field, this.value(field, from, depth));
    // Numbers of a list are written behind each other.
    else if (number && wire === SIZED) for (const list = from.part(); !list.isDone; ) this.put(out, field, this.value(field, list, depth));
    else if (!number && wire === SIZED) this.put(out, field, this.value(field, from.part(), depth));
    else return false;
    return true;
  }

  private value({ kind, of }: Field, from: Reader, depth: number): unknown {
    const number = NUMBERS[kind]?.[1](from);
    if (kind === ENUM) return this.enums.get(of)?.get(number as number) ?? number;
    if (number !== undefined) return number;
    if (kind === TEXT) return utf8.decode(from.rest);
    if (kind === MESSAGE && this.messages.has(of)) return this.read(from, of, depth + 1);
    return from;
  }

  private put(out: Json, { name, isList, of }: Field, value: unknown): void {
    if (!isList) out[name] = value;
    else if (this.messages.get(of)?.isEntry) {
      out[name] ??= Object.create(null);
      (out[name] as Json)[String((value as Json).key)] = (value as Json).value;
    } else {
      out[name] ??= [];
      (out[name] as unknown[]).push(value);
    }
  }
}

function joined(parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

const text = (name: string): Field => ({ name, kind: TEXT, isList: false, of: '' });
const number = (name: string): Field => ({ name, kind: 5, isList: false, of: '' });
const list = (name: string, of: string): Field => ({ name, kind: MESSAGE, isList: true, of });

/** What a descriptor looks like, from google/protobuf/descriptor.proto: only what matters in here. */
const DESCRIPTORS = Types.of({
  File: { 2: text('package'), 4: list('message_type', 'Message'), 5: list('enum_type', 'Enum'), 7: list('extension', 'Field') },
  Message: {
    1: text('name'),
    2: list('field', 'Field'),
    3: list('nested_type', 'Message'),
    4: list('enum_type', 'Enum'),
    6: list('extension', 'Field'),
    7: { name: 'options', kind: MESSAGE, isList: false, of: 'Options' },
  },
  Options: { 7: { name: 'map_entry', kind: 8, isList: false, of: '' } },
  Field: { 1: text('name'), 2: text('extendee'), 3: number('number'), 4: number('label'), 5: number('type'), 6: text('type_name') },
  Enum: { 1: text('name'), 2: list('value', 'EnumValue') },
  EnumValue: { 1: text('name'), 2: number('number') },
});
