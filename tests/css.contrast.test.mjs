// ONDO-9: the six temperature colours have to be readable, in both schemes.
// ONDO-23: so does the copy around them — the greys, and the button's own label.
//
// These read app/globals.css and compute the ratios, so editing a colour is what
// fails them — a test carrying its own copy of the palette would pass forever
// after someone changed the stylesheet, which is the only thing it guards.
//
// Not a browser test on purpose. The ratios are a pure function of the custom
// properties, so Chromium would add ~20s and one more way to be flaky to verify
// arithmetic. What a browser is needed for — that the label is actually drawn on
// --row-new and not something else — is in tests/ui.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CSS_PATH,
  NON_TEXT_MIN,
  TEXT_BACKDROPS,
  TEXT_MIN,
  TEXT_TIERS,
  TIERS,
  contrast,
  luminance,
  parseHex,
  ratio,
  readVariables,
} from './helpers/contrast.mjs';

const SCHEMES = ['light', 'dark'];
const vars = readVariables();

test('the contrast helper agrees with the WCAG reference values', () => {
  // Anchors, so a bug in the maths can't quietly make every assertion below pass.
  assert.equal(ratio('#ffffff', '#000000'), 21);
  assert.equal(ratio('#ffffff', '#ffffff'), 1);
  assert.equal(luminance('#000000'), 0);
  assert.equal(luminance('#ffffff'), 1);
  // Order must not matter.
  assert.equal(ratio('#777777', '#ffffff'), ratio('#ffffff', '#777777'));
  // #767676 on white is the canonical "just passes 4.5:1" grey.
  assert.ok(contrast('#767676', '#ffffff') >= 4.5);
  assert.ok(contrast('#777777', '#ffffff') < 4.5);
  assert.throws(() => parseHex('#abc'), /6-digit/);
  assert.throws(() => parseHex('rebeccapurple'), /6-digit/);
});

