// Reads each answer's neighbour ladder so a bad one can be caught before it is played.
//
// Usage: npm run data:audit           contested answers only
//        npm run data:audit -- --all  every answer in the pool
//
// What this is for. FastText stores one vector per *surface form*, so a word that is
// also spelled like an inflection gets a corpus-frequency-weighted blend of both
// senses — and unlike the junk tokens scripts/morph-tag.py removes, this is the
// answer's own vector, which no filter can reach. 화가 shipped as puzzle #246 with a
// top 10 of 치밀 / 난 / 고갱 / 더럭 / 탄로 / 나신 / 여류 / 들통 / 이대원 / 시인: six
// painter words and four about anger, because 화가 is equally 화 + 가. A player who
// guesses 그림 on that day is told they are cold, which is the game lying.
//
// Two answers were removed from the pool on the strength of this report (사서 and
// 보라 — see the note in data/answers.txt) and two more had already been played, so
// they stay: invariant 14.
//
// The contested list comes from the Kiwi verdict in data/raw/morph.tsv. A verdict of
// `head` means Kiwi's *best* parse of the answer was an inflection and the noun
// reading only turned up further down its n-best list, which is the same evidence
// that the corpus is full of the other sense.
//
// The check this deliberately does NOT make is automatic pass/fail. 화가's verdict is
// `clean` — Kiwi prefers the noun by a comfortable margin and the vector is still
// polluted — so a threshold on the parse score would have called it safe. Reading the
// ladder is the check. `--all` exists for exactly that reason.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadVectors } from '../lib/vectors.mjs';
import { parseAnswerFile, resolveAnswers } from '../lib/answers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALL = process.argv.includes('--all');
const TOP = 10;

const answerText = await readFile(path.join(ROOT, 'data/answers.txt'), 'utf8');
const { answers } = resolveAnswers(parseAnswerFile(answerText));

const morph = new Map();
const morphText = await readFile(path.join(ROOT, 'data/raw/morph.tsv'), 'utf8').catch(() => null);
if (morphText) {
  for (const line of morphText.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) morph.set(line.slice(0, tab), line.slice(tab + 1));
  }
} else if (!ALL) {
  throw new Error(
    'data/raw/morph.tsv is missing, so there is no contested list to filter by — run ' +
      '`npm run data:morph`, or `npm run data:audit -- --all` to read every ladder.',
  );
}

const V = loadVectors(path.join(ROOT, 'data'));

const missing = [];
const rows = [];
for (const word of answers) {
  const i = V.index.get(word);
  if (i === undefined) {
    missing.push(word);
    continue;
  }
  const verdict = morph.get(word) ?? 'n/a';
  if (!ALL && verdict !== 'head') continue;
  rows.push({ word, verdict, near: V.nearest(i, TOP) });
}

for (const { word, verdict, near } of rows) {
  const flag = verdict === 'head' ? ' ⚠' : '';
  console.log(`${word}${flag}  [${verdict}]`);
  console.log(`  ${near.map((n) => `${n.word} ${n.similarity.toFixed(2)}`).join(' | ')}`);
}

console.log();
console.log(`${rows.length} of ${answers.length} answers listed${ALL ? '' : ' (contested only)'}`);
if (missing.length) console.log(`not in the vocabulary (${missing.length}): ${missing.join(' ')}`);
if (!ALL) {
  console.log('Read the ladders, do not just count them — 화가 was `clean` and still wrong.');
  console.log('`npm run data:audit -- --all` prints every answer.');
}
