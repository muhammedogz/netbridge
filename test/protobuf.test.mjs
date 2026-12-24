/**
 * Messages read with the .proto files they are described in (src/protobuf.ts):
 * JSON that has the names of fields. What it looks like is told in
 * https://protobuf.dev/programming-guides/json/.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { SHOP_FILE, bytes, eight, field, four, int, protoFile, varint } from './protobuf.mjs';

const require = createRequire(import.meta.url);
const { Types } = require('../dist/protobuf.js');
const { SHOE, Shop } = require('./fixtures/shop.cjs');

/** Reads messages of one type, given the files that it is in. */
const reader = (type, ...files) => {
  const types = new Types();
  for (const file of files) types.addFile(file);
  return (parts, isCut) => {
    const message = types.message(Buffer.concat([parts].flat()), type, isCut);
    return message === undefined ? undefined : JSON.parse(JSON.stringify(message));
  };
};
/** The same for a message with these fields. */
const withFields = (fields, more) => reader('a.b.M', protoFile('a.b', { M: fields }, more));

/** Those of the types that come with protobuf. */
const GOOGLE_FILE = protoFile(
  'google.protobuf',
  {
    Timestamp: ['int64 seconds = 1', 'int32 nanos = 2'],
    Duration: ['int64 seconds = 1', 'int32 nanos = 2'],
    FieldMask: ['repeated string paths = 1'],
    Struct: ['repeated message google.protobuf.Struct.FieldsEntry fields = 1', { FieldsEntry: ['string key = 1', 'message google.protobuf.Value value = 2'] }],
    Value: ['enum google.protobuf.NullValue null_value = 1', 'double number_value = 2', 'string string_value = 3', 'bool bool_value = 4', 'message google.protobuf.Struct struct_value = 5', 'message google.protobuf.ListValue list_value = 6'],
    ListValue: ['repeated message google.protobuf.Value values = 1'],
    Any: ['string type_url = 1', 'bytes value = 2'],
    Int64Value: ['int64 value = 1'],
    StringValue: ['string value = 1'],
    BoolValue: ['bool value = 1'],
    BytesValue: ['bytes value = 1'],
    Empty: [],
  },
  { enums: { NullValue: ['NULL_VALUE'] } }
);
const anyOf = (type, value) => Buffer.concat([bytes(1, `x.com/${type}`), bytes(2, value)]);