test('globals.css exposes both schemes and every colour checked below', () => {
  for (const scheme of SCHEMES) {
    const palette = vars[scheme];
    const names = [
      ...TEXT_BACKDROPS,
      ...TEXT_TIERS,
      '--border',
      '--border-control',
      '--accent',
      '--on-accent',
      ...TIERS.map((t) => `--t-${t}`),
    ];
    for (const name of names) {
      assert.match(palette[name] ?? '', /^#[0-9a-f]{6}$/i, `${scheme} ${name}`);
    }
  }
  // The two schemes must not be the same map, or one of them isn't being read.
  assert.notEqual(vars.light['--bg'], vars.dark['--bg']);
  // The strict hex match above is also what catches a comment being read as a
  // declaration: the ratio tables name variables, and readVariables() used to pick
  // --row-new out of the middle of one and hand back the rest of the comment.
});

// The headline requirement: 6 tiers × 2 backdrops × 2 schemes = 24 pairs.
for (const scheme of SCHEMES) {
  for (const backdrop of TEXT_BACKDROPS) {
    test(`${scheme}: tier labels reach ${TEXT_MIN}:1 on ${backdrop}`, () => {
      const palette = vars[scheme];
      for (const tier of TIERS) {
        const colour = palette[`--t-${tier}`];
        const got = contrast(colour, palette[backdrop]);
        assert.ok(
          got >= TEXT_MIN,
          `--t-${tier} (${colour}) on ${backdrop} (${palette[backdrop]}) is ${ratio(
            colour,
            palette[backdrop],
          )}:1, needs ${TEXT_MIN}:1`,
        );
      }
    });
  }

  // ONDO-23. Same requirement as the tiers, and for the same reason: --muted is the
  // footer, the help text, the similarity column and the guess count, --faint is the
  // empty board's instruction and the `—` in the rank column. All text, all small,
  // so 4.5:1 with no non-text allowance to hide behind. --muted shipped at 3.35:1 in
  // light mode because the pairs below were never asserted.
  for (const backdrop of TEXT_BACKDROPS) {
    test(`${scheme}: body copy reaches ${TEXT_MIN}:1 on ${backdrop}`, () => {
      const palette = vars[scheme];
      for (const name of TEXT_TIERS) {
        const colour = palette[name];
        assert.ok(
          contrast(colour, palette[backdrop]) >= TEXT_MIN,
          `${name} (${colour}) on ${backdrop} (${palette[backdrop]}) is ${ratio(
            colour,
            palette[backdrop],
          )}:1, needs ${TEXT_MIN}:1`,
        );
      }
    });
  }

  test(`${scheme}: the three greys still read as a hierarchy`, () => {
    // Raising a floor squeezes a scale: everything has to fit between 4.5:1 and
    // --text, so the temptation is to close the muted/faint gap to buy headroom at
    // the --muted end. Two properties keep that honest — the order the greys are
    // written in has to be the order they read in, on every backdrop, and each step
    // has to stay well clear of the ~2.3 ΔE just-noticeable difference. The pairs
    // sit at ΔE 8.2 (light) and 9.1 (dark), against 15.8 and 17.5 before ONDO-23.
    const palette = vars[scheme];
    for (const backdrop of TEXT_BACKDROPS) {
      for (let i = 0; i < TEXT_TIERS.length - 1; i += 1) {
        const [a, b] = [palette[TEXT_TIERS[i]], palette[TEXT_TIERS[i + 1]]];
        assert.ok(
          contrast(a, palette[backdrop]) > contrast(b, palette[backdrop]),
          `${TEXT_TIERS[i]} (${a}) should read stronger than ${TEXT_TIERS[i + 1]} (${b}) on ${backdrop}`,
        );
      }
    }
    for (let i = 0; i < TEXT_TIERS.length - 1; i += 1) {
      const [a, b] = [palette[TEXT_TIERS[i]], palette[TEXT_TIERS[i + 1]]];
      const got = deltaE(a, b);
      assert.ok(got >= 6, `${TEXT_TIERS[i]} (${a}) vs ${TEXT_TIERS[i + 1]} (${b}): ΔE ${got}`);
    }
  });

  test(`${scheme}: the accent is readable as text and under its own label`, () => {
    // --accent is text on button.ghost:hover, and it is a *background* under the
    // submit button's label. The second pair is the one that was broken: dark mode's
    // accent is a light green and the label was #fff, i.e. 2.35:1 — worse than
    // anything ONDO-23 was filed about, on the one control the game has. Hence
    // --on-accent, which flips with the scheme.
    const palette = vars[scheme];
    for (const backdrop of ['--bg', '--panel']) {
      assert.ok(
        contrast(palette['--accent'], palette[backdrop]) >= TEXT_MIN,
        `--accent (${palette['--accent']}) on ${backdrop} is ${ratio(
          palette['--accent'],
          palette[backdrop],
        )}:1, needs ${TEXT_MIN}:1`,
      );
    }
    assert.ok(
      contrast(palette['--on-accent'], palette['--accent']) >= TEXT_MIN,
      `--on-accent (${palette['--on-accent']}) on --accent (${palette['--accent']}) is ${ratio(
        palette['--on-accent'],
        palette['--accent'],
      )}:1, needs ${TEXT_MIN}:1`,
    );
  });

  test(`${scheme}: bar fills reach ${NON_TEXT_MIN}:1 on the --border track`, () => {
    const palette = vars[scheme];
    for (const tier of TIERS) {
      const colour = palette[`--t-${tier}`];
      const got = contrast(colour, palette['--border']);
      assert.ok(
        got >= NON_TEXT_MIN,
        `--t-${tier} (${colour}) on --border (${palette['--border']}) is ${ratio(
          colour,
          palette['--border'],
        )}:1, needs ${NON_TEXT_MIN}:1`,
      );
    }
  });

  test(`${scheme}: the input and the give-up button have a ${NON_TEXT_MIN}:1 boundary`, () => {
    // WCAG 1.4.11 Non-text Contrast, which is a separate criterion from the text
    // ratios above and was the last known AA failure here: the guess input was drawn
    // in --border-strong at 1.49:1, so in daylight the one control the game has had no
    // visible edge. Both backdrops, because the hairline has --panel on one side and
    // --bg on the other, and button.ghost is transparent so it can sit on either.
    const palette = vars[scheme];
    for (const backdrop of ['--bg', '--panel']) {
      const got = contrast(palette['--border-control'], palette[backdrop]);
      assert.ok(
        got >= NON_TEXT_MIN,
        `--border-control (${palette['--border-control']}) on ${backdrop} (${palette[backdrop]}) is ` +
          `${ratio(palette['--border-control'], palette[backdrop])}:1, needs ${NON_TEXT_MIN}:1`,
      );
    }
  });

  test(`${scheme}: adjacent tiers stay perceptually distinct`, () => {
    // Contrast ratio can't answer this — two colours at the same luminance have a
    // ratio of 1.0 whether they are identical or red and green. CIELAB ΔE can.
    // The palette this replaced sat at 26; 20 keeps that without pinning it.
    const palette = vars[scheme];
    for (let i = 0; i < TIERS.length - 1; i += 1) {
      const [a, b] = [palette[`--t-${TIERS[i]}`], palette[`--t-${TIERS[i + 1]}`]];
      const got = deltaE(a, b);
      assert.ok(got >= 20, `--t-${TIERS[i]} (${a}) vs --t-${TIERS[i + 1]} (${b}): ΔE ${got}`);
    }
  });

  test(`${scheme}: the ramp still runs cold → hot`, () => {
    // What a player reads off the colour before reading the label. Note what is
    // *not* asserted: neither Lab axis is monotonic across all six, and wasn't in
    // the palette this replaced either — cold is bluer than frozen, and blazing
    // is less yellow than hot. Pinning monotonicity would fail a palette nobody
    // considers broken. The two real properties are the split and the red end.
    const palette = vars[scheme];
    const lab = (tier) => toLab(palette[`--t-${tier}`]);
    const [cold, warm] = [TIERS.slice(0, 3), TIERS.slice(3)];

    // b* is the blue–yellow axis: the cold half sits on the blue side of
    // neutral, the warm half on the yellow side, and the sign flips exactly at
    // the 미지근 → 따뜻함 boundary.
    for (const tier of cold) assert.ok(lab(tier)[2] < 0, `${tier} should read blue-side (b* < 0)`);
    for (const tier of warm) assert.ok(lab(tier)[2] > 0, `${tier} should read warm-side (b* > 0)`);

    // a* is green–red: across the warm half the colours get progressively redder,
    // which is what makes 불타는 look like the top of the scale.
    for (let i = 0; i < warm.length - 1; i += 1) {
      assert.ok(
        lab(warm[i])[1] < lab(warm[i + 1])[1],
        `a* should rise from ${warm[i]} to ${warm[i + 1]}`,
      );
    }
    const reddest = TIERS.reduce((a, b) => (lab(a)[1] >= lab(b)[1] ? a : b));
    assert.equal(reddest, 'blazing', 'blazing should be the reddest of the six');
  });
}

// The ratio tables in globals.css are the interface for the next person to touch a
// colour, so a stale one is worth failing. A table is a line saying
// `Measured against --x / --y / …` followed by rows of `--name  #rrggbb  a.aa / b.bb`,
// and the header is what makes one check cover all of them: the tier tables measure
// against the bar's track, the grey tables against --panel, --on-accent against the
// button it is printed on.
function ratioTables() {
  const css = readFileSync(CSS_PATH, 'utf8');
  const rows = [];
  let scheme = 'light';
  let backdrops = null;
  for (const line of css.split('\n')) {
    if (line.includes('@media (prefers-color-scheme: dark)')) scheme = 'dark';
    const header = /Measured against (--[\w-]+(?: \/ --[\w-]+)*)/.exec(line);
    if (header) {
      backdrops = header[1].split(' / ');
      continue;
    }
    // `--name: #hex;` can't match — a declaration has a colon where this wants space.
    const row = /^\s*(--[\w-]+)\s+(#[0-9a-f]{6})\s+([\d.]+(?:\s*\/\s*[\d.]+)*)/i.exec(line);
    if (!row) continue;
    assert.ok(backdrops, `the row for ${row[1]} has no "Measured against" line above it`);
    rows.push({
      scheme,
      backdrops,
      name: row[1],
      colour: row[2],
      claimed: row[3].split('/').map((n) => n.trim()),
    });
  }
  return rows;
}

test('the two UI components are the ones drawn in --border-control', () => {
  // The ratio above is worth nothing if the rules stop using the token, and the token
  // is worth nothing if a decorative rule picks it up — that would darken the header
  // rule and the table to 3:1 and make the page louder than a table of text (inv 5).
  // So this pins both directions: exactly the input and the give-up button.
  const css = readFileSync(CSS_PATH, 'utf8');
  const users = [];
  let selector = null;
  for (const line of css.split('\n')) {
    const head = /^([^\s/{][^{]*)\{\s*$/.exec(line);
    if (head) selector = head[1].trim();
    if (line.includes('var(--border-control)') && selector) users.push(selector);
  }
  assert.deepEqual(users.sort(), ['button.ghost', 'form.guess input']);
});

test('the recorded ratios in globals.css match the colours next to them', () => {
  const rows = ratioTables();
  // A floor on the parse, not on coverage — the test below owns coverage.
  assert.ok(rows.length >= 12, `the ratio tables stopped parsing: found ${rows.length} rows`);

  for (const { scheme, backdrops, name, colour, claimed } of rows) {
    const palette = vars[scheme];
    // The row names the variable it documents, so a table can go stale two ways.
    assert.equal(
      (palette[name] ?? '').toLowerCase(),
      colour.toLowerCase(),
      `the ${scheme} table says ${name} is ${colour}, the stylesheet says ${palette[name]}`,
    );
    assert.equal(
      claimed.length,
      backdrops.length,
      `${name} (${scheme}) claims ${claimed.length} ratios for ${backdrops.length} backdrops`,
    );
    const actual = backdrops.map((b) => {
      assert.match(palette[b] ?? '', /^#[0-9a-f]{6}$/i, `${scheme} ${b} in a table header`);
      return ratio(colour, palette[b]).toFixed(2);
    });
    assert.deepEqual(
      claimed.map(Number).map((n) => n.toFixed(2)),
      actual,
      `${name} (${scheme}) claims ${claimed.join(' / ')} against ${backdrops.join(' / ')} but it measures ${actual.join(' / ')}`,
    );
  }
});

test('every colour with a contrast requirement is tabulated in both schemes', () => {
  // Otherwise the check above is satisfied by deleting the row. Editing a colour has
  // to mean editing its measurement, which is the only reason the tables are trusted.
  const documented = new Set(ratioTables().map((r) => `${r.scheme} ${r.name}`));
  for (const scheme of SCHEMES) {
    for (const name of [...TEXT_TIERS, '--on-accent', '--border-control', ...TIERS.map((t) => `--t-${t}`)]) {
      assert.ok(documented.has(`${scheme} ${name}`), `no measured ratio recorded for ${scheme} ${name}`);
    }
  }
});

function toLab(hex) {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
  const y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function deltaE(a, b) {
  const [l1, a1, b1] = toLab(a);
  const [l2, a2, b2] = toLab(b);
  return Math.round(Math.hypot(l1 - l2, a1 - a2, b1 - b2));
}
