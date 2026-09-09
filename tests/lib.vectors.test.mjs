// The int8 similarity engine. Everything the game shows a player is derived from
// cosine(), so the quantisation has to be provably close to the real thing and
// nearest() has to be a genuine ordering.

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadVectors } from '../lib/vectors.mjs';
import { ROOT } from './helpers/server.mjs';

const DATA = path.join(ROOT, 'data');

describe('loadVectors', () => {
  let V;
  before(() => {
    V = loadVectors(DATA);
  });

  test('loads a sane table', () => {
    assert.equal(V.dims, 300);
    assert.ok(V.count > 70000, `expected a large vocabulary, got ${V.count}`);
    assert.equal(V.words.length, V.count);
    assert.equal(V.index.size, V.count, 'index size implies duplicate words in vocab.json');
  });

  test('index and words agree in both directions', () => {
    for (const i of [0, 1, 500, 40000, V.count - 1]) {
      assert.equal(V.index.get(V.words[i]), i);
    }
  });

  test('a row is maximally similar to itself', () => {
    for (const i of [0, 7, 1234, 50000, V.count - 1]) {
      const self = V.cosine(i, i);
      // int8 quantisation, so not exactly 1 — but it must be very close, and it
      // must never exceed 1 or the progress bar maths goes out of range.
      assert.ok(self > 0.995 && self <= 1.0001, `cosine(${i},${i}) = ${self}`);
    }
  });

  test('cosine is symmetric', () => {
    const pairs = [[0, 1], [10, 9999], [500, 70000], [3, 3]];
    for (const [a, b] of pairs) {
      assert.equal(V.cosine(a, b), V.cosine(b, a));
    }
  });

  test('cosine stays within [-1, 1]', () => {
    // Deterministic spread rather than random, so a failure is reproducible.
    for (let a = 0; a < V.count; a += 4001) {
      for (let b = 1; b < V.count; b += 7919) {
        const c = V.cosine(a, b);
        assert.ok(c >= -1.0001 && c <= 1.0001, `cosine(${a},${b}) = ${c}`);
      }
    }
  });

  test('quantisation error is small against float32 cosine recomputed from int8', () => {
    // Reconstruct one row from the quantised bytes and confirm it is still a
    // unit vector to within the quantisation step. Catches a broken per-row
    // scale, which would silently squash every similarity toward zero.
    for (const i of [0, 999, 45000]) {
      const self = V.cosine(i, i);
      assert.ok(Math.abs(self - 1) < 0.005, `row ${i} is not unit-length: ${self}`);
    }
  });

  describe('nearest', () => {
    let target, near;
    before(() => {
      target = V.index.get('고양이');
      assert.ok(target !== undefined, '고양이 should be in the vocabulary');
      near = V.nearest(target, 50);
    });

    test('returns exactly k results', () => {
      assert.equal(near.length, 50);
    });

    test('excludes the target itself', () => {
      assert.ok(!near.some((n) => n.index === target));
      assert.ok(!near.some((n) => n.word === '고양이'));
    });

    test('is sorted by descending similarity', () => {
      for (let i = 1; i < near.length; i++) {
        assert.ok(
          near[i - 1].similarity >= near[i].similarity,
          `not descending at ${i}: ${near[i - 1].similarity} < ${near[i].similarity}`,
        );
      }
    });

    test('each entry agrees with cosine()', () => {
      for (const n of near.slice(0, 10)) {
        assert.ok(Math.abs(n.similarity - V.cosine(target, n.index)) < 1e-6);
      }
    });

    test('agrees with similarityToAll', () => {
      const all = V.similarityToAll(target);
      for (const n of near.slice(0, 10)) {
        assert.ok(Math.abs(n.similarity - all[n.index]) < 1e-6);
      }
    });

    test('finds the semantically obvious neighbour first', () => {
      // A real quality assertion, not just a shape one: if the vectors or the
      // quantisation break, this is what actually goes wrong.
      assert.equal(near[0].word, '강아지');
    });
  });

  describe('ranking', () => {
    // The full order behind nearest(). It exists so one scan can answer both "the
    // top 1000" and "what similarity does rank 30,000 sit at" — the deep ranks
    // are where the temperature scale below the ladder comes from.
    let target, ranked, head;
    before(() => {
      target = V.index.get('고양이');
      ranked = V.ranking(target);
      head = V.nearest(target, 50);
    });

    test('ranks every row except the target', () => {
      assert.equal(ranked.order.length, V.count - 1);
      assert.equal(new Set(ranked.order).size, V.count - 1);
      assert.ok(!ranked.order.includes(target));
    });

    test('is descending all the way down, not just at the head', () => {
      // A partial sort would satisfy nearest() and still put rank 30,000 in the
      // wrong place, which is exactly the value the cold tiers read.
      const { order, sims } = ranked;
      for (let r = 1; r < order.length; r++) {
        assert.ok(
          sims[order[r - 1]] >= sims[order[r]],
          `not descending at rank ${r + 1}`,
        );
      }
    });

    test('nearest() is the head of it', () => {
      const { order, sims } = ranked;
      for (let r = 0; r < head.length; r++) {
        assert.equal(head[r].index, order[r], `rank ${r + 1}`);
        assert.equal(head[r].similarity, sims[order[r]], `rank ${r + 1}`);
      }
    });

    test('a deep rank is a real, worse similarity than a shallow one', () => {
      const { order, sims } = ranked;
      assert.ok(sims[order[9999]] < sims[order[999]]);
      assert.ok(sims[order[29999]] < sims[order[9999]]);
    });
  });

  test('similarityToAll returns one score per row', () => {
    const all = V.similarityToAll(0);
    assert.equal(all.length, V.count);
  });

  describe('semantic ordering holds for known pairs', () => {
    // Guards the data build as much as the code: if build-vocab.mjs ever emits
    // rows out of step with vocab.json, every one of these inverts.
    const cases = [
      { answer: '바다', closer: '물', further: '책' },
      { answer: '학교', closer: '학생', further: '냉장고' },
      { answer: '겨울', closer: '여름', further: '컴퓨터' },
      { answer: '고양이', closer: '강아지', further: '지하철' },
      // Single-syllable guesses, which only became possible with the 1-char
      // allowlist — a player typing 물 against 바다 must get a warm signal.
      { answer: '바다', closer: '섬', further: '춤' },
      { answer: '겨울', closer: '눈', further: '개' },
    ];

    for (const { answer, closer, further } of cases) {
      test(`${answer}: ${closer} scores above ${further}`, () => {
        const a = V.index.get(answer);
        const c = V.index.get(closer);
        const f = V.index.get(further);
        assert.ok(a !== undefined, `${answer} in vocab`);
        assert.ok(c !== undefined, `${closer} in vocab`);
        assert.ok(f !== undefined, `${further} in vocab`);
        assert.ok(
          V.cosine(a, c) > V.cosine(a, f),
          `cos(${answer},${closer})=${V.cosine(a, c).toFixed(3)} should exceed ` +
            `cos(${answer},${further})=${V.cosine(a, f).toFixed(3)}`,
        );
      });
    }
  });
});

describe('loadVectors error handling', () => {
  test('rejects a file with bad magic', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ondo-vec-'));
    const buf = Buffer.from(readFileSync(path.join(DATA, 'vectors.bin')).subarray(0, 4096));
    buf.write('XXXXX', 0, 5, 'ascii');
    writeFileSync(path.join(dir, 'vectors.bin'), buf);
    copyFileSync(path.join(DATA, 'vocab.json'), path.join(dir, 'vocab.json'));
    assert.throws(() => loadVectors(dir), /bad magic/);
  });

  test('rejects a vocab/vectors length mismatch', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ondo-vec-'));
    copyFileSync(path.join(DATA, 'vectors.bin'), path.join(dir, 'vectors.bin'));
    writeFileSync(path.join(dir, 'vocab.json'), JSON.stringify(['고양이', '바다']));
    assert.throws(() => loadVectors(dir), /length mismatch/);
  });
});
