/**
 * src/json.ts: bodies are indented for reading without going through
 * JSON.parse, which would round their numbers.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import path from 'path';
import { ROOT } from './helpers.mjs';

const { prettyJson, losslessJson } = createRequire(import.meta.url)(path.join(ROOT, 'dist', 'json.js'));

/** A small random number generator, so that a failure can be repeated. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomValue(next, depth = 0) {
  const pick = (list) => list[Math.floor(next() * list.length)];
  const kind = next();
  if (depth > 5 || kind < 0.5) {
    return pick([null, true, false, 0, -1.5, 1e21, 42, '', 'a b', '"\\\n\t{}[],:', 'ş€😀', '\u2028', '\u0000', '\ud800', next()]);
  }
  const size = Math.floor(next() * 4);
  if (kind < 0.75) return Array.from({ length: size }, () => randomValue(next, depth + 1));
  return Object.fromEntries(Array.from({ length: size }, (_, i) => [pick(['k', '"', '', 'ü', '\\']) + i, randomValue(next, depth + 1)]));
}

describe('prettyJson', () => {
  it('formats like JSON.stringify, however the text was laid out', () => {
    const next = random(7);
    for (let i = 0; i < 3000; i++) {
      const value = randomValue(next);
      const expected = JSON.stringify(value, null, 2);
      for (const indent of [undefined, 1, '\t']) assert.equal(prettyJson(JSON.stringify(value, null, indent)), expected);
    }
  });

  it('keeps every token: long numbers, trailing zeros, repeated keys', () => {
    assert.equal(
      prettyJson('{"id":9007199254740993,"price":10.00,"n":1E5,"a":1,"a":2}'),
      '{\n  "id": 9007199254740993,\n  "price": 10.00,\n  "n": 1E5,\n  "a": 1,\n  "a": 2\n}'
    );
  });

  it('refuses what is not JSON', () => {
    for (const text of ['', 'plain', '{"a":1', "{'a':1}", '{"a":1}{"b":2}']) assert.equal(prettyJson(text), null, text);
  });

  it('formats the beginning of a cut one, wherever it ends', () => {
    const text = '{"a":[1,{"b":"x\\"y"}],"c":{}}';
    for (let end = 1; end <= text.length; end++) {
      const cut = prettyJson(text.slice(0, end), true);
      assert.equal(cut.replace(/\s/g, ''), text.slice(0, end), `cut at ${end}`);
    }
    assert.equal(prettyJson('some text', true), null);
  });

  it('leaves the beginning of something else alone', () => {
    const others = [
      '{"a":1}\n{"b":2}\n{"c',
      '[2026-12-22 10:00:00] INFO start, ok',
      '[INFO] ready',
      '[section]\nkey=value\nother=1',
      '{ not json at all',
      '{a:1',
      '{"a" "b"',
      '[1 2',
      '[truth,',
      '{"a":[1,2}',
      '["a","b"]trailing',
    ];
    for (const text of others) assert.equal(prettyJson(text, true), null, text);
  });

  it('copes with deep nesting', () => {
    const deep = '['.repeat(5000) + ']'.repeat(5000);
    assert.equal(prettyJson(deep).replace(/\s/g, ''), deep);
  });
});

describe('losslessJson', () => {
  it('gives the value when that says the same as the text', () => {
    assert.deepEqual(losslessJson(' {"a": [1, 2.5, "\\u015f"]} '), { a: [1, 2.5, 'ş'] });
    assert.equal(losslessJson('null'), null);
  });

  it('gives nothing when a number or a key would be lost', () => {
    for (const text of ['{"id":9007199254740993}', '{"price":10.00}', '{"a":1,"a":2}', '{"2":1,"1":2}', 'nope']) {
      assert.equal(losslessJson(text), undefined, text);
    }
  });
});
