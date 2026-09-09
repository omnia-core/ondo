// Reads data/raw/morph.tsv — one Kiwi verdict per distinct Hangul surface form in
// the FastText dump. See the header of scripts/morph-tag.py for what the five
// verdicts mean and which of them the build may overrule.
//
// Two build steps need it and they need the same parse, so it lives here rather
// than twice: build-vocab.mjs decides what enters the vocabulary, and
// pick-answers.mjs decides which of an answer's own inflected forms to keep out
// of that answer's ladder.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * @param {string} root repository root
 * @returns {Promise<Map<string, string>>} surface form -> verdict
 */
export async function loadMorph(root) {
  const file = path.join(root, 'data/raw/morph.tsv');
  const text = await readFile(file, 'utf8').catch(() => {
    throw new Error(
      `${path.relative(root, file)} is missing — run \`npm run data:morph\` first ` +
        '(it needs `pip install kiwipiepy`). Without it there is no way to tell 아버지 from ' +
        '사용하지, which is the whole reason this build has an analyser.',
    );
  });
  const morph = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    morph.set(line.slice(0, tab), line.slice(tab + 1));
  }
  return morph;
}

// Bound morphemes that attach to a noun without making a new word: the plural
// suffix and the 조사 that a one-syllable tail is most often spelled as. Kept to
// forms that actually collide with an answer — a longer list would be dead code,
// and every entry here is measured against the schedule by tests/data.test.mjs.
//
// Deliberately NOT a general "inflectional tail" list. 우주 + 선 = 우주선, 만화 + 책,
// 은하 + 계, 음악 + 가: the tails that build compounds are the same length and shape,
// and over the pool they outnumber these — 63 answer-prefixed tails inside the top
// 1000 are 들, and the next fifteen (장 29, 용 26, 집 14, 계 14, 판 14, 과 13, 색 13,
// 법 13, 적 12, 형 12, 론 11, 부 11 …) are compound-formers producing exactly the
// neighbours the reveal list exists to teach. Excluding tails by shape would delete
// 우주선 from 우주 and 만화책 from 만화, which is a worse game than the bug.
const PARTICLES = ['의', '과', '와', '이', '가', '은', '는', '을', '를', '에', '도', '로', '만', '께', '서', '랑', '나'];

/**
 * The answer's own inflected forms: surfaces that are the answer plus a bound
 * morpheme, and that are therefore not distinct words on the answer's own ladder.
 *
 * Two rules, and the asymmetry between them is the point:
 *
 *   answer + 들   always excluded. The plural is grammar; 고양이들 teaches a player
 *                 nothing about 고양이, and it led the reveal list on 28 puzzles.
 *   answer + 조사  excluded only when Kiwi's *best* parse of the whole surface is
 *                 the inflection (verdict `head`). That verdict means the corpus
 *                 overwhelmingly reads it as answer-plus-particle, so its vector —
 *                 and hence its rank — is earned by the particle, not the word.
 *                 This is what separates 지구의 / 학생과 / 도로가 (excluded) from
 *                 만화가 a cartoonist, 연극과 a theatre department, 파인애플과
 *                 Bromeliaceae, 뿌리째 root-and-all (all `clean`, all kept — they
 *                 are the good neighbours).
 *
 * @param {string} answer
 * @param {Map<string, number>} index vocabulary word -> row
 * @param {Map<string, string>} morph
 * @returns {string[]} forms present in the vocabulary, in no particular order
 */
export function selfForms(answer, index, morph) {
  const out = [];
  const plural = `${answer}들`;
  if (index.has(plural)) out.push(plural);
  for (const p of PARTICLES) {
    const w = answer + p;
    if (index.has(w) && morph.get(w) === 'head') out.push(w);
  }
  return out;
}
