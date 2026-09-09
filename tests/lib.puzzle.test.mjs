// Puzzle resolution: KST rollover arithmetic, the rank ladder, temperature
// tiers, and guess scoring.
//
// The date maths is the part most likely to break silently — an off-by-one in
// the KST offset means everyone in Korea gets a new word at 3pm — so the
// boundaries are tested to the millisecond.

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  puzzleNumberAt,
  msUntilRollover,
  getPuzzle,
  tierFor,
  scoreGuess,
  coldBreaksFrom,
  LADDER_SIZE,
  TIER_MAX_RANK,
  COLD_BREAK_RANKS,
} from '../lib/puzzle.mjs';
import { loadVectors } from '../lib/vectors.mjs';
import { ROOT, TEST_PUZZLE } from './helpers/server.mjs';

const DAY_MS = 86400000;
const schedule = JSON.parse(readFileSync(path.join(ROOT, 'data/schedule.json'), 'utf8'));

// Lazily loaded, and only by the tests that read ranks directly off the table —
// the rest go through getPuzzle(), which keeps its own copy.
let vectorsCache = null;
const vectors = () => (vectorsCache ??= loadVectors(path.join(ROOT, 'data')));

describe('puzzleNumberAt', () => {
  test('the launch instant is puzzle #1', () => {
    assert.equal(puzzleNumberAt(Date.parse('2026-01-01T00:00:00+09:00')), 1);
  });

  test('stays on #1 for the whole first KST day', () => {
    assert.equal(puzzleNumberAt(Date.parse('2026-01-01T12:00:00+09:00')), 1);
    assert.equal(puzzleNumberAt(Date.parse('2026-01-01T23:59:59.999+09:00')), 1);
  });

  test('rolls to #2 exactly at the next KST midnight', () => {
    const midnight = Date.parse('2026-01-02T00:00:00+09:00');
    assert.equal(puzzleNumberAt(midnight - 1), 1);
    assert.equal(puzzleNumberAt(midnight), 2);
  });

  test('rolls over at 15:00 UTC, not at UTC midnight', () => {
    // The bug this catches: using UTC days would roll the puzzle over in the
    // middle of the Korean morning.
    assert.equal(puzzleNumberAt(Date.parse('2026-03-10T14:59:59Z')), puzzleNumberAt(Date.parse('2026-03-10T00:00:00Z')));
    assert.notEqual(puzzleNumberAt(Date.parse('2026-03-10T15:00:00Z')), puzzleNumberAt(Date.parse('2026-03-10T14:59:59Z')));
  });

  test('counts days linearly', () => {
    const day100 = Date.parse('2026-01-01T00:00:00+09:00') + 99 * DAY_MS;
    assert.equal(puzzleNumberAt(day100), 100);
  });

  test('does not observe DST — Korea has none', () => {
    // Same wall-clock time either side of the northern-hemisphere DST switch
    // must be exactly 1 day apart.
    const a = puzzleNumberAt(Date.parse('2026-03-07T09:00:00+09:00'));
    const b = puzzleNumberAt(Date.parse('2026-03-08T09:00:00+09:00'));
    assert.equal(b - a, 1);
  });

  test('is monotonic and never skips a day across a long span', () => {
    let prev = puzzleNumberAt(Date.parse('2026-01-01T00:00:00+09:00'));
    for (let d = 1; d <= 400; d++) {
      const n = puzzleNumberAt(Date.parse('2026-01-01T05:30:00+09:00') + d * DAY_MS);
      assert.equal(n, prev + 1, `day ${d}`);
      prev = n;
    }
  });
});

