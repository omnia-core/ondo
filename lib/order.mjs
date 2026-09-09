// Play-order scheduling for the answer pool.
//
// Why this file exists: answers.txt is curated in category blocks (동물, 음식,
// 집·사물 ...) because that is the only way a human can maintain 550 words and see
// what is missing. For the first 243 puzzles that file order was also the *play*
// order, which meant the categories were played in runs — days #241-249 were
// 냉장고, 세탁기, 텔레비전, 전화기, 컴퓨터, 자판기, 선풍기, 난로, 보일러.
//
// Measured over the 556 adjacent pairs of that schedule: mean similarity 0.361
// against a 0.179 random-pair baseline for the same pool, and the next day's answer
// landed inside today's top 1000 on 66.9% of days, top 100 on 41.9%, top 10 on
// 17.6%. On #244 (전화기) the three preceding answers scored 86위, 119위 and 296위.
//
// That is not just unfair, it is an opening-move exploit: the best first guess is
// always yesterday's answer, so the first third of the ladder is free and identical
// for every returning player. Curation order and play order have to be different
// things, which is what spaceAnswers() makes them.

/**
 * Mulberry32. Small, fast, and — the only property that matters here — identical
 * on every machine and every Node version, so a rebuild of schedule.json from an
 * unchanged answers.txt produces byte-identical output. `Math.random()` would make
 * the data pipeline unreproducible and every future diff unreviewable.
 */
export function rng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates, drawing from `next` so the shuffle is seeded. Returns a copy. */
export function shuffle(list, next) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * The words that must not sit near each other, for a run of already-placed words.
 * Split out so both the placer and the verifier below ask the same question.
 */
function windowOf(placed, window) {
  return placed.slice(Math.max(0, placed.length - window));
}

/**
 * Every violation in a finished order: a pair within `window` slots of each other
 * that `conflicts` rejects. Returns [{ slot, word, near, agoDays }], empty when the
 * order is clean.
 *
 * The generator asserts on this before writing, and the test suite re-derives it
 * from the committed schedule. A constraint that is only enforced by the algorithm
 * that happens to produce it is not an invariant, it is a coincidence.
 *
 * `from` (0-based) skips reporting on the published prefix while still letting it
 * constrain the slots after it. Days 1-243 shipped in category order and are riddled
 * with violations — 493 of them at a 3-day window — and they cannot be fixed without
 * renumbering puzzles players have already played. Reporting them forever would mean
 * the invariant could never go green, so the check has to be able to say "from here
 * on", and the boundary itself still gets checked because `i - d` reaches back.
 */
export function violations(order, conflicts, window, { from = 0 } = {}) {
  const bad = [];
  for (let i = Math.max(from, 1); i < order.length; i++) {
    for (let d = 1; d <= window && i - d >= 0; d++) {
      if (conflicts(order[i], order[i - d])) {
        bad.push({ slot: i + 1, word: order[i], near: order[i - d], agoDays: d });
      }
    }
  }
  return bad;
}

/**
 * Arrange `pool` after `frozen` so no answer lands within `window` days of a word
 * it conflicts with.
 *
 * `frozen` is the already-published prefix and never moves — renumbering a day
 * that players have already played would rewrite history, and their saved boards
 * are keyed by puzzle number. Its tail still constrains the first placements,
 * which is the whole reason it is passed in rather than just prepended afterwards.
 *
 * Randomised greedy with restarts, picking uniformly among the legal candidates
 * while there is slack and switching to most-constrained-first only when the
 * candidate set gets thin. Both halves of that are load-bearing, and the measured
 * reason is worth writing down because the obvious versions of this both fail:
 *
 *   * pure uniform-random cannot do a 7-day window at all. The conflict graph is
 *     not sparse — mean degree 40.9 over 557 answers, max 130 (호박), 7.4% of all
 *     pairs — so a greedy run paints itself into a corner near the end of the pool,
 *     where the handful of words left all clash with the last week. 400 restarts
 *     failed; a 5-day window took 49 attempts.
 *   * pure most-constrained-first solves a 10-day window on the first attempt, and
 *     is the wrong answer anyway. It front-loads the hub words and leaves the
 *     isolated ones for last: degree correlates with slot at -0.65, first third
 *     averaging 49 and last third 19. Isolated answers are exactly what
 *     `pick-answers --audit` flags as unplayable (top1 < 0.35, no warm gradient),
 *     so that ordering quietly schedules all the worst puzzles for late 2027.
 *
 * Forcing the heuristic only when `legal.length` drops to the window width keeps the
 * lookahead for the moments it is actually needed: 7 days, first attempt, degree
 * correlation +0.19 — and the drift is toward *more* clustered words later, which is
 * the harmless direction. Mean adjacent similarity comes out at 0.166 against a
 * 0.179 random-pair baseline for the same pool.
 *
 * If the pool ever does get too clustered, the honest outcome is the throw at the
 * bottom. A schedule quietly written with violations in it is worse than a failed
 * build, because nobody looks at 550 words again.
 *
 * @param {object} o
 * @param {string[]} o.frozen      published words in play order; not reordered
 * @param {string[]} o.pool        words to place after them
 * @param {(a: string, b: string) => boolean} o.conflicts  symmetric, irreflexive
 * @param {number} [o.window]      how many previous days constrain a slot
 * @param {number} [o.seed]        PRNG seed; changing it reshuffles every future day
 * @param {number} [o.restarts]    attempts before giving up
 * @returns {{ order: string[], attempts: number }} order includes `frozen`
 */
