// Validates data/answers.txt against the built vocabulary and emits the daily
// schedule as data/schedule.json.
//
// Run after editing answers.txt:  npm run data:answers
//
// Rules enforced here (rather than trusted to the hand-written file):
//   - must exist in the vector vocabulary, else it can never be guessed
//   - 2+ characters — single-syllable Korean nouns are too polysemous to make
//     a fair answer (배 = boat / stomach / pear all share one vector). They are
//     still guessable; see data/monosyllables.txt.
//   - no duplicates, so a word cannot come up twice in the rotation
//   - no answer within SPACING_WINDOW days of one it would score warm against
//
// Each entry also records `excl`: the vocabulary rows that are the answer plus a
// bound morpheme (고양이들, 지구의), which lib/puzzle.mjs keeps out of that answer's
// ladder. See lib/morph.mjs for the rule.
//
// answers.txt is the *pool*, not the play order. It is grouped by category so a
// human can maintain 550 words, and playing it in file order meant playing the
// categories in runs — see lib/order.mjs for the measurements. The play order is
// generated here by spaceAnswers(), seeded so a rebuild is reproducible.
//
// Already-published days are frozen and never move: `schedule.json` records how
// many, and `--freeze N` updates that count. Appending to answers.txt is always
// safe; new words are placed into unpublished slots only.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadVectors } from '../lib/vectors.mjs';
import { parseAnswerFile, resolveAnswers } from '../lib/answers.mjs';
import { loadMorph, selfForms } from '../lib/morph.mjs';
import { spaceAnswers, violations, wouldRewriteLiveAnswer } from '../lib/order.mjs';
import { LADDER_SIZE, puzzleNumberAt } from '../lib/puzzle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT = process.argv.includes('--audit');

// How many previous days constrain each slot. A week, because the exploit this
// prevents is a returning player opening with recent answers, and "last week's
// words are all cold" is the promise a daily player can actually check.
const SPACING_WINDOW = 7;

// Changing this reshuffles every unpublished day. It is written down rather than
// derived from a clock so that rebuilding from an unchanged answers.txt produces an
// unchanged schedule.json and the diff stays reviewable.
const SPACING_SEED = 20260901;

/** `--freeze N`: mark the first N slots published, so they can never be reordered. */
function freezeFlag() {
  const i = process.argv.indexOf('--freeze');
  if (i === -1) return null;
  const n = Number.parseInt(process.argv[i + 1], 10);
  if (!Number.isInteger(n) || n < 0) throw new Error('--freeze needs a non-negative integer');
  return n;
}

const V = loadVectors(path.join(ROOT, 'data'));
const vocab = V.words;
const index = V.index;

const answerText = await readFile(path.join(ROOT, 'data/answers.txt'), 'utf8');
const { answers: raw, dropped: shadowed } = resolveAnswers(parseAnswerFile(answerText));

const accepted = [];
const seen = new Set();
const rejected = { tooShort: [], notInVocab: [], duplicate: [] };

for (const w of raw) {
  if (w.length < 2) { rejected.tooShort.push(w); continue; }
  if (!index.has(w)) { rejected.notInVocab.push(w); continue; }
  if (seen.has(w)) { rejected.duplicate.push(w); continue; }
  seen.add(w);
  accepted.push({ word: w, index: index.get(w) });
}

// ── the answer's own forms ──────────────────────────────────────────────────
// 고양이들 was #3 on 고양이's ladder, 이웃들 #1 on 이웃's, 지구의 #1 on 지구's: 33 of the
// pool's 555 top-10 slots were filled by the answer with a bound morpheme stuck on
// the end. They are not neighbours, they are the answer, and 정답과 가까운 단어 exists
// to teach a player which *other* words were close.
//
// Resolved here rather than in lib/puzzle.mjs because the decision needs Kiwi's
// verdict (see lib/morph.mjs for which forms and why), and morph.tsv is a 100-second
// Python step that the server must never depend on. The result is 77 vocabulary rows
// across the pool, recorded per answer and reviewable in the schedule.json diff.
const morph = await loadMorph(ROOT);
let exclusions = 0;
for (const a of accepted) {
  const forms = selfForms(a.word, index, morph).map((w) => index.get(w));
  if (forms.length) {
    a.excl = forms.sort((x, y) => x - y);
    exclusions += forms.length;
  }
}

