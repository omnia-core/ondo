// Answer-pool parsing and containment resolution. Shared by build-vocab.mjs and
// pick-answers.mjs so both agree on exactly which words are answers.
//
// Why containment matters, and where it stopped mattering. There were two cases:
//   1. answer vs answer  — 지하철 and 지하철역 cannot both be answers, or each
//      leaks the other on its day with no guess involved. resolveAnswers() keeps
//      the shorter word, which is also the more common and more guessable one.
//      This one is still enforced.
//   2. answer vs vocab   — 자동차산업 used to be unguessable because it contains
//      the answer 자동차. Removed on 2026-09-02: it cost 11,796 words including
//      결혼식, 신혼여행 and 장례식, and "사전에 없는 단어예요" for an ordinary word is
//      the worse failure. `isLeak()` went with it. build-vocab.mjs has the
//      measurements, including the two that had to hold first: sharing syllables
//      does not inflate FastText similarity, and the rule cost 0.46 of the 10
//      hottest ladder slots per answer.

/** Parse answers.txt: one word per line, `#` comments and blank lines ignored. */
export function parseAnswerFile(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/**
 * Resolve answer-vs-answer containment, keeping the shorter word of each pair.
 * Returns { answers: string[], dropped: [{ dropped, because }] }.
 */
export function resolveAnswers(list) {
  const unique = [...new Set(list)];
  // Shortest first so the survivor is always the simpler word.
  const byLength = [...unique].sort((a, b) => a.length - b.length || a.localeCompare(b));

  const kept = [];
  const keptSet = new Set();
  const dropped = [];

  for (const w of byLength) {
    const shadow = kept.find((k) => w.includes(k));
    if (shadow) {
      dropped.push({ dropped: w, because: shadow });
      continue;
    }
    kept.push(w);
    keptSet.add(w);
  }

  // Preserve the original file order for the play schedule; only membership
  // changed above.
  const answers = list.filter((w, i) => keptSet.has(w) && list.indexOf(w) === i);
  return { answers, dropped };
}
