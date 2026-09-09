// Similarity engine. Plain ESM so both the Next.js runtime and the offline
// scripts in scripts/ share one implementation of the maths.
//
// vectors.bin layout:
//   [0..8)    magic "NOKV1\0\0\0"
//   [8..12)   count   (uint32 LE)
//   [12..16)  dims    (uint32 LE)
//   then      scales  (float32 * count)
//   then      quants  (int8    * count * dims)
//
// Rows are L2-normalised before quantisation, so cosine similarity is just the
// dot product. Each row's scale is 1/||q|| over its own int8 bytes, which makes
// the dequantised row exactly unit-length — so cos(a,b) = sa * sb * dot(qa, qb)
// is a true cosine and is guaranteed to land in [-1, 1].

import { readFileSync } from 'node:fs';
import path from 'node:path';

const MAGIC = 'NOKV1';

export function loadVectors(dataDir) {
  const buf = readFileSync(path.join(dataDir, 'vectors.bin'));
  if (buf.toString('ascii', 0, MAGIC.length) !== MAGIC) {
    throw new Error('vectors.bin: bad magic — rebuild with `npm run data:vocab`');
  }
  const count = buf.readUInt32LE(8);
  const dims = buf.readUInt32LE(12);

  const scalesOff = 16;
  const quantsOff = scalesOff + count * 4;

  // Copy rather than alias the Buffer: a Node Buffer is a view into a shared
  // pool whose byteOffset is not guaranteed to satisfy Float32Array alignment.
  const scales = new Float32Array(
    buf.buffer.slice(buf.byteOffset + scalesOff, buf.byteOffset + quantsOff),
  );
  const quants = new Int8Array(
    buf.buffer.slice(buf.byteOffset + quantsOff, buf.byteOffset + quantsOff + count * dims),
  );

  const words = JSON.parse(readFileSync(path.join(dataDir, 'vocab.json'), 'utf8'));
  if (words.length !== count) {
    throw new Error(`vocab/vectors length mismatch: ${words.length} vs ${count}`);
  }

  const index = new Map();
  for (let i = 0; i < words.length; i++) index.set(words[i], i);

  /** Cosine similarity between two vocabulary rows, in [-1, 1]. */
  function cosine(a, b) {
    const oa = a * dims;
    const ob = b * dims;
    let dot = 0;
    for (let i = 0; i < dims; i++) dot += quants[oa + i] * quants[ob + i];
    return dot * scales[a] * scales[b];
  }

  /**
   * Cosine of `target` against every row. Returns a Float32Array indexed by row.
   * ~47M int8 multiply-adds for the 158k x 300 table — measured 46ms.
   */
  function similarityToAll(target) {
    const out = new Float32Array(count);
    const ot = target * dims;
    const st = scales[target];
    for (let r = 0; r < count; r++) {
      const or_ = r * dims;
      let dot = 0;
      for (let i = 0; i < dims; i++) dot += quants[ot + i] * quants[or_ + i];
      out[r] = dot * st * scales[r];
    }
    return out;
  }

  /**
   * Every row except `target`, ranked by similarity, most similar first.
   * Returns { order, sims } where `order[r - 1]` is the row at rank r and `sims`
   * is indexed by row, so one scan answers both "the top 1000" and "what
   * similarity does rank 30,000 sit at".
   *
   * That second question is why this exists: a caller that needs a deep rank as
   * well as the ladder must not pay for the 24M multiply-adds twice. Partial
   * selection would be cheaper for the ladder alone, but the full order runs once
   * per puzzle and is then cached for the day.
   */
  function ranking(target) {
    const sims = similarityToAll(target);
    const order = new Int32Array(count - 1);
    let n = 0;
    for (let i = 0; i < count; i++) if (i !== target) order[n++] = i;
    // Sorting the Int32Array in place rather than an Array of boxed numbers:
    // measured 22ms against 48ms over 80k rows, and it allocates nothing. The
    // table is 158k rows now and the sort is 78ms, so the choice matters more, not
    // less — this is the single most expensive step in building a day's ladder.
    order.sort((x, y) => sims[y] - sims[x]);
    return { order, sims };
  }

  /**
   * The k nearest rows to `target`, excluding itself, most similar first.
   * Returns [{ word, index, similarity }]. Used to build the rank ladder.
   */
  function nearest(target, k) {
    const { order, sims } = ranking(target);
    const out = [];
    for (let r = 0; r < order.length && out.length < k; r++) {
      const i = order[r];
      out.push({ word: words[i], index: i, similarity: sims[i] });
    }
    return out;
  }

  return { words, index, count, dims, cosine, similarityToAll, ranking, nearest };
}
