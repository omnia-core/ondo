// WCAG contrast, computed from app/globals.css rather than from a copy of the
// palette. A test that hard-codes the hex values it checks passes forever after
// someone edits the stylesheet, which is the one thing it exists to catch.
//
// Only what these tests need: 6-digit hex, and the two variable blocks the file
// actually has. Deliberately not a CSS parser — if globals.css grows a third
// scheme or starts computing colours with color-mix(), readVariables() should be
// taught about it rather than silently returning the wrong map.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CSS_PATH = path.join(root, 'app', 'globals.css');

/** `#rrggbb` → `[r, g, b]`, 0-255. Throws rather than guess. */
export function parseHex(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) throw new Error(`not a 6-digit hex colour: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** Relative luminance, WCAG 2.1 §relativeluminancedef. */
export function luminance(hex) {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contrast ratio between two colours, 1..21. Order-independent. */
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Rounded the way the card and the CSS comment quote it. */
export function ratio(a, b) {
  return Math.round(contrast(a, b) * 100) / 100;
}

/**
 * The custom properties in globals.css, per colour scheme.
 *
 * `light` is the `:root` block; `dark` is that block overlaid with the one
 * inside `@media (prefers-color-scheme: dark)`, which is how the cascade
 * resolves it in a dark-scheme browser. A variable declared only in `:root`
 * therefore appears in both, which is correct — that is what the page renders.
 */
export function readVariables(file = CSS_PATH) {
  // Comments are stripped first, and that is not cosmetic: the palette documents
  // itself in ratio tables that name variables, so `as --bg / --panel / --row-new:`
  // in a comment reads as a declaration of --row-new to a regex and swallows every
  // real declaration up to the next semicolon. Cost us --muted and --faint once.
  const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ');

  const darkAt = css.indexOf('@media (prefers-color-scheme: dark)');
  if (darkAt === -1) throw new Error('globals.css: no dark-scheme block found');

  const declarations = (text) => {
    const out = {};
    for (const [, name, value] of text.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) {
      out[name] = value.trim();
    }
    return out;
  };

  const light = declarations(css.slice(0, darkAt));
  const dark = { ...light, ...declarations(css.slice(darkAt)) };
  if (!light['--bg'] || !dark['--bg']) throw new Error('globals.css: --bg missing');
  return { light, dark };
}

/** The six tier colours, coldest first — the order the ramp has to read in. */
export const TIERS = ['frozen', 'cold', 'tepid', 'warm', 'hot', 'blazing'];

/**
 * Backgrounds text is drawn on: the page, a panel, and the newest row.
 *
 * --panel joined the list in ONDO-23. Its absence is how --muted shipped at 3.35:1
 * through a suite that already had a contrast test — the numbers on 정답과 가까운
 * 단어 are drawn on --panel and nothing was checking that pair. If a new surface
 * colour ever carries text, it belongs here on the same day.
 */
export const TEXT_BACKDROPS = ['--bg', '--panel', '--row-new'];

/**
 * The greys the page's own copy is set in, darkest first — the order the hierarchy
 * has to read in. Every one of them is text, including --faint: it sets the empty
 * board's 아무 단어나 입력해 보세요. and the `—` in the rank column, so none of them
 * can take WCAG's 3:1 non-text allowance.
 */
export const TEXT_TIERS = ['--text', '--muted', '--faint'];

/** WCAG AA: 4.5:1 for body text, 3:1 for non-text (the bar fill). */
export const TEXT_MIN = 4.5;
export const NON_TEXT_MIN = 3;