export function spaceAnswers({
  frozen = [],
  pool,
  conflicts,
  window = 7,
  seed = 1,
  restarts = 200,
}) {
  // Adjacency within the pool, built once from the predicate. Needed for the
  // degree tie-break below, and O(n^2) predicate calls here beats recounting a
  // candidate's clashes on every step of every attempt.
  const clash = new Map(pool.map((w) => [w, []]));
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      if (conflicts(pool[i], pool[j])) {
        clash.get(pool[i]).push(pool[j]);
        clash.get(pool[j]).push(pool[i]);
      }
    }
  }

  for (let attempt = 1; attempt <= restarts; attempt++) {
    // A fresh seed per attempt, derived from the base one so the whole run stays
    // reproducible: retrying with the *same* shuffle would just fail again.
    const next = rng(seed + attempt * 0x9e3779b1);
    const remaining = shuffle(pool, next);
    const unplaced = new Set(remaining);
    const placed = [...frozen];
    let stuck = false;

    while (remaining.length > 0) {
      const recent = windowOf(placed, window);
      const legal = [];
      for (let i = 0; i < remaining.length; i++) {
        if (!recent.some((r) => conflicts(remaining[i], r))) legal.push(i);
      }
      if (legal.length === 0) {
        stuck = true;
        break;
      }

      // Slack: choose for variety. Thin: choose for feasibility, placing whichever
      // word still has the most unplaced clashes and is therefore hardest to fit
      // later. `window` as the threshold because that is the horizon a wrong choice
      // here can block.
      let from = legal;
      if (legal.length <= window) {
        const degree = (i) => clash.get(remaining[i]).filter((w) => unplaced.has(w)).length;
        const worst = Math.max(...legal.map(degree));
        from = legal.filter((i) => degree(i) === worst);
      }

      const pick = from[Math.floor(next() * from.length)];
      placed.push(remaining[pick]);
      unplaced.delete(remaining[pick]);
      remaining.splice(pick, 1);
    }

    if (!stuck) return { order: placed, attempts: attempt };
  }

  throw new Error(
    `could not space ${pool.length} answers with a ${window}-day window in ${restarts} attempts — ` +
      'the pool is too clustered; widen the conflict bar or add unrelated answers',
  );
}

/**
 * Whether a rebuild would renumber a day that is already live.
 *
 * Invariant 14, and the half of it that is easy to get wrong: `frozen` has to cover
 * *today*, not just yesterday. A rebuild at `frozen === today - 1` puts today's slot
 * back in the pool, so `spaceAnswers` is free to drop a different word into a day
 * players are already halfway through — every guess they have made gets rescored
 * against a word they never saw. That shipped on 2026-09-04 with frozen at 246 and
 * today at #247, and 명절 became 할아버지 eight hours into the KST day.
 *
 * A predicate rather than the `if` it replaces, because the rule is the thing worth
 * pinning and the caller's clock is not: `pick-answers.mjs` reads the wall clock, so
 * a test of the guard *there* only proves what today happens to be. Here `today` is
 * an argument, and `tests/lib.order.test.mjs` pins the boundary from both sides.
 *
 * @param {object} o
 * @param {number} o.frozenCount   slots the schedule marks published
 * @param {number} o.today         the live puzzle number, from puzzleNumberAt()
 * @param {boolean} o.hasPrevious  false on a first run, when nothing is published yet
 * @returns {boolean} true if rebuilding now would rewrite a published answer
 */
export function wouldRewriteLiveAnswer({ frozenCount, today, hasPrevious }) {
  if (!hasPrevious) return false; // no schedule on disk: nothing has shipped
  if (!(today > 0)) return false; // before launch day
  return frozenCount < today;
}
