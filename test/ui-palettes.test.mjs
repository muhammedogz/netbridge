/**
 * The colours of the web UI, read from the real ui-src/src/styles.css: every
 * palette has every token in both themes, text is readable wherever it is
 * used, and a failure stands out.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { ROOT } from './helpers.mjs';
import { loadUi } from './ui-module.mjs';

const { PALETTES } = loadUi('settings.ts');
const css = fs.readFileSync(path.join(ROOT, 'ui-src', 'src', 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** What a rule with exactly these selectors sets. */
function tokens(...selectors) {
  const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    ([, head]) => head.split(',').map((s) => s.trim()).join() === selectors.join()
  );
  assert.ok(rule, `no rule for ${selectors.join(', ')}`);
  return Object.fromEntries([...rule[2].matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]));
}

const sets = PALETTES.flatMap((palette) =>
  ['dark', 'light'].map((theme) => {
    const on = `[data-theme='${theme}']`;
    const own = `[data-palette='${palette}']`;
    const selectors =
      palette !== 'default' ? [on + own, `${on} ${own}`] : [...(theme === 'dark' ? [':root'] : []), on, `${on} ${own}`];
    return { palette, name: `${palette} ${theme}`, colors: tokens(...selectors) };
  })
);

const linear = (hex) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));

/** The contrast ratio of WCAG. */
function contrast(a, b) {
  const [x, y] = [a, b].map((hex) => linear(hex).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0));
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** How different two colours look: their distance in OKLab, where black and white are 1 apart. */
function distance(a, b) {
  const [p, q] = [a, b].map((hex) => {
    const [r, g, b] = linear(hex);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  });
  return Math.hypot(...p.map((v, i) => v - q[i]));
}

const GROUNDS = ['bg', 'bg2', 'bg3', 'selected'];
const HUES = ['red', 'green', 'yellow', 'purple', 'accent'];
const TEXT = ['fg', 'fg-dim', ...HUES, 'code', 'red-strong', 'green-strong', 'yellow-strong', 'purple-strong'];

/** Pairs of the default palette that were below 4.5:1 before there were others. Its colours stay as they are. */
const KNOWN_WEAK = [
  'default dark: fg-dim on selected',
  'default dark: red on selected',
  'default light: green on bg3',
  'default light: green on selected',
  'default light: yellow on bg3',
  'default light: yellow on selected',
  'default light: purple on bg3',
  'default light: purple on selected',
];

test('every palette has every token in both themes, as a plain colour', () => {
  const names = Object.keys(sets[0].colors).sort();
  for (const token of [...GROUNDS, ...TEXT, 'border', 'row-border', 'mark']) assert.ok(names.includes(token), token);
  for (const { name, colors } of sets) {
    assert.deepEqual(Object.keys(colors).sort(), names, name);
    for (const [token, value] of Object.entries(colors)) assert.match(value, /^#[0-9a-f]{6}$/, `${name} --${token}`);
  }
});

test('text reaches 4.5:1 on every background, and 7:1 in High contrast', () => {
  const weak = sets.flatMap(({ palette, name, colors }) =>
    TEXT.flatMap((text) =>
      GROUNDS.filter((ground) => contrast(colors[text], colors[ground]) < (palette === 'high-contrast' ? 7 : 4.5)).map(
        (ground) => `${name}: ${text} on ${ground}`
      )
    )
  );
  assert.deepEqual(weak, KNOWN_WEAK);
});

test('red stands out, and no two hues look alike', () => {
  for (const { name, colors } of sets) {
    for (const other of ['fg', 'fg-dim', 'green', 'yellow', 'purple', 'accent'])
      assert.ok(distance(colors.red, colors[other]) >= 0.13, `${name}: red and ${other}`);
    for (const [i, a] of HUES.entries())
      for (const b of HUES.slice(i + 1)) assert.ok(distance(colors[a], colors[b]) >= 0.1, `${name}: ${a} and ${b}`);
  }
});
