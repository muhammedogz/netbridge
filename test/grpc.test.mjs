/**
 * What netbridge reads out of the bodies of gRPC and protobuf (src/grpc.ts):
 * the frames, messages without their .proto file, and how a call ended.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import zlib from 'zlib';

const require = createRequire(import.meta.url);
const { grpcAsHttp, grpcCodeName, hasOnlyNumbers, isGrpc, isGrpcCode, isProtobuf, outcomeOf, readMessages, unpackFrames } = require('../dist/grpc.js');
const { SHOE, Shop } = require('./fixtures/shop.cjs');

// --- protobuf as it is written: the number of a field, how it is written, the value ---
const varint = (n) => {
  const out = [];
  let left = BigInt.asUintN(64, BigInt(n));
  for (; left > 127n; left >>= 7n) out.push(Number(left & 127n) | 128);
  return Buffer.from([...out, Number(left)]);
};
const field = (number, kind, ...parts) => Buffer.concat([varint(number * 8 + kind), ...parts.map((part) => Buffer.from(part))]);
const int = (number, n) => field(number, 0, varint(n));
const bytes = (number, value) => field(number, 2, varint(Buffer.from(value).length), value);
const eight = (number, write, n) => {
  const data = Buffer.alloc(8);
  data[write](n);
  return field(number, 1, data);
};
const four = (number, write, n) => {
  const data = Buffer.alloc(4);
  data[write](n);
  return field(number, 5, data);
};
const frame = (data, flag = 0) => {
  const head = Buffer.alloc(5);
  head[0] = flag;
  head.writeUInt32BE(data.length, 1);
  return Buffer.concat([head, Buffer.from(data)]);
};

/** A captured body, and what is read out of it. */
const side = (type, parts, over) => ({ headers: { 'content-type': type }, body: Buffer.concat([parts].flat()).toString('base64'), encoding: 'base64', ...over });
const read = (...args) => {
  const json = readMessages(side(...args));
  return json && JSON.parse(json);
};
const message = (...fields) => read('application/x-protobuf', fields);