describe('ONDO_PUZZLE override', () => {
  test('pins the puzzle number outside production', () => {
    const prev = process.env.ONDO_PUZZLE;
    process.env.ONDO_PUZZLE = '42';
    try {
      assert.equal(puzzleNumberAt(), 42);
      assert.equal(puzzleNumberAt(Date.parse('2026-01-01T00:00:00+09:00')), 42);
    } finally {
      if (prev === undefined) delete process.env.ONDO_PUZZLE;
      else process.env.ONDO_PUZZLE = prev;
    }
  });

  test('is ignored in production, so it can never farm answers on the live site', () => {
    const prevPuzzle = process.env.ONDO_PUZZLE;
    const prevEnv = process.env.NODE_ENV;
    process.env.ONDO_PUZZLE = '42';
    process.env.NODE_ENV = 'production';
    try {
      assert.equal(puzzleNumberAt(Date.parse('2026-01-01T00:00:00+09:00')), 1);
    } finally {
      if (prevPuzzle === undefined) delete process.env.ONDO_PUZZLE;
      else process.env.ONDO_PUZZLE = prevPuzzle;
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  test('a non-numeric or non-positive value falls through to the date', () => {
    const prev = process.env.ONDO_PUZZLE;
    try {
      for (const bad of ['abc', '0', '-5', '']) {
        process.env.ONDO_PUZZLE = bad;
        assert.equal(puzzleNumberAt(Date.parse('2026-01-01T00:00:00+09:00')), 1, bad);
      }
    } finally {
      if (prev === undefined) delete process.env.ONDO_PUZZLE;
      else process.env.ONDO_PUZZLE = prev;
    }
  });
});

describe('msUntilRollover', () => {
  test('is a full day at KST midnight', () => {
    assert.equal(msUntilRollover(Date.parse('2026-05-05T00:00:00+09:00')), DAY_MS);
  });

  test('is 1ms just before midnight', () => {
    assert.equal(msUntilRollover(Date.parse('2026-05-06T00:00:00+09:00') - 1), 1);
  });

  test('is half a day at KST noon', () => {
    assert.equal(msUntilRollover(Date.parse('2026-05-05T12:00:00+09:00')), DAY_MS / 2);
  });

  test('always lands in (0, DAY_MS]', () => {
    for (let h = 0; h < 24; h++) {
      const ms = msUntilRollover(Date.parse(`2026-05-05T${String(h).padStart(2, '0')}:17:03+09:00`));
      assert.ok(ms > 0 && ms <= DAY_MS, `hour ${h}: ${ms}`);
    }
  });
});

describe('getPuzzle', () => {
  let puzzle;
  // An independent ranking of the same answer, so the ladder and the cold
  // breakpoints can be checked against the table rather than against themselves.
  let ranking;
  // The rows the day's ladder is actually built from: `ranking.order` minus *both*
  // sets getPuzzle() skips — the answer's own forms, which the schedule entry names,
  // and the global data/no-reveal.txt rows. Missing the second set was a latent bug
  // in this test: ONDO-29 added the global set and this only kept passing because no
  // no-reveal word happened to land inside puzzle 500's top 1000. ONDO-30 added
  // enough of them that two did, and the failure read as an off-by-one in the code.
  let survivors;
  before(() => {
    puzzle = getPuzzle(TEST_PUZZLE);
    ranking = vectors().ranking(puzzle.answerIndex);
    const entry = schedule.answers[(TEST_PUZZLE - 1) % schedule.answers.length];
    const excl = new Set(entry.excl ?? []);
    const neverNear = new Set(
      readFileSync(path.join(ROOT, 'data/no-reveal.txt'), 'utf8')
        .split('\n')
        .map((l) => l.replace(/#.*/, '').trim())
        .filter(Boolean)
        .map((w) => vectors().index.get(w)),
    );
    survivors = [...ranking.order].filter((row) => !excl.has(row) && !neverNear.has(row));
  });

  test('resolves an answer from the schedule', () => {
    assert.equal(typeof puzzle.answer, 'string');
    assert.ok(puzzle.answer.length >= 2);
    assert.equal(puzzle.number, TEST_PUZZLE);
  });

  test('builds a ladder of exactly LADDER_SIZE ranks', () => {
    // Distinct ranks, not map entries: an excluded form inside the ladder shares
    // the rank of the word below it, so the map can hold a few more keys than
    // there are ranks. See getPuzzle().
    assert.equal(new Set(puzzle.rankByWord.values()).size, LADDER_SIZE);
  });

  test('the answer is not in its own ladder', () => {
    assert.ok(!puzzle.rankByWord.has(puzzle.answer));
  });

  test('ranks are 1..LADDER_SIZE with no gaps', () => {
    const ranks = [...puzzle.rankByWord.values()].sort((a, b) => a - b);
    assert.equal(ranks[0], 1);
    assert.equal(ranks[ranks.length - 1], LADDER_SIZE);
    assert.equal(new Set(ranks).size, LADDER_SIZE);
  });

  test('ceiling is the day’s highest similarity, ladder or not', () => {
    // Not top10[0]: when the answer's own form is the nearest row (이웃들 on 이웃's
    // day) it is kept out of the reveal list but a player can still guess it, and
    // the progress bar it scales has to reach 100% rather than overflow.
    assert.ok(puzzle.ceiling > 0 && puzzle.ceiling < 1);
    assert.equal(puzzle.top10.length, 10);
    assert.equal(puzzle.ceiling, ranking.sims[ranking.order[0]]);
    assert.ok(puzzle.top10[0].similarity <= puzzle.ceiling);
  });

  test('top10 is the head of the ladder', () => {
    for (let i = 0; i < 10; i++) {
      assert.equal(puzzle.rankByWord.get(puzzle.top10[i].word), i + 1);
    }
  });

  test('coldBreaks are the similarity at the two cold boundary ranks', () => {
    // Checked against the table itself: this is what makes the cold end of the
    // scale a rank comparison rather than a fraction of the ceiling (inv 13).
    // `similarity >= coldBreaks[0]` has to mean exactly `rank <= 10000` on every
    // answer, which `ceiling * 0.5` did not — it landed anywhere from rank 49 to
    // rank 8,743 depending on the day.
    const { order, sims } = ranking;
    assert.equal(puzzle.coldBreaks.length, 2);
    COLD_BREAK_RANKS.forEach((rank, i) => {
      assert.equal(puzzle.coldBreaks[i], sims[order[rank - 1]], `rank ${rank}`);
    });
  });

  test('coldBreaks sit below the ladder floor, in descending order', () => {
    // The seam the two halves of tierFor() meet at: an unranked guess scores
    // below the ladder's #1000, so the cold path can never reach a tier the rank
    // path owns. Descending order is what leaves both cold bands non-empty.
    const { order, sims } = ranking;
    assert.ok(puzzle.coldBreaks[0] < sims[order[LADDER_SIZE - 1]]);
    assert.ok(puzzle.coldBreaks[1] < puzzle.coldBreaks[0]);
  });

  test('the ladder agrees with the ranking it was built from', () => {
    // getPuzzle() now derives the ladder, the ceiling and the breakpoints from a
    // single sorted scan (inv 17: one scan per puzzle, none per guess). This is
    // what catches an off-by-one in that refactor.
    assert.equal(puzzle.ceiling, ranking.sims[ranking.order[0]]);
    for (const rank of [1, 2, 500, LADDER_SIZE]) {
      const word = vectors().words[survivors[rank - 1]];
      assert.equal(puzzle.rankByWord.get(word), rank, `rank ${rank}`);
    }
  });

  test('is cached — the same number returns the identical object', () => {
    assert.equal(getPuzzle(TEST_PUZZLE), puzzle);
  });

  test('the answer pool cycles rather than running out', () => {
    const n = schedule.answers.length;
    assert.equal(getPuzzle(1).answer, getPuzzle(1 + n).answer);
    assert.equal(getPuzzle(5).answer, getPuzzle(5 + 2 * n).answer);
  });

  test('handles puzzle numbers at or before launch without throwing', () => {
    // A player with a badly-set clock, or a pinned ONDO_PUZZLE of 0, must not
    // hit a negative array index.
    for (const n of [0, -1, -557, -1000]) {
      const p = getPuzzle(n);
      assert.equal(typeof p.answer, 'string');
      assert.ok(p.answer.length >= 2, `puzzle ${n} produced ${p.answer}`);
    }
  });
});

describe('tierFor', () => {
  // Stands in for a day's similarity at ranks 10,000 and 30,000. Real values are
  // asserted against getPuzzle() below; here the point is the placement logic.
  const coldBreaks = [0.2, 0.12];

  test('the top three bands come straight off the rank', () => {
    for (const [rank, key] of [
      [1, 'blazing'],
      [10, 'blazing'],
      [11, 'hot'],
      [100, 'hot'],
      [101, 'warm'],
      [LADDER_SIZE, 'warm'],
    ]) {
      assert.equal(tierFor(rank, 0.3, coldBreaks).key, key, `rank ${rank}`);
    }
  });

  test('the ladder’s last rank is 따뜻함, so rank and temperature appear together', () => {
    // The footer promises this: the rank column and 따뜻함 begin at the same word.
    assert.equal(TIER_MAX_RANK[2], LADDER_SIZE);
    assert.equal(tierFor(LADDER_SIZE, 0.3, coldBreaks).key, 'warm');
  });

  test('below the ladder the two breakpoints split 미지근 / 차가움 / 얼음', () => {
    const [tepidFloor, coldFloor] = coldBreaks;
    assert.equal(tierFor(null, tepidFloor + 0.01, coldBreaks).key, 'tepid');
    assert.equal(tierFor(null, tepidFloor, coldBreaks).key, 'tepid');
    assert.equal(tierFor(null, tepidFloor - 0.0001, coldBreaks).key, 'cold');
    assert.equal(tierFor(null, coldFloor, coldBreaks).key, 'cold');
    assert.equal(tierFor(null, coldFloor - 0.0001, coldBreaks).key, 'frozen');
    assert.equal(tierFor(null, 0.01, coldBreaks).key, 'frozen');
    assert.equal(tierFor(null, -0.3, coldBreaks).key, 'frozen');
  });

  test('two cold guesses at clearly different distances read differently', () => {
    // The reported defect, at its smallest: 5.90 and 28.95 both printed 🧊 얼음
    // because the old cold cut was a fraction of the ceiling. Here the same pair
    // of distances lands in different bands.
    const near = tierFor(null, coldBreaks[0] + 0.05, coldBreaks);
    const far = tierFor(null, 0.02, coldBreaks);
    assert.notEqual(near.key, far.key);
  });

  test('tiers are rank-driven, not similarity-driven', () => {
    // The whole point of ranking against the day's own neighbours: a low
    // absolute similarity on a flat answer still reads as hot, and a high one on
    // a peaky answer does not.
    assert.equal(tierFor(3, 0.2, [0.15, 0.1]).key, 'blazing');
    assert.equal(tierFor(null, 0.2, [0.55, 0.4]).key, 'frozen');
  });

  test('every band is non-empty for the real vocabulary, so no tier is ever dead', () => {
    // Reachability, exhaustively rather than by sampling: the bands are a
    // property of the boundaries and the vocabulary size alone, so nothing about
    // a particular answer's similarity distribution can empty one. This is what
    // the old `similarity >= ceiling * 0.5` cut could not promise — it left
    // ❄️ 차가움 unreachable on roughly a third of the pool.
    let prev = 0;
    for (const boundary of TIER_MAX_RANK) {
      assert.ok(boundary > prev, `boundary ${boundary} does not follow ${prev}`);
      prev = boundary;
    }
    // ...and the coldest band needs room below the last boundary. Ranks run to
    // count - 1, since the answer is not in its own ladder.
    const count = vectors().count;
    assert.ok(prev < count - 1, `no rank left below ${prev} in ${count} words`);
  });

  test('the six bands produce six distinct tiers', () => {
    const keys = [
      tierFor(1, 0.5, coldBreaks).key,
      tierFor(11, 0.4, coldBreaks).key,
      tierFor(101, 0.35, coldBreaks).key,
      tierFor(null, coldBreaks[0], coldBreaks).key,
      tierFor(null, coldBreaks[1], coldBreaks).key,
      tierFor(null, 0, coldBreaks).key,
    ];
    assert.deepEqual(keys, ['blazing', 'hot', 'warm', 'tepid', 'cold', 'frozen']);
  });

  test('every tier carries a Korean label and an emoji', () => {
    for (const [rank, sim] of [[1, 0.5], [20, 0.4], [100, 0.3], [500, 0.3], [null, 0.25], [null, 0.15], [null, 0.01]]) {
      const t = tierFor(rank, sim, coldBreaks);
      assert.ok(t.key && t.label && t.emoji, JSON.stringify(t));
      assert.match(t.label, /[가-힣]/);
    }
  });
});

describe('the temperature scale over the answer pool', () => {
  // The card's acceptance predicate, run against real answers: sample
  // similarities across the bottom half of the day's range and count how many
  // temperatures come back. A deterministic stride keeps this at ~3.5s; sweep all
  // 557 with ONDO_FULL=1 after editing answers.txt.
  const FULL = process.env.ONDO_FULL === '1';
  const STRIDE = 7;
  const SAMPLES = 20;

  /** Rank of a similarity within the ladder, or null past its end. */
  function ladderRank(order, sims, similarity) {
    for (let r = 0; r < LADDER_SIZE; r++) {
      if (sims[order[r]] < similarity) return r + 1;
    }
    return null;
  }

  test(`cold guesses spread over three or more tiers${FULL ? '' : ' (sampled)'}`, () => {
    const V = vectors();
    const answers = schedule.answers;
    // Reported by slot rather than by word: a failure dump must not print an
    // answer someone is playing (inv 20).
    let worstSlot = -1;
    let worstTiers = null;

    for (let slot = 0; slot < answers.length; slot += FULL ? 1 : STRIDE) {
      const { order, sims } = V.ranking(answers[slot].index);
      const ceiling = sims[order[0]];
      const coldBreaks = coldBreaksFrom(order, sims);

      // Both cold bands have somewhere to live on this answer: strictly
      // descending breakpoints below the ladder's floor is the per-answer form of
      // the reachability guarantee.
      assert.ok(
        coldBreaks[0] < sims[order[LADDER_SIZE - 1]],
        `slot ${slot}: rank ${COLD_BREAK_RANKS[0]} is not below the ladder floor`,
      );
      assert.ok(coldBreaks[1] < coldBreaks[0], `slot ${slot}: breakpoints out of order`);

      const tiers = new Set();
      for (let k = 0; k <= SAMPLES; k++) {
        const similarity = (ceiling / 2) * (k / SAMPLES);
        const rank = ladderRank(order, sims, similarity);
        tiers.add(tierFor(rank, similarity, coldBreaks).key);
      }
      if (worstTiers === null || tiers.size < worstTiers.size) {
        worstSlot = slot;
        worstTiers = tiers;
      }
    }

    assert.ok(
      worstTiers.size >= 3,
      `slot ${worstSlot} only reaches ${worstTiers.size} tiers in the cold half: ${[...worstTiers]}`,
    );
  });
});

// ONDO-22. 고양이들 was #3 on 고양이's ladder, 이웃들 #1 on 이웃's, 지구의 #1 on 지구's:
// 33 of the pool's top-10 slots held the answer with a bound morpheme on the end.
// The slots are found by scanning the schedule rather than named, so these keep
// testing the rule when the pool changes.
//
// ONDO-29 took most of the work away from this list: the X+들 plurals it used to cover
// are not in the vocabulary at all any more, so 77 excluded rows across 75 answers fell
// to 9 across 9. What is left is the particle and genitive forms, which stay guessable
// because each has a real reading behind it — 지구의 is also 地球儀, 학생과 is also a
// school's 부서, 자유도 and 행복도 are 명사+度.
describe('the answer’s own forms', () => {
  const withForms = schedule.answers
    .map((a, i) => ({ number: i + 1, excl: a.excl }))
    .filter((s) => s.excl);
  const sample = withForms;

  test('the schedule marks them', () => {
    assert.ok(withForms.length >= 5, `only ${withForms.length} answers have any`);
    assert.ok(sample.length >= 4);
  });

  test('none of them leads the reveal list', () => {
    for (const { number } of sample) {
      const p = getPuzzle(number);
      const forms = new Set(schedule.answers[number - 1].excl.map((i) => vectors().words[i]));
      for (const n of p.top10) {
        assert.ok(!forms.has(n.word), `${p.answer}: ${n.word} is in 정답과 가까운 단어`);
      }
    }
  });

  test('a guess of one is still accepted and still scores hot', () => {
    // The half that is easy to get wrong: dropping the form from rankByWord as
    // well would send a 54%-similar word down tierFor()'s cold path and report
    // 미지근. It has to keep the temperature it earned.
    for (const { number } of sample) {
      const p = getPuzzle(number);
      for (const row of schedule.answers[number - 1].excl) {
        const form = vectors().words[row];
        const scored = scoreGuess(p, form);
        assert.ok(scored, `${form} must stay guessable`);
        assert.equal(scored.solved, false);
        if (scored.rank !== null) {
          assert.ok(scored.rank >= 1 && scored.rank <= LADDER_SIZE);
          assert.notEqual(scored.tier.label, '미지근');
        }
      }
    }
  });
});

// ONDO-29. data/no-reveal.txt: words that are guessable but may never be shown as an
// example of closeness. Read from the file rather than named here, so adding a line to
// it puts the word under test without touching this file.
describe('the no-reveal words', () => {
  const noReveal = readFileSync(path.join(ROOT, 'data/no-reveal.txt'), 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean);
  // Every 40th puzzle. Each getPuzzle() on a cold cache is a full 143k sort, so the
  // whole 555 is a minute of test time for a property that does not vary by day.
  const sample = schedule.answers.map((_, i) => i + 1).filter((n) => n % 40 === 1);

  test('the file is loaded and every word in it is guessable', () => {
    assert.ok(noReveal.length >= 50, `only ${noReveal.length} words parsed`);
    for (const w of noReveal) {
      assert.ok(vectors().index.has(w), `${w} is in no-reveal.txt but not in the vocabulary`);
    }
  });

  test('none of them ever reaches a reveal list', () => {
    const banned = new Set(noReveal);
    for (const number of sample) {
      const p = getPuzzle(number);
      for (const n of p.top10) {
        assert.ok(!banned.has(n.word), `#${number} (${p.answer}): ${n.word} is in 정답과 가까운 단어`);
      }
    }
  });

  test('지구 reveals words about the planet, not Chinese prefectures', () => {
    // ONDO-30, the reported case, pinned by name because the sample above steps by 40
    // and never lands on 지구. 지구 is both 地球 and 地區, so fastText put a cluster of
    // administrative divisions on Earth's ladder and 나취 (那曲) held 1위 at 55.5%.
    // Testing the answer rather than the mechanism: the general "no no-reveal word is
    // ever shown" property is one test up, and this one fails if a future rebuild
    // surfaces a prefecture nobody has listed yet.
    const number = schedule.answers.findIndex((a) => a.word === '지구') + 1;
    assert.ok(number > 0, '지구 is no longer in the schedule — retarget this test');
    const shown = getPuzzle(number).top10.map((n) => n.word);
    for (const w of ['나취', '나추', '진마', '퉁런', '타청', '창두']) {
      assert.ok(!shown.includes(w), `${w} is back on 지구's reveal list: ${shown.join(' ')}`);
    }
    // Not an exhaustive list of acceptable words — just proof the slots freed up went
    // to the planet and not to the next prefecture down.
    const planetary = ['행성', '우주', '온난화', '지구본', '지구인', '저궤도', '대충돌'];
    const hits = shown.filter((w) => planetary.includes(w)).length;
    assert.ok(hits >= 5, `only ${hits} of 지구's ten neighbours are about Earth: ${shown.join(' ')}`);
  });

  test('a guess of one still scores, and still keeps its temperature', () => {
    // Same contract as an answer's own forms: the word is out of the ladder, not out
    // of rankByWord. Dropping it from both would send a genuinely warm guess down
    // tierFor()'s cold path and report 미지근.
    const p = getPuzzle(TEST_PUZZLE);
    for (const w of noReveal) {
      const scored = scoreGuess(p, w);
      assert.ok(scored, `${w} must stay guessable`);
      assert.equal(scored.solved, false);
      if (scored.rank !== null) assert.ok(scored.rank >= 2 && scored.rank <= LADDER_SIZE);
    }
  });
});

// ONDO-29, and the half of ONDO-5 that was blocked on it. 지구의 sat at raw rank 1 on
// 지구's day and took `1위`, and so did the real nearest word — the player reached the
// top of the ladder twice and won neither time. An excluded row's shared rank is floored
// at 2, so `1위` is now either the genuine nearest neighbour or the answer itself.
describe('rank 1 belongs to one word', () => {
  test('no day has two words at 1위', () => {
    for (let number = 1; number <= schedule.answers.length; number += 37) {
      const p = getPuzzle(number);
      const ones = [...p.rankByWord.entries()].filter(([, r]) => r === 1).map(([w]) => w);
      assert.equal(ones.length, 1, `#${number} (${p.answer}): ${ones.join(' ')} all read 1위`);
    }
  });

  test('the word at 1위 is the one the ladder leads with', () => {
    for (let number = 1; number <= schedule.answers.length; number += 37) {
      const p = getPuzzle(number);
      assert.equal(p.rankByWord.get(p.top10[0].word), 1, `#${number} (${p.answer})`);
    }
  });
});

describe('scoreGuess', () => {
  let puzzle;
  before(() => {
    puzzle = getPuzzle(TEST_PUZZLE);
  });

  test('the answer itself scores a perfect 100 and solves', () => {
    const r = scoreGuess(puzzle, puzzle.answer);
    assert.equal(r.similarity, 100);
    assert.equal(r.rank, 1);
    assert.equal(r.solved, true);
    assert.equal(r.tier.key, 'blazing');
  });

  test('a word outside the vocabulary returns null', () => {
    assert.equal(scoreGuess(puzzle, '없는단어입니다요'), null);
    assert.equal(scoreGuess(puzzle, 'hello'), null);
    assert.equal(scoreGuess(puzzle, ''), null);
  });

  test('the nearest neighbour scores rank 1 without solving', () => {
    const top = puzzle.top10[0].word;
    const r = scoreGuess(puzzle, top);
    assert.equal(r.rank, 1);
    assert.equal(r.solved, false);
    assert.ok(r.similarity > 0);
  });

  test('similarity is a percentage rounded to two decimals', () => {
    const r = scoreGuess(puzzle, puzzle.top10[3].word);
    assert.ok(r.similarity > 0 && r.similarity < 100);
    assert.equal(r.similarity, Math.round(r.similarity * 100) / 100);
  });

  test('ladder order matches similarity order', () => {
    const a = scoreGuess(puzzle, puzzle.top10[0].word);
    const b = scoreGuess(puzzle, puzzle.top10[9].word);
    assert.ok(a.similarity > b.similarity);
    assert.ok(a.rank < b.rank);
  });

  test('a distant word scores but gets no rank', () => {
    // Pick a vocabulary word that is definitely not in this answer's ladder.
    const far = ['텔레비전', '지하철', '냉장고', '축구'].find(
      (w) => scoreGuess(puzzle, w) && !puzzle.rankByWord.has(w),
    );
    assert.ok(far, 'expected at least one unranked control word');
    const r = scoreGuess(puzzle, far);
    assert.equal(r.rank, null);
    // Unranked means outside the top 1000, which is everything below 따뜻함.
    assert.ok(['frozen', 'cold', 'tepid'].includes(r.tier.key), r.tier.key);
  });

  test('a closer guess never shows a colder temperature', () => {
    // Monotonicity on real data, across the whole range rather than one band: the
    // ladder head, mid-ladder words, and ordinary cold guesses together.
    const order = ['frozen', 'cold', 'tepid', 'warm', 'hot', 'blazing'];
    const words = [
      ...puzzle.top10.map((n) => n.word),
      ...[...puzzle.rankByWord].filter(([, r]) => r % 137 === 0).map(([w]) => w),
      '고양이', '바다', '학교', '음악', '물', '불', '눈', '지하철', '냉장고', '사랑', '시간',
    ];
    const scored = words
      .map((w) => scoreGuess(puzzle, w))
      .filter((r) => r && !r.solved)
      .sort((a, b) => b.similarity - a.similarity);
    assert.ok(scored.length > 15, `only ${scored.length} control words scored`);

    for (let i = 1; i < scored.length; i++) {
      const prev = order.indexOf(scored[i - 1].tier.key);
      const here = order.indexOf(scored[i].tier.key);
      assert.ok(
        here <= prev,
        `${scored[i].similarity} reads hotter than ${scored[i - 1].similarity}`,
      );
    }
  });

  test('single-syllable guesses are scored, not rejected', () => {
    // Regression: 1-char words were absent from the vocabulary entirely, so the
    // most natural Korean opening guesses all came back "not in dictionary".
    for (const w of ['물', '불', '눈', '손', '발', '집', '개', '책', '꽃', '밤']) {
      const r = scoreGuess(puzzle, w);
      assert.ok(r, `${w} should be guessable`);
      assert.equal(r.word, w);
      assert.ok(r.similarity >= -100 && r.similarity <= 100);
      assert.ok(r.tier.key);
    }
  });

  test('never reveals the answer in a non-solving result', () => {
    const r = scoreGuess(puzzle, '물');
    assert.ok(!JSON.stringify(r).includes(puzzle.answer) || r.word === puzzle.answer);
  });
});
