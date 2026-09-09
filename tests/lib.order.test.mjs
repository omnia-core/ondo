// Play-order scheduling: the seeded PRNG, the spacing placer, and the verifier.
//
// All of it runs on synthetic pools with a hand-written conflict function, so the
// logic is tested without a 46MB vector load. The real answer pool is checked
// against the real similarity bar in tests/data.test.mjs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rng, shuffle, spaceAnswers, violations, wouldRewriteLiveAnswer } from '../lib/order.mjs';

/** Letters conflict with themselves: 'a1' and 'a2' clash, 'a1' and 'b1' do not. */
const byPrefix = (a, b) => a !== b && a[0] === b[0];

/** n words in each of `groups` letter-groups: a1..an, b1..bn, ... */
function pool(groups, n) {
  const out = [];
  for (let g = 0; g < groups; g++) {
    for (let i = 1; i <= n; i++) out.push(String.fromCharCode(97 + g) + i);
  }
  return out;
}

describe('rng', () => {
  test('is deterministic for a seed', () => {
    const a = Array.from({ length: 8 }, rng(42));
    const b = Array.from({ length: 8 }, rng(42));
    assert.deepEqual(a, b);
  });

  test('different seeds give different streams', () => {
    assert.notDeepEqual(Array.from({ length: 8 }, rng(1)), Array.from({ length: 8 }, rng(2)));
  });

  test('stays in [0, 1)', () => {
    const next = rng(7);
    for (let i = 0; i < 5000; i++) {
      const v = next();
      assert.ok(v >= 0 && v < 1, `out of range: ${v}`);
    }
  });

  // The reason this PRNG exists rather than Math.random(): schedule.json is a
  // committed artifact, and a rebuild from an unchanged answers.txt has to produce
  // an unchanged file or every future diff is noise.
  test('is stable across runs, so a rebuild is reproducible', () => {
    assert.deepEqual(
      Array.from({ length: 4 }, rng(12345)).map((v) => v.toFixed(9)),
      ['0.979728268', '0.306752264', '0.484205422', '0.817934413'],
    );
  });
});

describe('shuffle', () => {
  test('is a permutation', () => {
    const src = pool(5, 6);
    const out = shuffle(src, rng(3));
    assert.equal(out.length, src.length);
    assert.deepEqual([...out].sort(), [...src].sort());
  });

  test('does not mutate its input', () => {
    const src = ['a', 'b', 'c', 'd'];
    const copy = [...src];
    shuffle(src, rng(9));
    assert.deepEqual(src, copy);
  });

  test('actually reorders', () => {
    const src = pool(4, 8);
    assert.notDeepEqual(shuffle(src, rng(11)), src);
  });
});

describe('violations', () => {
  test('is empty for a clean order', () => {
    assert.deepEqual(violations(['a1', 'b1', 'c1', 'a2'], byPrefix, 2), []);
  });

  test('finds a pair inside the window and reports the distance', () => {
    const bad = violations(['a1', 'b1', 'a2'], byPrefix, 7);
    assert.equal(bad.length, 1);
    assert.deepEqual(bad[0], { slot: 3, word: 'a2', near: 'a1', agoDays: 2 });
  });

  test('ignores a pair further apart than the window', () => {
    assert.deepEqual(violations(['a1', 'b1', 'c1', 'a2'], byPrefix, 2), []);
  });

  test('reports every offender in the window, not just the nearest', () => {
    // 'a3' clashes with both 'a1' (2 days) and 'a2' (1 day). A verifier that
    // stopped at the first hit would under-report how clustered a schedule is.
    const bad = violations(['a1', 'a2', 'a3'], byPrefix, 7);
    assert.deepEqual(
      bad.map((b) => `${b.word}<-${b.near}@${b.agoDays}`),
      ['a2<-a1@1', 'a3<-a2@1', 'a3<-a1@2'],
    );
  });

  test('window 0 accepts anything', () => {
    assert.deepEqual(violations(['a1', 'a2', 'a3'], byPrefix, 0), []);
  });
});

