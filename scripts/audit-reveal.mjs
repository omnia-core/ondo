// Lists every word that can appear in an end-of-game reveal list, ranked by how
// likely it is to be a word no Korean speaker recognises.
//
//   npm run data:audit-reveal            # the suspects only (default)
//   node scripts/audit-reveal.mjs --all  # all 4k reveal words, for spot checks
//
// Why this exists
// ---------------
// ONDO-30 asked for a rule that removes 나취 from 지구's reveal list while keeping
// 산갈치 on 갈치's. Four candidate signals were measured and all four fail: the two
// words are the same part of speech, from the same single dictionary, at the same
// depth, holding the same one top-10 slot. Nothing in the data separates them. The
// only thing that does is whether a Korean speaker recognises the word, and no
// dictionary we have encodes that at this depth.
//
// So the oracle is a person, and this script's whole job is to make the list a
// person has to read as short as possible. It sweeps all 555 answers, takes the
// reveal list each one would actually print (so `excl` and no-reveal.txt rows are
// already gone), and sorts the distinct words by the signals that are weakly
// suggestive even though none is decisive:
//
//   - not a clean dictionary lemma per Kiwi (`unk`)
//   - carried by only one of the three dictionaries
//   - deep in the frequency-ordered vocabulary
//
// Read the top of the output, add the unrecognisable ones to data/no-reveal.txt,
// and the next request drops them from every ladder with no rebuild. False
// positives cost nothing: everything here is a real reveal-list word, and being
// wrong about one only means a fine word stays.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getPuzzle } from '../lib/puzzle.mjs';
import { loadVectors } from '../lib/vectors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const showAll = process.argv.includes('--all');

const V = loadVectors(path.join(ROOT, 'data'));
const { answers } = JSON.parse(readFileSync(path.join(ROOT, 'data', 'schedule.json'), 'utf8'));

// word -> {clean|lemma|head|unk|infl}. Gitignored and ~26 MB, so absence is not an
// error — the audit just loses one of its three signals and says so.
const verdicts = new Map();
try {
  const tsv = readFileSync(path.join(ROOT, 'data', 'raw', 'morph.tsv'), 'utf8');
  for (const line of tsv.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) verdicts.set(line.slice(0, tab), line.slice(tab + 1).trim());
  }
} catch {
  console.log('! data/raw/morph.tsv missing — run the dictionary build to score the unk signal\n');
}

// word -> sources, a subset of {k=Wiktionary, m=mecab-ko-dic, o=open-korean-text}.
const sources = new Map();
try {
  const tsv = readFileSync(path.join(ROOT, 'data', 'raw', 'ko-dictionary.tsv'), 'utf8');
  for (const line of tsv.split('\n')) {
    const [word, , src] = line.split('\t');
    if (word && src) sources.set(word, src.trim());
  }
} catch {
  console.log('! data/raw/ko-dictionary.tsv missing — source-count signal unavailable\n');
}

// Which answers would show each word, so a suspect can be checked in context.
const shownBy = new Map();
for (let n = 1; n <= answers.length; n++) {
  const { answer, top10 } = getPuzzle(n);
  for (const { word } of top10) {
    if (!shownBy.has(word)) shownBy.set(word, []);
    shownBy.get(word).push(answer);
  }
}

const rows = [...shownBy.keys()].map((word) => {
  const src = sources.get(word) ?? '';
  const verdict = verdicts.get(word) ?? '?';
  const depth = V.index.get(word) ?? -1;
  // Three weak signals, summed. Deliberately not a threshold: this orders a list
  // for a human to read, it does not decide anything.
  const score =
    (verdict === 'unk' ? 2 : 0) + (src.length === 1 ? 2 : 0) + (depth > 60_000 ? 1 : 0);
  return { word, src, verdict, depth, score, answers: shownBy.get(word) };
});

rows.sort((a, b) => b.score - a.score || b.depth - a.depth);
const shown = showAll ? rows : rows.filter((r) => r.score >= 4);

console.log(
  `${rows.length} distinct words can appear in a reveal list across ${answers.length} answers.`,
);
console.log(
  showAll
    ? `Listing all of them.\n`
    : `${shown.length} score 4+ on the weak signals and are worth a human read. ` +
        `Use --all for the rest.\n`,
);
console.log('score  depth   src  kiwi   word          shown on');
for (const r of shown) {
  const where = r.answers.slice(0, 4).join(' ') + (r.answers.length > 4 ? ` +${r.answers.length - 4}` : '');
  console.log(
    `  ${r.score}   ${String(r.depth).padStart(6)}  ${r.src.padEnd(3)}  ${r.verdict.padEnd(5)}  ${r.word.padEnd(12)}  ${where}`,
  );
}
