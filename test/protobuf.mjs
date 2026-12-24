/**
 * Protobuf as it is written: the number of a field, how it is written, then
 * the value. And what protoc makes of a .proto file, which is a message too.
 */
export const varint = (n) => {
  const out = [];
  let left = BigInt.asUintN(64, BigInt(n));
  for (; left > 127n; left >>= 7n) out.push(Number(left & 127n) | 128);
  return Buffer.from([...out, Number(left)]);
};
export const field = (number, kind, ...parts) => Buffer.concat([varint(number * 8 + kind), ...parts.map((part) => Buffer.from(part))]);
export const int = (number, n) => field(number, 0, varint(n));
export const bytes = (number, value) => field(number, 2, varint(Buffer.from(value).length), value);
export const eight = (number, write, n) => {
  const data = Buffer.alloc(8);
  data[write](n);
  return field(number, 1, data);
};
export const four = (number, write, n) => {
  const data = Buffer.alloc(4);
  data[write](n);
  return field(number, 5, data);
};

const KINDS = ' double float int64 uint64 int32 fixed64 fixed32 bool string group message bytes uint32 enum sfixed32 sfixed64 sint32 sint64'.split(' ');

/** A field as text: `string id = 1`, `repeated message shop.v1.Price prices = 2`. */
function fieldType(text, extended) {
  const [, isList, kind, of, name, number] = /^(repeated )?(\w+)(?: ([\w.]+))? (\w+) = (\d+)$/.exec(text);
  return Buffer.concat([
    bytes(1, name),
    ...(extended ? [bytes(2, `.${extended}`)] : []),
    int(3, number),
    int(4, isList ? 3 : 1),
    int(5, KINDS.indexOf(kind)),
    ...(of ? [bytes(6, `.${of}`)] : []),
  ]);
}

/** Its fields as text, and an object with the types that are in it. One called `…Entry` is that of a map. */
function messageType(name, parts) {
  const [fields, inside] = [parts.filter((part) => typeof part === 'string'), parts.filter((part) => typeof part !== 'string')];
  return Buffer.concat([
    bytes(1, name),
    ...fields.map((text) => bytes(2, fieldType(text))),
    ...inside.flatMap(Object.entries).map(([inner, its]) => bytes(3, messageType(inner, its))),
    ...(name.endsWith('Entry') ? [bytes(7, int(7, 1))] : []),
  ]);
}

/** The descriptor of a .proto file. Enums have the names of their values, from 0, and extensions the message they add to. */
export function protoFile(scope, messages, { enums = {}, extensions = [] } = {}) {
  const enumType = (name, values) => Buffer.concat([bytes(1, name), ...values.map((value, i) => bytes(2, Buffer.concat([bytes(1, value), int(2, i)])))]);
  return Buffer.concat([
    bytes(1, `${scope}.proto`),
    ...(scope ? [bytes(2, scope)] : []),
    bytes(3, 'google/protobuf/any.proto'),
    ...Object.entries(messages).map(([name, parts]) => bytes(4, messageType(name, parts))),
    ...Object.entries(enums).map(([name, values]) => bytes(5, enumType(name, values))),
    ...extensions.map(([extended, text]) => bytes(7, fieldType(text, extended))),
    bytes(12, 'proto3'),
  ]);
}

/** That of shop.proto. */
export const SHOP_FILE = protoFile(
  'shop.v1',
  {
    ProductRequest: ['string id = 1'],
    Price: ['int64 cents = 1', 'string currency = 2'],
    Product: [
      'string id = 1',
      'string name = 2',
      'message shop.v1.Price price = 3',
      'repeated string tags = 4',
      'enum shop.v1.Kind kind = 5',
      'double weight = 6',
      'bytes image = 7',
      'repeated message shop.v1.Product.SizesEntry sizes = 8',
      { SizesEntry: ['string key = 1', 'int32 value = 2'] },
    ],
    Summary: ['int32 count = 1'],
  },
  { enums: { Kind: ['UNKNOWN', 'SHOE'] } }
);