describe('spaceAnswers', () => {
  test('places every word exactly once and keeps the frozen prefix', () => {
    const frozen = ['z1', 'z2'];
    const rest = pool(6, 5);
    const { order } = spaceAnswers({ frozen, pool: rest, conflicts: byPrefix, window: 3, seed: 5 });
    assert.deepEqual(order.slice(0, 2), frozen, 'published days must not move');
    assert.equal(order.length, frozen.length + rest.length);
    assert.deepEqual([...order].sort(), [...frozen, ...rest].sort());
  });

  test('the result satisfies the constraint it was given', () => {
    const { order } = spaceAnswers({ pool: pool(8, 6), conflicts: byPrefix, window: 5, seed: 17 });
    assert.deepEqual(violations(order, byPrefix, 5), []);
  });

  // The bug this whole module exists for. answers.txt was played in file order, so
  // the 집·사물 block ran for nine consecutive days and yesterday's answer was a
  // warm guess today. A placer that only looked one slot back would still allow
  // a1, b1, a2 — related words two days apart.
  test('a whole cluster is spread out, not merely de-adjacented', () => {
    const { order } = spaceAnswers({
      pool: pool(5, 6),
      conflicts: byPrefix,
      window: 3,
      seed: 23,
    });
    for (let i = 0; i < order.length; i++) {
      for (let d = 1; d <= 3 && i - d >= 0; d++) {
        assert.notEqual(order[i][0], order[i - d][0], `${order[i - d]} then ${order[i]}`);
      }
    }
  });

  // Slot 244 is constrained by days 237-243, which are frozen. Passing the prefix
  // in rather than prepending it afterwards is the only thing that makes today's
  // placement aware of the run of appliances that led up to it.
  test('the frozen tail constrains the first new placement', () => {
    const { order } = spaceAnswers({
      frozen: ['a1', 'a2', 'a3'],
      pool: ['a4', 'b1', 'c1', 'd1', 'e1', 'f1'],
      conflicts: byPrefix,
      window: 3,
      seed: 31,
    });
    assert.deepEqual(order.slice(0, 3), ['a1', 'a2', 'a3']);
    // a4 cannot be #4, #5 or #6: a3, a2 and a1 are all still inside a 3-day window.
    assert.ok(order.indexOf('a4') >= 6, `a4 landed at slot ${order.indexOf('a4') + 1}`);
    // `from` skips the deliberately-dirty frozen prefix, which stands in for the 243
    // published days. Without it this asserts on history it cannot change.
    assert.deepEqual(violations(order, byPrefix, 3, { from: 3 }), []);
    assert.ok(violations(order, byPrefix, 3).length > 0, 'the prefix is dirty by design');
  });

  test('is reproducible for a seed and different for another', () => {
    const args = { pool: pool(7, 5), conflicts: byPrefix, window: 4 };
    assert.deepEqual(
      spaceAnswers({ ...args, seed: 99 }).order,
      spaceAnswers({ ...args, seed: 99 }).order,
    );
    assert.notDeepEqual(
      spaceAnswers({ ...args, seed: 99 }).order,
      spaceAnswers({ ...args, seed: 100 }).order,
    );
  });

  test('throws rather than emitting a schedule with violations in it', () => {
    // Four words, all mutually conflicting, and a window that cannot fit them.
    assert.throws(
      () =>
        spaceAnswers({
          pool: ['a1', 'a2', 'a3', 'a4'],
          conflicts: byPrefix,
          window: 3,
          seed: 1,
          restarts: 5,
        }),
      /could not space 4 answers/,
    );
  });

  test('an empty pool is not an error', () => {
    const { order } = spaceAnswers({ frozen: ['a1'], pool: [], conflicts: byPrefix, window: 7 });
    assert.deepEqual(order, ['a1']);
  });

  test('a pool with no conflicts keeps all of it', () => {
    const rest = ['a1', 'b1', 'c1', 'd1'];
    const { order } = spaceAnswers({ pool: rest, conflicts: byPrefix, window: 7, seed: 2 });
    assert.deepEqual([...order].sort(), [...rest].sort());
  });
});

// Invariant 14. The freeze guard, with the clock supplied rather than read.
//
// This lived in tests/data.test.mjs as `schedule.frozen >= puzzleNumberAt()`, which
// asserted the rule against *the real calendar and the committed file*. That has the
// failure mode of a smoke alarm wired to the sunrise: it went red the first morning
// nobody rebuilt, on a tree where nothing had changed, and it could only ever be
// quieted by editing data. Worse, it could not fail on the day it mattered — the
// damage happens during `npm run data:answers`, and by the time the suite reads
// schedule.json the published slots have already been rewritten.
//
// So the rule is pinned here instead, where `today` is an argument. These stay green
// forever and go red the moment somebody weakens the condition in lib/order.mjs.
describe('wouldRewriteLiveAnswer', () => {
  const at = (frozenCount, today) => wouldRewriteLiveAnswer({ frozenCount, today, hasPrevious: true });

  test('blocks a rebuild that would move today', () => {
    // The 2026-09-04 incident, pinned as a regression: frozen 246, today #247, and
    // 명절 became 할아버지 eight hours into the KST day.
    assert.equal(at(246, 247), true);
  });

  test('covering today exactly is enough', () => {
    // The "not yesterday" boundary, from both sides. Off by one here is the whole bug.
    assert.equal(at(247, 247), false);
    assert.equal(at(246, 247), true);
  });

  test('a freeze ahead of today is fine', () => {
    // Freezing past today is not an error: it only means more slots are immovable.
    assert.equal(at(300, 247), false);
  });

  test('a first run has nothing to protect', () => {
    // No schedule.json on disk — every slot is unpublished, so #1 is free to move.
    assert.equal(wouldRewriteLiveAnswer({ frozenCount: 0, today: 247, hasPrevious: false }), false);
  });

  test('before launch day nothing is live', () => {
    // puzzleNumberAt() is negative before the epoch; a fresh schedule frozen at 0
    // must not read as "0 < -5" and block the very first build.
    assert.equal(at(0, -5), false);
    assert.equal(at(0, 0), false);
  });

  test('an unfrozen schedule that has already shipped is blocked', () => {
    // frozen: 0 with a schedule on disk and the game live is the corrupt case —
    // a rebuild would reshuffle from #1.
    assert.equal(at(0, 247), true);
  });
});
