// Generates every logo asset from one source of truth: the tier palette in
// app/globals.css. Run it after changing a tier colour, or the mark drifts from the
// game it is the logo for. tests/logo.test.mjs fails if the committed files are stale.
//
//   node scripts/build-logo.mjs
//
// Emits, all committed:
//   app/icon.svg              favicon; Next's App Router wires it by filename alone
//   app/apple-icon.png        180×180 — Safari ignores SVG touch icons
//   app/opengraph-image.png   1200×630 link preview
//   public/logo.svg           the mark, for the in-page header
//   public/logo-lockup.svg    mark + wordmark, for a README or a slide
//
// ── the mark ────────────────────────────────────────────────────────────────
// An open ring whose stroke sweeps through the game's own six tier colours, cold to
// hot, with a 60° gap at the top. Three decisions, each of which was a worse mark
// first:
//
//   * Sweeping *along the arc* rather than a linearGradient across the box. A linear
//     gradient puts the same colour at two opposite points of a circle, so the ring
//     stops being a scale and becomes a two-tone decoration.
//   * Smooth, not six discrete arcs. One arc per tier is the more faithful idea, but
//     six hard colour boundaries in a ring is the visual language of a donut chart.
//     Interpolating between the tier colours keeps the ramp and loses the pie.
//   * Counter-clockwise from the left of the gap, so cold is on the left and hot on
//     the right. Clockwise puts hot on the left, and then the ramp reads right-to-left
//     across the gap — backwards from the bar in the table, which fills left to right.
//
// The gap is what makes it a scale rather than a donut: it gives the ramp a visible
// start and end. 60° is the widest opening that still reads as the O of Ondo — past
// about 76° it becomes a C, and the mark stops being a wordmark initial.
//
// One palette, not one per scheme. The light-scheme tier colours are mid-tones and
// stay legible on a dark tab strip, so a `prefers-color-scheme` swap would only make
// the brand inconsistent and double the file. Verified on both backgrounds.
//
// Rasterisation goes through the Chromium that already ships for the UI tests, so
// there is no image toolchain to install and the PNGs are what a browser actually
// renders from these paths.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS = path.join(ROOT, 'app/globals.css');

/** Ladder order, coldest first. Keys, not colours — the colours come from the CSS. */
export const TIERS = ['frozen', 'cold', 'tepid', 'warm', 'hot', 'blazing'];

export const GEOMETRY = {
  r: 10, // in a 32×32 box, so the outer edge lands at 13 and leaves 3px of padding
  stroke: 6,
  gap: 60, // degrees of opening, centred on 12 o'clock
  steps: 48, // sub-arcs; enough that the ramp shows no banding at 128px
};

/**
 * The tier palette read out of globals.css. Same parse as tests/helpers/contrast.mjs:
 * everything before the dark media query is `:root`, and the dark block overlays it.
 */
export function palette(css = readFileSync(CSS, 'utf8')) {
  const split = css.indexOf('@media (prefers-color-scheme: dark)');
  if (split === -1) throw new Error('no dark block in globals.css');

  const read = (text) =>
    Object.fromEntries(
      [...text.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]),
    );
  const light = read(css.slice(0, split));
  const dark = { ...light, ...read(css.slice(split)) };

  const ramp = (vars) =>
    TIERS.map((key) => {
      const hex = vars[`t-${key}`];
      if (!hex) throw new Error(`--t-${key} not found in globals.css`);
      return hex;
    });

  return {
    ramp: ramp(light),
    darkRamp: ramp(dark),
    bg: light.bg,
    darkBg: dark.bg,
    text: light.text,
    muted: light.muted,
  };
}

/** Polar → SVG, 0° at 12 o'clock, increasing clockwise. */
function point(deg, r = GEOMETRY.r) {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [16 + r * Math.cos(rad), 16 + r * Math.sin(rad)];
}

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Straight sRGB blend. The ramp's neighbours are close enough that Lab buys nothing. */
function blend(a, b, t) {
  const [ar, ag, ab] = channels(a);
  const [br, bg, bb] = channels(b);
  return (
    '#' +
    [ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t]
      .map((v) => Math.round(v).toString(16).padStart(2, '0'))
      .join('')
  );
}

/** The colour at position `u` along the ramp, u ∈ [0, 1]. */
export function rampAt(ramp, u) {
  const scaled = Math.max(0, Math.min(1, u)) * (ramp.length - 1);
  const lo = Math.min(Math.floor(scaled), ramp.length - 2);
  return blend(ramp[lo], ramp[lo + 1], scaled - lo);
}

