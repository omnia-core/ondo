// Server-side puzzle resolution. Never import this from a client component —
// it holds the answers.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadVectors } from './vectors.mjs';
import { parseAnswerFile } from './answers.mjs';

const DATA_DIR = path.join(process.cwd(), 'data');
const DAY_MS = 86400000;
const KST_OFFSET_MS = 9 * 3600 * 1000; // Korea has no DST, so a fixed offset is exact.

// Puzzle #1. Changing this renumbers every puzzle, so treat it as immutable
// once you have published.
//
// Must go through kstDay() rather than dividing by DAY_MS directly: the launch
// instant is 15:00 UTC on 2025-12-31, so a bare division lands on the previous
// UTC day and every puzzle number comes out one too high.
const LAUNCH_KST_DAY = kstDay(Date.parse('2026-01-01T00:00:00+09:00'));

// How deep the rank ladder goes. Beyond this a guess gets a similarity but no
// rank, which is the signal that you are still cold.
export const LADDER_SIZE = 1000;

// Module scope, so a warm lambda pays the 46MB read (62ms) and the ladder build
// (131ms) once, not per guess. That ~195ms is the whole runtime cost of the 2x
// vocabulary, and all of it is cold-start cost: scoring a guess on a warm lambda is
// two Map lookups and one 300-element dot product, which the vocabulary size does
// not touch. The 158k-row scan is in getPuzzle() below, behind ladderCache.
let vectorsCache = null;
let scheduleCache = null;
let noRevealCache = null;
const ladderCache = new Map();

function vectors() {
  if (!vectorsCache) vectorsCache = loadVectors(DATA_DIR);
  return vectorsCache;
}

/**
 * The rows that are guessable but may never be a neighbour, as vocabulary indices.
 *
 * data/no-reveal.txt holds the argument; the short version is that 다시, 만약 and 우리
 * are ordinary words a player types and useless words to be shown as an example of
 * closeness, and until this existed the vocabulary had one switch for both questions
 * and answered the first one wrong. Resolved from words rather than stored as indices,
 * unlike the per-answer `excl` on the schedule: a vocabulary rebuild renumbers every
 * row, and a curated file of 60 words should not need regenerating when it does.
 *
 * A word in the file with no row is skipped rather than thrown on — the build reports
 * it (`no vector, so still revealable`), which is the right place to notice.
 */
function noRevealRows() {
  if (!noRevealCache) {
    const V = vectors();
    noRevealCache = new Set();
    const text = readFileSync(path.join(DATA_DIR, 'no-reveal.txt'), 'utf8');
    for (const word of parseAnswerFile(text)) {
      const row = V.index.get(word);
      if (row !== undefined) noRevealCache.add(row);
    }
  }
  return noRevealCache;
}

/**
 * How many words are guessable. Goes through vectors() rather than reading the
 * file, so it shares the one cached 46MB table instead of loading a second copy.
 */
export function vocabSize() {
  return vectors().words.length;
}

function schedule() {
  if (!scheduleCache) {
    scheduleCache = JSON.parse(readFileSync(path.join(DATA_DIR, 'schedule.json'), 'utf8'));
  }
  return scheduleCache;
}

/** Days elapsed in the KST calendar, so rollover happens at midnight Seoul time. */
function kstDay(nowMs) {
  return Math.floor((nowMs + KST_OFFSET_MS) / DAY_MS);
}

/**
 * 1-based puzzle number for a given instant.
 *
 * ONDO_PUZZLE pins the puzzle to a fixed number so you can test a specific day
 * (or replay one whose answer you already know) without waiting for rollover.
 * Ignored in production so it can never be used to farm answers on the live site.
 */
export function puzzleNumberAt(nowMs = Date.now()) {
  if (process.env.ONDO_PUZZLE && process.env.NODE_ENV !== 'production') {
    const pinned = Number.parseInt(process.env.ONDO_PUZZLE, 10);
    if (Number.isFinite(pinned) && pinned > 0) return pinned;
  }
  return kstDay(nowMs) - LAUNCH_KST_DAY + 1;
}

/** Milliseconds until the next KST midnight — drives the countdown. */
export function msUntilRollover(nowMs = Date.now()) {
  const shifted = nowMs + KST_OFFSET_MS;
  return DAY_MS - (shifted % DAY_MS);
}