describe('a protobuf message', () => {
  it('has the numbers of its fields for names', () => {
    const shoe = Shop.service.GetProduct.responseSerialize(SHOE);
    const price = { 1: '9007199254740993', 2: 'EUR' };
    assert.deepEqual(message(shoe), { 1: '7', 2: 'Shoe ü', 3: price, 4: ['new', 'red'], 5: 1, 6: 0.5, 7: 'base64:AP8=', 8: { 1: 'm', 2: 3 } });
    assert.equal(hasOnlyNumbers(side('application/x-protobuf', shoe)), true);
  });

  it('keeps every number what it is', () => {
    const whole = [300, -1, Number.MAX_SAFE_INTEGER, 2n ** 53n + 1n, -(2n ** 63n)];
    assert.deepEqual(message(...whole.map((n) => int(1, n))), { 1: [300, -1, Number.MAX_SAFE_INTEGER, '9007199254740993', '-9223372036854775808'] });
    const doubles = [1.5, -0.1, 0, Number.NaN, Number.NEGATIVE_INFINITY].map((n) => eight(2, 'writeDoubleLE', n));
    assert.deepEqual(message(...doubles), { 2: [1.5, -0.1, 0, 'NaN', '-Infinity'] });
    assert.deepEqual(message(four(3, 'writeFloatLE', 0.1), four(3, 'writeFloatLE', -2.5)), { 3: [0.1, -2.5] });
    assert.deepEqual(message(eight(4, 'writeBigInt64LE', 12n), four(4, 'writeInt32LE', -7)), { 4: [12, -7] });
  });

  it('has text, messages and bytes, which are all written the same way', () => {
    assert.deepEqual(message(bytes(1, 'hi'), bytes(1, 'two\nlines'), bytes(1, '')), { 1: ['hi', 'two\nlines', ''] });
    assert.deepEqual(message(bytes(2, bytes(4, 'inner')), bytes(2, bytes(4, 'printable'.repeat(4)))), {
      2: [{ 4: 'inner' }, { 4: 'printable'.repeat(4) }],
    });
    assert.deepEqual(message(bytes(3, [0, 255]), bytes(3, [0x89, 0x50])), { 3: ['base64:AP8=', 'base64:iVA='] });
  });

  it('can be cut anywhere', () => {
    const whole = Buffer.concat([int(1, 5), bytes(2, 'Grün'), bytes(3, int(4, 300)), eight(5, 'writeDoubleLE', 1.5)]);
    const cutAt = (length) => read('application/x-protobuf', whole.subarray(0, length), { truncated: true });
    assert.deepEqual(cutAt(2), { 1: 5 });
    assert.deepEqual(cutAt(7), { 1: 5, 2: 'Gr' }, 'in the middle of a character');
    assert.deepEqual(cutAt(whole.length - 1), { 1: 5, 2: 'Grün', 3: { 4: 300 } });
    for (let length = 1; length < whole.length; length++) assert.ok(cutAt(length), `the first ${length} bytes`);
    assert.equal(message(whole.subarray(0, 7)), undefined, 'one that should be whole is none');
  });

  it('is not made up', () => {
    for (const other of ['hello', '<html>', [0xff, 0xff], field(1, 3), int(0, 1), int(19_500, 1)]) assert.equal(message(Buffer.from(other)), undefined);
    let deep = int(1, 1);
    for (let i = 0; i < 200; i++) deep = bytes(1, deep);
    assert.match(JSON.stringify(message(deep)), /^(?:\{"1":)+"base64:/, 'and has an end');
  });
});

describe('the messages of a body', () => {
  const [one, two] = [int(1, 1), int(1, 2)];

  it('are one, or a list', () => {
    assert.deepEqual(read('application/grpc', frame(one)), { 1: 1 });
    assert.deepEqual(read('application/grpc+proto', [frame(one), frame(''), frame(two)]), [{ 1: 1 }, {}, { 1: 2 }]);
    assert.equal(read('application/grpc', []), undefined);
    assert.deepEqual(read('application/grpc', [frame(one), frame(bytes(2, 'a long text')).subarray(0, -5)], { truncated: true }), [{ 1: 1 }, { 2: 'a long' }]);
  });

  it('are what the app has them as, where it was asked', () => {
    const asked = { headers: { 'content-type': 'application/grpc' }, body: '{"id":"7"}', encoding: 'utf8' };
    assert.deepEqual([readMessages(asked), hasOnlyNumbers(asked)], ['{"id":"7"}', false]);
  });

  it('can be compressed, each on its own', () => {
    const inflate = (data) => {
      try {
        return zlib.gunzipSync(data);
      } catch {
        return undefined;
      }
    };
    const plain = Buffer.concat([frame(one), frame(two)]);
    assert.equal(unpackFrames(plain, inflate), plain, 'nothing to do');
    const packed = Buffer.concat([frame(one), frame(zlib.gzipSync(two), 1), frame('no gzip', 1)]);
    const unpacked = Buffer.from(unpackFrames(packed, inflate));
    assert.deepEqual(unpacked, Buffer.concat([frame(one), frame(two), frame('no gzip', 1)]));
    assert.deepEqual(read('application/grpc', unpacked), [{ 1: 1 }, { 1: 2 }, `base64:${btoa('no gzip')}`]);
  });

  it('are read in gRPC-Web, in Connect and on their own', () => {
    const trailers = frame('grpc-status: 0\r\n', 0x80);
    assert.deepEqual(read('application/grpc-web+proto', [frame(one), trailers]), { 1: 1 });
    // Each piece that was sent is a base64 text with an end of its own.
    const inText = [frame(one), frame(two), trailers].map((piece) => piece.toString('base64')).join('');
    const asSent = { headers: { 'content-type': 'application/grpc-web-text' }, body: inText, encoding: 'utf8' };
    assert.deepEqual(JSON.parse(readMessages(asSent)), [{ 1: 1 }, { 1: 2 }]);
    const connect = side('application/connect+json', [frame('{"id":1}'), frame('{"id":2}'), frame('{}', 2)]);
    assert.deepEqual([readMessages(connect), hasOnlyNumbers(connect)], ['[{"id":1},{"id":2}]', false]);
    assert.deepEqual(read('application/connect+proto', [frame(one), frame('{}', 2)]), { 1: 1 });
    assert.deepEqual(read('application/proto', one), { 1: 1 });
  });

  it('are none in any other body', () => {
    for (const [type, body] of [['application/json', '{}'], ['application/octet-stream', frame(one)], ['application/grpc', '<html>Bad gateway</html>'], ['application/grpc', 'hi']]) {
      assert.equal(readMessages(side(type, Buffer.from(body))), undefined, type);
    }
    assert.equal(readMessages({}), undefined);
  });
});

describe('how a call ended', () => {
  const said = (trailers, headers) => outcomeOf({ headers }, trailers);

  it('is in the trailers, or in the headers when there was nothing else to say', () => {
    assert.deepEqual(said({ 'grpc-status': '5', 'grpc-message': 'no such product: %C3%BC' }), { code: 5, message: 'no such product: ü' });
    assert.deepEqual(said(undefined, { 'grpc-status': '16' }), { code: 16 });
    assert.deepEqual(said({ 'grpc-status': '0', 'grpc-message': 'OK' }), { code: 0 }, 'said twice');
    assert.deepEqual(said({ 'grpc-status': '3, 3', 'grpc-message': '100% wrong' }), { code: 3, message: '100% wrong' });
    for (const headers of [undefined, {}, { 'grpc-status': '' }]) assert.equal(said(headers, { 'content-type': 'application/grpc' }), undefined);
  });

  it('is in the body of gRPC-Web and of a Connect stream', () => {
    const inWeb = (text) => outcomeOf(side('application/grpc-web+proto', [frame(int(1, 1)), frame(text, 0x80)]));
    assert.deepEqual(inWeb('Grpc-Status: 7\r\ngrpc-message: not%20yours\r\n'), { code: 7, message: 'not yours' });
    assert.equal(inWeb('x-other: 1\r\n'), undefined);
    const inConnect = (text) => outcomeOf(side('application/connect+json', [frame('{"id":1}'), frame(text, 2)]));
    assert.deepEqual(inConnect('{}'), { code: 0 });
    assert.deepEqual(inConnect('{"error":{"code":"canceled","message":"too late"}}'), { code: 1, message: 'too late' });
    assert.deepEqual(inConnect('{"error":{"code":"never_heard_of"}}'), { code: 2 });
    assert.equal(inConnect('not JSON'), undefined);
  });

  it('has a name, and an HTTP status that says the same', () => {
    assert.deepEqual([0, 5, 16, 42].map(grpcCodeName), ['OK', 'NOT_FOUND', 'UNAUTHENTICATED', 'status 42']);
    assert.deepEqual([0, 5, 14, 16, 42].map(grpcAsHttp), [200, 404, 503, 401, 500]);
    assert.deepEqual(['not_found', 'OK', '404', ''].map(isGrpcCode), [true, true, false, false]);
  });
});

describe('content types', () => {
  it('of gRPC and of protobuf', () => {
    for (const type of ['application/grpc', 'application/grpc+proto', 'Application/gRPC-Web-Text; charset=utf-8']) assert.ok(isGrpc(type), type);
    for (const type of [undefined, '', 'application/json', 'application/grpcish', 'application/connect+proto']) assert.ok(!isGrpc(type), String(type));
    const protobuf = ['application/proto', 'application/x-protobuf; messageType="a.B"', 'application/vnd.google.protobuf', 'application/vnd.shop.v1+proto'];
    for (const type of protobuf) assert.ok(isProtobuf(type), type);
    for (const type of [undefined, '', 'application/json', 'application/protocol', 'text/protobuf']) assert.ok(!isProtobuf(type), String(type));
  });
});
