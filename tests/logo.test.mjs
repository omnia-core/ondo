// The logo is generated from the tier palette in globals.css, so it can go stale two
// ways: someone edits a tier colour and forgets to re-run the generator, or someone
// hand-edits an emitted file and the next generator run silently reverts it. Both
// leave a logo that no longer matches the game it stands for, and neither shows up in
// any other test. So: regenerate in memory and compare against what is committed.
//
// The PNGs are deliberately not compared — Chromium's rasteriser is not byte-stable
// across versions, and a test that fails on a Playwright bump is worse than no test.
// They derive from the same paths the SVGs are checked against.

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { palette, mark, paths, rampAt, GEOMETRY, TIERS } from '../scripts/build-logo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

describe('the logo assets', () => {
  const p = palette();

  for (const rel of ['app/icon.svg', 'public/logo.svg']) {
    test(`${rel} is what the generator produces today`, () => {
      assert.equal(
        read(rel),
        `${mark(p.ramp, { size: 32, label: 'Ondo' })}\n`,
        'stale — run `node scripts/build-logo.mjs`',
      );
    });
  }

  test('the favicon and the in-page mark are the same file', () => {
    // Two copies because Next hashes app/icon.svg into a metadata route, so the page
    // cannot link it. If they ever diverge the tab and the header disagree.
    assert.equal(read('app/icon.svg'), read('public/logo.svg'));
  });

  test('the lockup carries the wordmark', () => {
    const svg = read('public/logo-lockup.svg');
    assert.match(svg, />Ondo</);
    assert.match(svg, new RegExp(p.ramp[0]), 'lockup ring is not on the tier palette');
  });

  test('the rasters exist and are non-trivial', () => {
    for (const rel of ['app/apple-icon.png', 'app/opengraph-image.png']) {
      assert.ok(existsSync(path.join(ROOT, rel)), `${rel} is missing`);
      assert.ok(readFileSync(path.join(ROOT, rel)).byteLength > 2048, `${rel} looks blank`);
    }
  });
});

describe('the mark', () => {
  const p = palette();

  test('uses every tier colour from globals.css, unmodified', () => {
    // The endpoints of the sweep are the real tier hexes; only the interior is blended.
    const svg = mark(p.ramp);
    for (const hex of [p.ramp[0], p.ramp.at(-1)]) {
      assert.match(svg, new RegExp(hex), `${hex} is not in the mark`);
    }
    assert.equal(p.ramp.length, TIERS.length);
  });

  test('runs cold to hot, not hot to cold', () => {
    // The ramp reading backwards would still look like a logo, so nothing else catches
    // it. Compare the red channel: the first segment must be the coolest.
    const redOf = (d) => parseInt(d.match(/stroke="#(..)/)[1], 16);
    const segments = paths(p.ramp);
    assert.ok(
      redOf(segments[0]) < redOf(segments.at(-1)),
      'the sweep starts warmer than it ends',
    );
  });

  test('starts left of the gap and sweeps counter-clockwise', () => {
    // Cold on the left, hot on the right, so the ramp ascends left-to-right across the
    // gap — the same direction the bar in the results table fills.
    const [x0] = paths(p.ramp)[0].match(/M([\d.]+)/).slice(1).map(Number);
    const [xEnd] = paths(p.ramp).at(-1).match(/([\d.]+) [\d.]+"/).slice(1).map(Number);
    assert.ok(x0 < 16, `first segment starts right of centre (x=${x0})`);
    assert.ok(xEnd > 16, `last segment ends left of centre (x=${xEnd})`);
  });

  test('leaves a gap, so it reads as a scale and not a donut', () => {
    assert.ok(GEOMETRY.gap >= 40, 'too closed to read as an open scale');
    assert.ok(GEOMETRY.gap <= 76, 'past ~76° the O becomes a C and stops being an initial');
  });

  test('stays inside its 32×32 box at full stroke width', () => {
    const outer = GEOMETRY.r + GEOMETRY.stroke / 2;
    assert.ok(outer <= 16, `the ring is clipped by the viewBox (outer edge ${outer})`);
  });

  test('is smooth enough that the tier bands do not show', () => {
    // Six discrete arcs read as a pie chart; the fix was interpolation. Guard the
    // resolution that makes it look continuous rather than stepped.
    assert.ok(GEOMETRY.steps >= 8 * TIERS.length, 'too few segments to hide the banding');
  });

  test('the ramp is continuous and clamped at both ends', () => {
    assert.equal(rampAt(p.ramp, 0), p.ramp[0]);
    assert.equal(rampAt(p.ramp, 1), p.ramp.at(-1));
    assert.equal(rampAt(p.ramp, -5), p.ramp[0]);
    assert.equal(rampAt(p.ramp, 5), p.ramp.at(-1));
    assert.equal(rampAt(p.ramp, 0.2), p.ramp[1], 'a tier stop should land on its own colour');
  });

  test('carries a name for screen readers only when it stands alone', () => {
    // Beside the "Ondo" wordmark the mark is decorative; announcing it would read the
    // brand twice.
    assert.match(mark(p.ramp, { label: 'Ondo' }), /aria-label="Ondo"/);
    assert.match(mark(p.ramp), /aria-hidden="true"/);
  });

  test('is small enough to be a favicon', () => {
    assert.ok(read('app/icon.svg').length < 8 * 1024, 'favicon has grown past 8 KB');
  });

  test('fails loudly if a tier colour disappears from globals.css', () => {
    // replaceAll, not replace: globals.css names the variable in its ratio-table
    // comments too, and renaming only the first mention leaves the declaration intact
    // and this test passing vacuously. Which is exactly what it did.
    const css = read('app/globals.css').replaceAll('--t-blazing', '--t-gone');
    assert.throws(() => palette(css), /--t-blazing/);
  });
});