// ── play order ──────────────────────────────────────────────────────────────
// The frozen prefix comes from the schedule already on disk, not from answers.txt:
// those slots are what players have played, and the file they were generated from
// has since been reordered.
const SCHEDULE_PATH = path.join(ROOT, 'data/schedule.json');
let previous = null;
try {
  previous = JSON.parse(await readFile(SCHEDULE_PATH, 'utf8'));
} catch {
  // First run, or a deliberately deleted schedule. Nothing is published yet.
}

const frozenCount = freezeFlag() ?? previous?.frozen ?? 0;
const frozen = (previous?.answers ?? []).slice(0, frozenCount).map((a) => a.word);
if (frozen.length < frozenCount) {
  throw new Error(`asked to freeze ${frozenCount} slots but the old schedule only has ${frozen.length}`);
}

// `frozen` has to cover *today*, not just yesterday, and forgetting that is a silent
// bug rather than a crash. It happened on 2026-09-04: the rebuild for ONDO-26 ran with
// frozen at 246 while today was #247, so today's answer changed from 명절 to 할아버지
// eight hours into the day. Anyone mid-board would have had every guess rescored
// against a word they had never seen. It was only caught by reading /api/reveal on
// production, which is not a check — this is.
const today = puzzleNumberAt();
if (wouldRewriteLiveAnswer({ frozenCount, today, hasPrevious: Boolean(previous) })) {
  throw new Error(
    `frozen is ${frozenCount} but today is #${today}, so this rebuild would change an ` +
      `answer that is already live.\n\n` +
      `If #${today} still reads correctly on the deployed site, freeze up to it:\n` +
      `  npm run data:answers -- --freeze ${today}\n\n` +
      `If you have already overwritten data/schedule.json, recover the live answers ` +
      `first — POST /api/reveal on production returns today's — then put them back in ` +
      `slots ${frozenCount + 1}-${today} before freezing.`,
  );
}

const byWord = new Map(accepted.map((a) => [a.word, a]));
const missing = frozen.filter((w) => !byWord.has(w));
if (missing.length) {
  // Removing a published answer would renumber every day after it. If a word has to
  // go, the schedule has to be rebuilt from scratch with a lower freeze count, which
  // is a decision, not something this script should do silently.
  throw new Error(`published answers no longer in the pool: ${missing.join(' ')}`);
}

// The similarity at rank LADDER_SIZE for each answer — the exact bar at which the
// game starts showing a rank number. Per-word rather than one global cosine, because
// it ranges from 0.215 to 0.409 across the pool (median 0.308): a fixed threshold
// would be twice as strict for one answer as for another.
process.stderr.write(`computing spacing thresholds for ${accepted.length} answers...`);
const threshold = new Map();
for (const { word, index: idx } of accepted) {
  const sims = V.similarityToAll(idx);
  const best = new Float64Array(LADDER_SIZE).fill(-2);
  for (let r = 0; r < sims.length; r++) {
    if (r === idx) continue;
    const s = sims[r];
    if (s <= best[LADDER_SIZE - 1]) continue;
    let j = LADDER_SIZE - 1;
    while (j > 0 && best[j - 1] < s) { best[j] = best[j - 1]; j--; }
    best[j] = s;
  }
  threshold.set(word, best[LADDER_SIZE - 1]);
}
process.stderr.write('\r\x1b[K');

/**
 * True if either word lands inside the other's top LADDER_SIZE — i.e. if playing
 * them near each other would let one show up as a ranked, warm guess on the other's
 * day. Asymmetric thresholds, so it is checked both ways round.
 */
function conflicts(a, b) {
  if (a === b) return false;
  const c = V.cosine(byWord.get(a).index, byWord.get(b).index);
  return c >= threshold.get(a) || c >= threshold.get(b);
}

const frozenSet = new Set(frozen);
const pool = accepted.map((a) => a.word).filter((w) => !frozenSet.has(w));
const { order, attempts } = spaceAnswers({
  frozen,
  pool,
  conflicts,
  window: SPACING_WINDOW,
  seed: SPACING_SEED,
});

// Re-derived from the finished order rather than trusted to the placer. Only from
// the first unpublished slot: days 1-frozenCount shipped in category order and are
// full of violations that cannot be fixed without renumbering played puzzles.
const bad = violations(order, conflicts, SPACING_WINDOW, { from: frozenCount });
if (bad.length) {
  throw new Error(
    `${bad.length} spacing violations survived, e.g. ` +
      bad.slice(0, 3).map((b) => `#${b.slot} ${b.word} vs ${b.near} ${b.agoDays}d earlier`).join('; '),
  );
}

const scheduled = order.map((w) => byWord.get(w));