/**
 * The puzzle for a given number, with its precomputed rank ladder.
 * The answer pool cycles once exhausted, so the game never runs dry.
 */
export function getPuzzle(puzzleNumber) {
  const cached = ladderCache.get(puzzleNumber);
  if (cached) return cached;

  const { answers } = schedule();
  const V = vectors();

  // Guard against a negative modulo for dates before launch.
  const slot = ((puzzleNumber - 1) % answers.length + answers.length) % answers.length;
  const entry = answers[slot];

  // One scan, three products: the ladder, the ceiling, and the two cold
  // breakpoints below. Never call V.nearest() as well — that would pay for 24M
  // multiply-adds twice per puzzle for numbers this sort already holds.
  const { order, sims } = V.ranking(entry.index);

  // Two sets of rows are scored but never shown as neighbours, and they are excluded
  // by the same branch below because the player-visible behaviour is identical.
  //
  // Per answer: the answer's own forms (고양이들 on 고양이's day, 지구의 on 지구's) are the
  // answer with a bound morpheme on the end, not neighbours of it, and they were leading
  // the reveal list. Which rows those are is decided at build time by Kiwi — see
  // lib/morph.mjs — and recorded on the schedule entry, because the rule needs a
  // morphological analyser and the server may not depend on one.
  //
  // Every day: the words in data/no-reveal.txt. 다시 and 매우 are guessable because
  // refusing an ordinary word is the worst thing this game says, and unshowable because
  // an adverb of degree in the 🌋 불타는 band describes nothing.
  const excluded = entry.excl ? new Set(entry.excl) : null;
  const neverNear = noRevealRows();

  const rankByWord = new Map();
  const near = [];
  for (let r = 0; near.length < LADDER_SIZE && r < order.length; r++) {
    const row = order[r];
    const word = V.words[row];
    if (excluded?.has(row) || neverNear.has(row)) {
      // Kept out of `near` — so out of the reveal list, and out of the rank a real
      // neighbour would otherwise be pushed off — but still mapped, to the rank the
      // next surviving word takes. A player who guesses 고양이들 has genuinely found
      // something 74% similar and must be told so: dropping it from this map instead
      // would send it down tierFor()'s cold path and report 미지근, which is a lie in
      // the one direction this game cannot afford. The cost is a shared rank number
      // on the board, visible only to a player who guessed the plural.
      //
      // Floored at 2, which is the one place the shared rank is not good enough. On
      // 지구's day 지구의 sits at raw rank 1, so it took `1위` and so did the real
      // nearest word — the player reached the top of the ladder twice and won neither
      // time. `1위` now belongs to a word that is genuinely the closest, plus the
      // answer itself (scoreGuess gives a correct guess a synthetic rank 1). The cost
      // is that an excluded rank-1 form reads one place lower than it truly is, which
      // is a smaller lie than a `1위` that means nothing. `ceiling` below is unaffected
      // — it reads `order`, not this map.
      rankByWord.set(word, Math.max(2, near.length + 1));
      continue;
    }
    near.push({ word, similarity: sims[row] });
    rankByWord.set(word, near.length);
  }

  const puzzle = {
    number: puzzleNumber,
    answer: entry.word,
    answerIndex: entry.index,
    rankByWord,
    // The day's closest neighbour. Sent to the client to scale the progress bar,
    // which reveals nothing useful about the answer itself. Read off `order` rather
    // than `near` so that it stays the true maximum: when an excluded row above is at
    // raw rank 1 (지구의 on 지구's day, or any no-reveal word on any day), scaling by
    // `near[0]` would draw a guess of that word past the end of the bar.
    ceiling: sims[order[0]],
    // The day's own similarity at each cold boundary rank — how tierFor() places
    // a guess that fell outside the ladder. Never sent to the client: two
    // similarities from the answer's own neighbourhood are a fingerprint of it.
    // Read off `order`, so the boundary is a rank by construction and cannot
    // drift the way a fraction of `ceiling` does.
    coldBreaks: coldBreaksFrom(order, sims),
    top10: near.slice(0, 10).map((n) => ({ word: n.word, similarity: n.similarity })),
  };
  // One entry is enough in practice; the cap just stops a lambda that survives
  // a rollover from growing without bound.
  if (ladderCache.size > 4) ladderCache.clear();
  ladderCache.set(puzzleNumber, puzzle);
  return puzzle;
}