/** The mark's `<path>` elements, coldest first. */
export function paths(ramp) {
  const { r, stroke, gap, steps } = GEOMETRY;
  const span = 360 - gap;
  const step = span / steps;
  const out = [];
  for (let i = 0; i < steps; i++) {
    // Counter-clockwise from the left of the gap: negative angles, sweep-flag 0.
    const from = -gap / 2 - i * step;
    // Overlap the neighbour by a hair — adjacent butt caps otherwise leave a
    // hairline of background showing between segments at small sizes.
    const to = from - step - (i < steps - 1 ? 0.5 : 0);
    const [x0, y0] = point(from);
    const [x1, y1] = point(to);
    const cap = i === 0 || i === steps - 1 ? 'round' : 'butt';
    // Sampled at the segment's start, not its midpoint, so the two free ends carry the
    // real 얼음 and 불타는 hexes rather than colours half a step inside the ramp. The
    // mark has to be on the palette exactly, or it is only nearly the game's colours.
    out.push(
      `<path d="M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 0 0 ${x1.toFixed(2)} ${y1.toFixed(
        2,
      )}" stroke="${rampAt(ramp, i / (steps - 1))}" stroke-linecap="${cap}"/>`,
    );
  }
  return out;
}

/** The mark as a standalone SVG. `fill`/`stroke-width` are hoisted to the root. */
export function mark(ramp, { size, label } = {}) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg"` +
    (size ? ` width="${size}" height="${size}"` : '') +
    ` viewBox="0 0 32 32" fill="none" stroke-width="${GEOMETRY.stroke}"` +
    (label ? ` role="img" aria-label="${label}"` : ' aria-hidden="true"') +
    `>${paths(ramp).join('')}</svg>`
  );
}

/** Mark plus wordmark. Not used by the app — for a README, a slide, a favicon farm. */
function lockup({ ramp, text }) {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="196" height="48" viewBox="0 0 196 48" role="img" aria-label="Ondo">',
    `<g fill="none" stroke-width="${GEOMETRY.stroke}" transform="translate(5 8)">`,
    paths(ramp).join(''),
    '</g>',
    `<text x="47" y="32" fill="${text}" font-family="-apple-system,BlinkMacSystemFont,'Pretendard',system-ui,sans-serif" font-size="27" font-weight="650" letter-spacing="-0.4">Ondo</text>`,
    '</svg>',
  ].join('');
}

// ── raster ──────────────────────────────────────────────────────────────────
async function shoot(browser, { html, width, height, out, background }) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page.setContent(
    `<!doctype html><meta charset="utf-8"><style>
       html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;
         background:${background};
         font-family:-apple-system,BlinkMacSystemFont,'Pretendard','Apple SD Gothic Neo',system-ui,sans-serif;
         -webkit-font-smoothing:antialiased}
     </style><body>${html}`,
    { waitUntil: 'load' },
  );
  await page.screenshot({ path: out, type: 'png' });
  await page.close();
  console.log(`  ${path.relative(ROOT, out)}  ${width}×${height}`);
}

// ── main ────────────────────────────────────────────────────────────────────
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const p = palette();
  console.log('tier ramp:', p.ramp.join(' '));

  const write = (rel, body) => {
    writeFileSync(path.join(ROOT, rel), `${body}\n`);
    console.log(`  ${rel}`);
  };

  write('app/icon.svg', mark(p.ramp, { size: 32, label: 'Ondo' }));
  write('public/logo.svg', mark(p.ramp, { size: 32, label: 'Ondo' }));
  write('public/logo-lockup.svg', lockup(p));

  const browser = await chromium.launch();
  try {
    // Touch icons are composited onto an opaque tile and Safari ignores SVG, so this
    // one is baked on the page background rather than left transparent.
    await shoot(browser, {
      html: `<div style="width:180px;height:180px;display:grid;place-items:center">${mark(p.ramp, {
        size: 128,
      })}</div>`,
      width: 180,
      height: 180,
      background: p.bg,
      out: path.join(ROOT, 'app/apple-icon.png'),
    });

    // A link preview is read on someone else's timeline, so it carries the wordmark
    // and one line of what the game is — a bare ring tells a stranger nothing.
    await shoot(browser, {
      html: `
        <div style="width:1200px;height:630px;display:flex;flex-direction:column;
                    justify-content:center;gap:28px;padding:0 96px;color:${p.text}">
          <div style="display:flex;align-items:center;gap:28px">
            ${mark(p.ramp, { size: 112 })}
            <div style="font-size:104px;font-weight:650;letter-spacing:-3px;line-height:1">Ondo</div>
          </div>
          <div style="font-size:40px;color:${p.muted};line-height:1.35">
            숨겨진 단어를 뜻의 거리로 찾아가는<br>하루 한 번 단어 게임
          </div>
          <div style="display:flex;gap:10px;margin-top:8px">
            ${p.ramp
              .map(
                (c, i) =>
                  `<span style="width:${70 + i * 26}px;height:14px;border-radius:7px;background:${c}"></span>`,
              )
              .join('')}
          </div>
        </div>`,
      width: 1200,
      height: 630,
      background: p.bg,
      out: path.join(ROOT, 'app/opengraph-image.png'),
    });
  } finally {
    await browser.close();
  }
}
