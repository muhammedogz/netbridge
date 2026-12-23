/**
 * The foldable JSON view (ui-src/src/jsonView.ts): it reads prettyJson()'s
 * text, so every token stays as sent, and it copes with a body cut off at
 * the limit and with one of several MB.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import path from 'path';
import { ROOT } from './helpers.mjs';
import { loadUi } from './ui-module.mjs';

const { prettyJson } = createRequire(import.meta.url)(path.join(ROOT, 'dist', 'json.js'));
const { jsonLines, foldable, foldedBelow, visibleLines, lineTokens } = loadUi('jsonView.ts');

const BODY = '{"id":12345678901234567890,"price":1.50,"tags":["a","b"],"empty":{},"nested":{"x":[1,{"y":null}]},"id":2}';
const lines = (j) => j.lines;

describe('jsonLines', () => {
  const pretty = prettyJson(BODY);
  const j = jsonLines(pretty);

  it('keeps the text: lines and tokens give back what prettyJson wrote', () => {
    assert.equal(lines(j).join('\n'), pretty);
    for (const line of lines(j)) assert.equal(lineTokens(line).map((t) => t.text).join(''), line);
    assert.ok(pretty.includes('12345678901234567890'));
    assert.ok(pretty.includes('1.50'));
  });

  it('pairs each opening line with its closing line, and counts its items', () => {
    const at = (s) => lines(j).findIndex((l) => l.trimStart().startsWith(s));
    assert.equal(j.close[0], lines(j).length - 1);
    assert.equal(j.items[0], 6, 'a repeated key counts twice');
    const tags = at('"tags"');
    assert.equal(lines(j)[j.close[tags]].trim(), '],');
    assert.equal(j.items[tags], 2);
    assert.equal(j.depth[tags], 1);
    assert.equal(foldable(j, at('"empty"')), false, '{} on one line does not fold');
    assert.equal(j.close[at('"id"')], -1);
  });

  it('hides the lines of folded blocks', () => {
    const nested = lines(j).findIndex((l) => l.includes('"nested"'));
    const shown = [...visibleLines(j, new Set([nested]))];
    assert.ok(shown.includes(nested));
    assert.ok(!shown.includes(nested + 1));
    assert.ok(shown.includes(j.close[nested] + 1));
    assert.equal(visibleLines(j, new Set()).length, lines(j).length);
    assert.deepEqual([...visibleLines(j, new Set([0]))], [0], 'the whole body folded is one line');
  });

  it('folds by depth', () => {
    const below1 = foldedBelow(j, 1);
    assert.ok(!below1.has(0));
    for (const i of below1) assert.ok(j.depth[i] >= 1 && foldable(j, i));
  });
});

describe('a body cut off at the limit', () => {
  it('folds the blocks it closes and leaves the open ones alone', () => {
    const whole = JSON.stringify({ items: Array.from({ length: 5 }, (_, i) => ({ id: i, name: `n${i}` })) });
    const pretty = prettyJson(whole.slice(0, 70), true);
    assert.ok(pretty);
    const j = jsonLines(pretty);
    assert.equal(j.lines.join('\n'), pretty);
    assert.equal(foldable(j, 0), false, 'the outer object never closes');
    assert.ok(j.lines.some((_, i) => foldable(j, i)), 'the first items do');
    const last = j.lines[j.lines.length - 1];
    assert.equal(lineTokens(last).map((t) => t.text).join(''), last);
  });
});

describe('lineTokens', () => {
  const kinds = (line) => lineTokens(line).map((t) => `${t.kind}:${t.text}`);

  it('tells keys from string values, and numbers from literals', () => {
    assert.deepEqual(kinds('  "a": "b",'), ['punct:  ', 'key:"a"', 'punct:: ', 'str:"b"', 'punct:,']);
    assert.deepEqual(kinds('  "n": -1.5e+3,'), ['punct:  ', 'key:"n"', 'punct:: ', 'num:-1.5e+3', 'punct:,']);
    assert.deepEqual(kinds('  true,'), ['punct:  ', 'lit:true', 'punct:,']);
    assert.deepEqual(kinds('  "x": null'), ['punct:  ', 'key:"x"', 'punct:: ', 'lit:null']);
  });

  it('reads escaped quotes, redacted values and a string cut off in the middle', () => {
    assert.deepEqual(kinds('"say \\"hi\\"": "[REDACTED]"'), ['key:"say \\"hi\\""', 'punct:: ', 'str:"[REDACTED]"']);
    assert.deepEqual(kinds('  "name": "Trail sh'), ['punct:  ', 'key:"name"', 'punct:: ', 'str:"Trail sh']);
    assert.deepEqual(kinds('"ends in a backslash\\'), ['str:"ends in a backslash\\']);
  });
});

describe('a large body', () => {
  it('is read in one pass', () => {
    const big = JSON.stringify({ rows: Array.from({ length: 60_000 }, (_, i) => ({ id: i, text: 'a row of a long export' })) });
    assert.ok(big.length > 2_000_000);
    const started = performance.now();
    const j = jsonLines(prettyJson(big));
    const folded = foldedBelow(j, 2);
    const shown = visibleLines(j, folded);
    const ms = performance.now() - started;
    assert.equal(shown.length, 60_000 + 4);
    // Half a second, and a loop over every line for every line would take half
    // a minute. The room in between is for a busy machine.
    assert.ok(ms < 6000, `took ${ms} ms`);
  });
});