describe('a message whose .proto file is known', () => {
  it('has the names that this gives', () => {
    const product = reader('shop.v1.Product', SHOP_FILE);
    const shoe = Shop.service.GetProduct.responseSerialize(SHOE);
    assert.deepEqual(product(shoe), { ...SHOE, image: 'AP8=' });
    assert.deepEqual(product([]), {}, 'and nothing of what is not there');
  });

  it('has every kind of number as what it is', () => {
    const one = (kind, ...written) => written.map((value) => withFields([`${kind} n = 1`])(value).n);
    const [low, high] = [-(2n ** 63n), 2n ** 64n - 1n];
    assert.deepEqual(one('int32', int(1, 300), int(1, -1), int(1, 0)), [300, -1, 0]);
    assert.deepEqual(one('uint32', int(1, 2 ** 32 - 1)), [2 ** 32 - 1]);
    assert.deepEqual(one('sint32', ...[0, 1, 2, 3, 2 ** 32 - 1].map((n) => int(1, n))), [0, -1, 1, -2, -(2 ** 31)]);
    assert.deepEqual(one('fixed32', four(1, 'writeUInt32LE', 2 ** 32 - 1)), [2 ** 32 - 1]);
    assert.deepEqual(one('sfixed32', four(1, 'writeInt32LE', -7)), [-7]);
    // More than a number in JSON can hold: these are text.
    assert.deepEqual(one('int64', int(1, 5), int(1, low), int(1, 2n ** 53n + 1n)), ['5', String(low), '9007199254740993']);
    assert.deepEqual(one('uint64', int(1, high)), [String(high)]);
    assert.deepEqual(one('sint64', int(1, 1), int(1, high)), ['-1', String(low)]);
    assert.deepEqual(one('fixed64', eight(1, 'writeBigUInt64LE', high)), [String(high)]);
    assert.deepEqual(one('sfixed64', eight(1, 'writeBigInt64LE', low)), [String(low)]);
    assert.deepEqual(one('double', ...[0.1, Number.NaN, Number.NEGATIVE_INFINITY].map((n) => eight(1, 'writeDoubleLE', n))), [0.1, 'NaN', '-Infinity']);
    assert.deepEqual(one('float', ...[0.1, 16777216].map((n) => four(1, 'writeFloatLE', n))), [0.1, 16777216]);
    assert.deepEqual(one('bool', int(1, 1), int(1, 0), int(1, 2n ** 32n)), [true, false, true]);
  });

  it('has names for the values of enums, lists, and maps', () => {
    const read = withFields(
      ['repeated enum a.b.Kind kinds = 1', 'repeated int32 counts = 2', 'repeated message a.b.M.NamesEntry names = 3', 'repeated message a.b.M.InsideEntry inside = 4', {
        NamesEntry: ['string key = 1', 'string value = 2'],
        InsideEntry: ['int64 key = 1', 'message a.b.M value = 2'],
      }],
      { enums: { Kind: ['NONE', 'SHOE'] } }
    );
    assert.deepEqual(read([int(1, 1), int(1, 0), int(1, 7)]), { kinds: ['SHOE', 'NONE', 7] });
    // Numbers one by one, and all in one piece.
    assert.deepEqual(read([int(2, 1), int(2, 300), bytes(2, [...varint(2), ...varint(-1)])]), { counts: [1, 300, 2, -1] });
    const entry = (...parts) => bytes(3, Buffer.concat(parts));
    const names = read([entry(bytes(1, 'a'), bytes(2, 'one')), entry(bytes(1, '__proto__'), bytes(2, 'two')), entry()]).names;
    assert.deepEqual(Object.entries(names), [['a', 'one'], ['__proto__', 'two'], ['', '']]);
    assert.deepEqual(read(bytes(4, [...int(1, 5), ...bytes(2, int(2, 1))])), { inside: { 5: { counts: [1] } } });
    assert.deepEqual(read(bytes(4, int(1, 5))), { inside: { 5: {} } });
  });

  it('has numbers for the names of fields that the file has not', () => {
    const read = withFields(['string id = 1']);
    assert.deepEqual(read([bytes(1, 'x'), int(2, 5), bytes(3, 'new'), int(2, 6)]), { 2: [5, 6], 3: 'new', id: 'x' });
    // It holds something else now.
    assert.deepEqual(read(int(1, 5)), { 1: 5 });
  });

  it('has the form that JSON has for the types of Google', () => {
    const as = (type, ...parts) => reader('a.b.M', GOOGLE_FILE, protoFile('a.b', { M: [`message google.protobuf.${type} it = 1`] }))(bytes(1, Buffer.concat(parts))).it;
    assert.equal(as('Timestamp', int(1, 1_700_000_000)), '2023-11-14T22:13:20Z');
    assert.equal(as('Timestamp', int(1, -1), int(2, 500_000_000)), '1969-12-31T23:59:59.500Z');
    assert.equal(as('Timestamp', int(2, 1)), '1970-01-01T00:00:00.000000001Z');
    assert.deepEqual(as('Timestamp', int(1, 2n ** 60n)), { seconds: String(2n ** 60n) }, 'a year that there is no date for');
    assert.deepEqual([as('Duration', int(1, 90)), as('Duration', int(2, -250_000_000)), as('Duration')], ['90s', '-0.250s', '0s']);
    assert.equal(as('FieldMask', bytes(1, 'user.first_name'), bytes(1, 'id')), 'user.firstName,id');
    assert.deepEqual([as('Int64Value', int(1, 5)), as('Int64Value'), as('StringValue'), as('BoolValue')], ['5', '0', '', false]);
    assert.deepEqual([as('BytesValue', bytes(1, [0, 255])), as('BytesValue')], ['AP8=', '']);
    const number = eight(2, 'writeDoubleLE', 1.5);
    const list = bytes(6, Buffer.concat([bytes(1, int(1, 0)), bytes(1, number), bytes(1, bytes(3, 'x'))]));
    assert.deepEqual(as('Struct', bytes(1, Buffer.concat([bytes(1, 'list'), bytes(2, list)]))), { list: [null, 1.5, 'x'] });
    assert.deepEqual(as('Empty'), {});
  });

  it('can have a message of any type in it', () => {
    const read = reader('google.protobuf.Any', GOOGLE_FILE, SHOP_FILE);
    const price = Buffer.concat([int(1, 5), bytes(2, 'EUR')]);
    assert.deepEqual(read(anyOf('shop.v1.Price', price)), { '@type': 'x.com/shop.v1.Price', cents: '5', currency: 'EUR' });
    // A type with a form of its own may be no object in JSON.
    assert.deepEqual(read(anyOf('google.protobuf.Duration', int(1, 5))), { '@type': 'x.com/google.protobuf.Duration', value: '5s' });
    assert.deepEqual(read(anyOf('google.protobuf.Any', anyOf('shop.v1.Price', ''))), { '@type': 'x.com/google.protobuf.Any', value: { '@type': 'x.com/shop.v1.Price' } });
    assert.deepEqual(read(bytes(1, 'x.com/google.protobuf.Empty')), { '@type': 'x.com/google.protobuf.Empty' });
    assert.deepEqual(read([]), {});
    for (const [type, value] of [['who.Knows', price], ['shop.v1.Price', 'something else'], ['constructor', price]]) {
      assert.deepEqual(read(anyOf(type, value)), { '@type': `x.com/${type}`, value: Buffer.from(value).toString('base64') });
    }
    assert.deepEqual(read(anyOf('shop.v1.Price', price).subarray(0, -1), true), { '@type': 'x.com/shop.v1.Price', cents: '5', currency: 'EU' });
    // However many there are in each other, this must not take long: it holds up everything else.
    let deep = Buffer.alloc(0);
    while (deep.length < 65536) deep = anyOf('google.protobuf.Any', deep);
    let levels = 0;
    for (let it = read(deep); typeof it === 'object'; it = it.value) levels++;
    assert.equal(levels, 101);
  });

  it('can have groups and extensions, as those of proto2 can', () => {
    const file = protoFile('a.b', { M: ['group a.b.M.Result result = 1', { Result: ['string url = 2'] }] }, { extensions: [['a.b.M', 'string note = 100']] });
    const read = reader('a.b.M', file);
    assert.deepEqual(read([field(1, 3), bytes(2, 'http://x'), int(9, 1), field(1, 4), bytes(100, 'more')]), { result: { 9: 1, url: 'http://x' }, '[a.b.note]': 'more' });
  });

  it('can be cut anywhere', () => {
    const product = reader('shop.v1.Product', SHOP_FILE);
    const whole = Shop.service.GetProduct.responseSerialize(SHOE);
    const cut = (length) => product(whole.subarray(0, length), true);
    assert.deepEqual(cut(whole.indexOf('Shoe') + 2), { id: '7', name: 'Sh' });
    assert.deepEqual(cut(whole.indexOf('EUR') + 1).price, { cents: '9007199254740993', currency: 'E' });
    for (let length = 0; length < whole.length; length++) assert.ok(cut(length), `the first ${length} bytes`);
    assert.equal(product(whole.subarray(0, -1)), undefined, 'one that should be whole is none');
  });

  it('is not made up', () => {
    const read = withFields(['string id = 1', 'message a.b.M inside = 2']);
    for (const other of ['hello', '{"id":1}', [0xff, 0xff], field(1, 7)]) assert.equal(read(Buffer.from(other)), undefined, String(other));
    let deep = bytes(1, 'x');
    for (let i = 0; i < 200; i++) deep = bytes(2, deep);
    assert.equal(read(deep), undefined, 'and has an end');
    assert.equal(reader('a.b.Other', SHOP_FILE)(int(1, 5)), undefined, 'a type that is in no file');
    // Files that make no sense do no harm to the others.
    const odd = [Buffer.from('nonsense'), Buffer.alloc(0), protoFile('a.b', { M: ['string id = 1'] }).subarray(0, 20), bytes(4, int(1, 5))];
    assert.deepEqual(reader('shop.v1.Price', ...odd, SHOP_FILE)(int(1, 5)), { cents: '5' });
  });
});