/**
 * The answer's nearest words, closest first, in the percent scale the client
 * already draws.
 *
 * Shared by /api/reveal and the solving branch of /api/guess so the two cannot
 * round differently. These ten words are a description of the answer, so a route
 * may only send them on a response that ends the puzzle.
 */
export function neighbours(puzzle) {
  return puzzle.top10.map((n) => ({
    word: n.word,
    similarity: Math.round(n.similarity * 10000) / 100,
  }));
}

// Tiers are ladder-relative rather than absolute, because the similarity range
// differs per answer (겨울 peaks at 0.77, 지우개 at 0.38). Ranking against the
// day's own neighbours self-normalises and keeps the temperature honest.
// Exported for tierScale() below, which is what the client's help text draws. The
// order here is coldest-first and tierForRank() depends on it, so index into this
// from the outside at your peril — go through tierScale().
export const TIERS = [
  { key: 'frozen', label: '얼음', emoji: '🧊' },
  { key: 'cold', label: '차가움', emoji: '❄️' },
  { key: 'tepid', label: '미지근', emoji: '💧' },
  { key: 'warm', label: '따뜻함', emoji: '🌤️' },
  { key: 'hot', label: '뜨거움', emoji: '🔥' },
  { key: 'blazing', label: '불타는', emoji: '🌋' },
];

// The last rank in each band, hottest first, over the whole vocabulary rather
// than over the 1000-word ladder: 불타는 is the answer's 10 nearest words, 뜨거움
// the next 90, 따뜻함 the rest of the ladder, then 미지근 to 24,000, 차가움 to
// 70,000, and 얼음 is everything else — which is where most guesses start.
//
// Spreading four of six tiers over the top 1000 (1.25% of the vocabulary) was the
// bug: below the ladder there is no rank column and no other reading, so the tier
// is the *only* signal there, and it did not move. Above the ladder the numeric
// rank already gives exact resolution, so the tier does not have to carry the
// endgame.
//
// Three properties follow from these being contiguous rank bands over the whole
// vocabulary, which is why the shape matters more than the numbers:
//   * every tier is reachable on every answer — a band is a non-empty rank
//     interval, so no day's similarity distribution can empty one. The old cold
//     cut, `similarity >= ceiling * 0.5`, was a raw threshold in rank costume: it
//     landed on rank 49 for one answer and rank 8,743 for another, and on 19 of 51
//     sampled answers it sat past #1000 with nothing between, so ❄️ 차가움 could
//     not occur at all;
//   * a strictly closer guess never shows a colder tier;
//   * the 따뜻함 boundary IS LADDER_SIZE, so "a rank appears" and "the temperature
//     reaches 따뜻함" are one event — which is what the footer now promises.
//
// The two cold numbers are fractions of the pool, not absolute ranks, and that is
// the thing to preserve when the pool changes. At 80,001 words they were 10,000 and
// 30,000 — 12.5% and 37.5% of the vocabulary, leaving 얼음 the remaining 62.5%. At
// 158,228 they became 20,000 and 60,000, the same fractions rounded to numbers a
// footer can say out loud. The pool is 200,568 now, so 12.5% and 37.5% are 25,071
// and 75,213, rounded here to 2만5천 and 7만5천 — 12.5% and 37.4%.
//
// Holding the old absolutes through an expansion would have shrunk 미지근 and 차가움
// to 6.3% and 19.0% and handed 얼음 81% of the pool. That is not a smaller number on
// a page: the same guess that read 미지근 before would now read 얼음, so a player who
// had seen the old game would have experienced the larger vocabulary as the
// temperature going dead, which is the opposite of what it is for. Rescaling with
// the pool is therefore maintenance, not tuning, and it is not optional — the
// 171,087 → 188,772 build shipped before this line was updated and the pool-wide
// sweep in tests/lib.puzzle.test.mjs caught it: one answer's 미지근 band had been
// pushed above the bottom half of its own range, so a guess there read 얼음.
//
// The floor under 미지근 is what the old note recorded: 10,000 was the round number
// above a worst case at rank 8,743, below which roughly 20 answers had a dead band.
// Scaled by the same ratio that worst case is ~20,300, so these clear it with room;
// all 557 answers reach three tiers in the cold half at 24,000/70,000 and at
// 25,000/75,000 alike, and the pair below is the one that holds the fractions.
export const TIER_MAX_RANK = [10, 100, LADDER_SIZE, 25000, 75000];

