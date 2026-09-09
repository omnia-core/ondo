// Prints the nearest neighbours for sample answers so you can eyeball whether
// the puzzle will actually be solvable and fun.
//
//   npm run data:check              # a fixed sample across categories
//   node scripts/inspect-neighbors.mjs 고양이 김치
//
// What to look for:
//   - the top ~20 should be recognisably *related*, not random
//   - no inflected variants of the answer itself (고양이가, 고양이를) — those
//     make the puzzle trivial and mean the vocab filter regressed
//   - a similarity spread wide enough to guide a player: if #1 and #1000 are
//     both ~0.4 there is no gradient to climb

import { loadVectors } from '../lib/vectors.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const V = loadVectors(path.join(ROOT, 'data'));

const samples = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['고양이', '김치', '바다', '자동차', '사랑', '피아노', '병원', '겨울'];

console.log(`vocab ${V.count} words x ${V.dims} dims\n`);

for (const w of samples) {
  const i = V.index.get(w);
  if (i === undefined) {
    console.log(`${w}: NOT IN VOCAB\n`);
    continue;
  }
  const near = V.nearest(i, 1000);
  const top = near.slice(0, 20).map((n) => `${n.word}(${(n.similarity * 100).toFixed(1)})`);
  console.log(`■ ${w}`);
  console.log(`  top20   ${top.join(' ')}`);
  console.log(
    `  ladder  #1=${(near[0].similarity * 100).toFixed(1)}` +
      `  #10=${(near[9].similarity * 100).toFixed(1)}` +
      `  #100=${(near[99].similarity * 100).toFixed(1)}` +
      `  #1000=${(near[999].similarity * 100).toFixed(1)}`,
  );
  // A guess sharing a prefix with the answer is a leak: it means a morphological
  // variant survived the filter.
  const leaks = near.slice(0, 50).filter((n) => n.word !== w && (n.word.startsWith(w) || w.startsWith(n.word)));
  if (leaks.length) console.log(`  LEAK    ${leaks.map((l) => l.word).join(' ')}`);
  console.log();
}