await writeFile(
  SCHEDULE_PATH,
  JSON.stringify({ epoch: '2026-01-01', frozen: frozenCount, answers: scheduled }, null, 0),
);

console.log(`accepted   ${accepted.length} answers  (~${(accepted.length / 365).toFixed(1)} years of daily puzzles)`);
// getPuzzle() cycles the pool once it runs out, so the day after the last slot replays
// #1 — an answer every launch-week player has already solved. Not a test: the suite
// deliberately does not read the wall clock (see data.test.mjs on `frozen`), so this
// line is where the deadline gets seen, every time the pool is touched.
const lastDay = new Date(Date.UTC(2026, 0, scheduled.length)).toISOString().slice(0, 10);
const daysLeft = scheduled.length - today;
console.log(`runway     last new answer #${scheduled.length} on ${lastDay}, ${daysLeft} days from today` +
  (daysLeft < 180 ? '  ⚠ append answers before the pool starts repeating' : ''));
console.log(`ordered    ${pool.length} unpublished slots from #${frozenCount + 1}, ` +
  `${SPACING_WINDOW}-day spacing, ${attempts} attempt(s)`);
if (frozenCount) console.log(`frozen     #1-#${frozenCount} (already published, untouched)`);
console.log(`self-forms ${exclusions} rows kept off their own answer's ladder ` +
  `(${accepted.filter((a) => a.excl).length} answers)`);

// The number the reordering exists to move. Printed for both halves so a rebuild
// shows at a glance that the new region is spaced and the old one still is not.
const adjacentMean = (from, to) => {
  let tot = 0;
  for (let i = Math.max(from, 1); i < to; i++) {
    tot += V.cosine(scheduled[i].index, scheduled[i - 1].index);
  }
  return tot / (to - Math.max(from, 1));
};
if (frozenCount > 1) {
  console.log(`           adjacent similarity #1-#${frozenCount}: ${adjacentMean(0, frozenCount).toFixed(3)} (published, unfixable)`);
}
console.log(`           adjacent similarity #${frozenCount + 1}+: ${adjacentMean(frozenCount, scheduled.length).toFixed(3)}`);
if (shadowed.length) {
  console.log(`shadowed   ${shadowed.length} (contain another answer): ` +
    shadowed.map((d) => `${d.dropped}<-${d.because}`).join(' '));
}
for (const [reason, list] of Object.entries(rejected)) {
  if (list.length) console.log(`rejected   ${reason} (${list.length}): ${list.join(' ')}`);
}

// ── quality audit (--audit) ─────────────────────────────────────────────────
// Eyeballing 500+ answers is impractical, so gate on the shape of the
// similarity gradient instead. The failure modes that ruin a puzzle:
//
//   isolated  top1 < 0.35   the word sits alone in vector space, usually because
//                           it is rare or its senses split (가지 = eggplant /
//                           branch / "kinds"). Players get no warm signal.
//   trivial   top1 > 0.78   a near-synonym hands the answer over in one guess.
//   flat      top1-top100 < 0.08   no gradient to climb, so guessing feels random.
//
// These are advisory. tests/data.test.mjs enforces the harder floor (top1 >= 0.25,
// gap >= 0.03) below which a puzzle is actually broken rather than just awkward.
if (AUDIT) {
  console.log(`\nauditing ${accepted.length} answers...`);
  const flagged = [];
  for (const a of accepted) {
    const near = V.nearest(a.index, 100);
    const top1 = near[0].similarity;
    const top100 = near[99].similarity;
    const reasons = [];
    // Calibrated against this dump: Korean FastText tops out lower than the
    // English vectors Semantle uses, and plenty of perfectly good specific
    // nouns (지우개, 주사위) peak around 0.38. Flagging at 0.40 was mostly
    // false positives, so the bar is 0.35.
    if (top1 < 0.35) reasons.push('isolated');
    if (top1 > 0.78) reasons.push('trivial');
    if (top1 - top100 < 0.08) reasons.push('flat');
    if (reasons.length) {
      flagged.push({ word: a.word, top1, top100, reasons, top5: near.slice(0, 5).map((n) => n.word) });
    }
  }
  flagged.sort((x, y) => x.top1 - y.top1);
  console.log(`flagged ${flagged.length} / ${accepted.length} for review:\n`);
  for (const f of flagged) {
    console.log(
      `  ${f.word.padEnd(7)} ${f.reasons.join('+').padEnd(15)} ` +
        `top1=${(f.top1 * 100).toFixed(1)} top100=${(f.top100 * 100).toFixed(1)}  ${f.top5.join(' ')}`,
    );
  }
}