/**
 * The whole scale as the help text draws it: hottest first, each tier paired with
 * the last rank inside it. 얼음 has no upper bound, so its `maxRank` is null.
 *
 * The pairing happens here rather than in the client because the two arrays run in
 * opposite directions — TIERS is coldest-first, TIER_MAX_RANK hottest-first — and a
 * footer that indexed both by hand (it did: `tierBounds[4]` next to a hard-coded
 * 차가움) is one reordering away from labelling 불타는 with 얼음's boundary and still
 * looking entirely plausible on the page.
 *
 * Safe to send to the client: six labels and five global constants, identical for
 * every puzzle and every player, so nothing here is about the day's answer.
 */
export function tierScale() {
  return [...TIERS].reverse().map((tier, i) => ({ ...tier, maxRank: TIER_MAX_RANK[i] ?? null }));
}

// The two boundaries that fall below the ladder, so they cannot be looked up in
// rankByWord and are carried as per-puzzle similarities instead.
export const COLD_BREAK_RANKS = [TIER_MAX_RANK[3], TIER_MAX_RANK[4]];

/**
 * The day's similarity at each cold boundary rank, given a descending ranking of
 * the vocabulary. `Math.min` only matters for a trimmed data set: a vocabulary
 * smaller than the last boundary degrades to "the coldest word there is" rather
 * than to undefined.
 *
 * Split out of getPuzzle() so the pool-wide sweep in the tests can evaluate the
 * real boundaries for eighty answers without paying for a second 158k scan each.
 */
export function coldBreaksFrom(order, sims) {
  return COLD_BREAK_RANKS.map((r) => sims[order[Math.min(r, order.length) - 1]]);
}

/** The tier for a 1-based rank anywhere in the vocabulary. */
function tierForRank(rank) {
  for (let i = 0; i < TIER_MAX_RANK.length; i++) {
    if (rank <= TIER_MAX_RANK[i]) return TIERS[TIERS.length - 1 - i];
  }
  return TIERS[0];
}

/**
 * The temperature for one scored guess.
 *
 * `rank` is null for anything outside the ladder, which is most guesses, and
 * `coldBreaks` — the day's own similarity at COLD_BREAK_RANKS, from getPuzzle() —
 * is what places those. `similarity >= coldBreaks[0]` is exactly
 * `rank <= 10000`, so this is still one rank scale end to end; it just avoids
 * holding 80,000 ranks per puzzle in memory to say so.
 *
 * The two branches cannot disagree: an unranked guess scores below the ladder's
 * #1000, and both breakpoints sit below that, so the cold path can never reach a
 * tier the rank path owns.
 */
export function tierFor(rank, similarity, coldBreaks) {
  const effectiveRank =
    rank !== null && rank !== undefined
      ? rank
      : similarity >= coldBreaks[0]
        ? COLD_BREAK_RANKS[0]
        : similarity >= coldBreaks[1]
          ? COLD_BREAK_RANKS[1]
          : COLD_BREAK_RANKS[1] + 1;
  return tierForRank(effectiveRank);
}

/**
 * Score one guess. Returns null when the word is outside the vocabulary, which
 * the route turns into a "not in dictionary" response.
 */
export function scoreGuess(puzzle, word) {
  const V = vectors();
  const idx = V.index.get(word);
  if (idx === undefined) return null;

  if (idx === puzzle.answerIndex) {
    return { word, similarity: 100, rank: 1, tier: TIERS[5], solved: true };
  }

  const similarity = V.cosine(idx, puzzle.answerIndex);
  const rank = puzzle.rankByWord.get(word) ?? null;
  return {
    word,
    similarity: Math.round(similarity * 10000) / 100, // percent, 2dp
    rank,
    tier: tierFor(rank, similarity, puzzle.coldBreaks),
    solved: false,
  };
}
