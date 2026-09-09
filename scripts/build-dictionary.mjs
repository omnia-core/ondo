// Merges every Korean dictionary we have into one allowlist.
//
// Inputs (all gitignored under data/raw/ — the README has the three downloads):
//   kaikki-ko.jsonl   Wiktionary Korean extract        CC BY-SA 3.0   ~63k entries
//   mecab/*.csv       mecab-ko-dic 2.1.1               Apache 2.0     ~260k entries
//   okt/*.txt         open-korean-text                 Apache 2.0      ~48k entries
// Output: data/raw/ko-dictionary.tsv ("word<TAB>pos,pos<TAB>sources")
//
// Why this exists: build-vocab.mjs decides what is guessable with morphological
// heuristics, because FastText hands us raw tokens with no part-of-speech tags.
// Those heuristics are tail patterns, and a tail pattern cannot tell 사용하지 from
// 아버지 — both end in 지. The fix is not a looser heuristic — that re-admits the
// 11k conjugations the tail was there to remove. It is an allowlist: a token that a
// dictionary says is a word skips the heuristics, and everything else still faces
// them.
//
// Why three dictionaries rather than one. Wiktionary alone is 29,802 words, of which
// 21,064 are in the FastText dump. That is a small dictionary, and a player does not
// experience it as "the allowlist is thin" — they experience it as 총 not existing.
// Measured against this dump, the sources overlap far less than you would expect:
//
//   source     words     in dump
//   kaikki     29,802     21,064
//   mecab     259,517     63,228   ← the 208k-entry NNG list is the bulk of the gain
//   okt        48,532     30,811
//   MERGED    ~226,000    ~65,000
//
// Each source is wrong in its own way, which is the argument both for taking all of
// them and for the guards below (SINGLE_SYLLABLE_SOURCE, ALLOMORPH):
//   * mecab-ko-dic is a *tokeniser* dictionary. "NNG" means "can occupy a noun slot",
//     not "is a noun", so it tags 을 / 를 / 것 / 및 / 위한 / 등이 / 수가 as NNG.
//   * open-korean-text is curated for social text, so it is the only source with
//     현타 / 셀카 and also the one with fandom lists we skip.
//   * Wiktionary is the only one with real lexicographic POS, and the smallest.
//
// That last point is why the third column exists. build-vocab.mjs trusts Wiktionary
// to overrule any heuristic and trusts the other two less; see the note on `strong`
// there. The column is a set of one-letter source tags, and it is the whole
// mechanism.
//
// Rejected: kengdic (133k entries, CC BY-SA 3.0). It is a Korean-English *learner*
// dictionary, so its headwords include conjugations and whole phrases, and it ships
// no part of speech to filter them with. Measured, it would have uniquely admitted
// 4,242 words and the frequency-ordered head of that list is 것이다 / 하였다 /
// 않았다 / 불구하고 / 안녕하세요 / 무엇보다 / 자연스럽게 / 끝까지 — 1,020 of them
// straight through VERBAL_TAIL, which is the one heuristic the allowlist is allowed
// to overrule. A source that cannot distinguish a headword from an inflection cannot
// be given that power, and there is no column here to do it with.

import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAW = path.join(ROOT, 'data/raw');
const OUT = path.join(RAW, 'ko-dictionary.tsv');

// The only parts of speech build-vocab.mjs knows about. Everything a source can
// tell us gets mapped onto one of these or dropped.
//
// `verb` and `adj` are dictionary forms (마시다, 아름답다) — the -다 headword, never a
// conjugation, which is exactly the distinction VERBAL_TAIL fails to make.
// `num` is for 삼 / 하나 / 열, `pron` for 나 / 너.
const POS = new Set(['noun', 'verb', 'adj', 'adv', 'num', 'pron']);

// 1 to 8 syllables. Longer than 8 in this dump is run-together phrases.
//
// build-vocab.mjs's own HANGUL test stops at 6 because past that the *undictionaried*
// dump is proper nouns and glued-together phrases, and a dictionary word bypasses
// that test. That is on purpose: of the 162 seven- and eight-syllable merged
// dictionary words the dump has vectors for, the list reads 검은머리물떼새,
// 아프리카코끼리, 스테인드글라스, 인라인스케이트, 니트로글리세린, 아세트아미노펜 — real
// compounds, and exactly the kind of word somebody types in full.
const HANGUL = /^[가-힣]{1,8}$/;

// Single syllables come from Wiktionary only, whatever the other three say.
//
// This is the one place where merging actively makes things worse. At one syllable
// the merged sources offer 1,035 in-dump words with a nominal tag and the list is
// 을 / 를 / 의 / 이 / 가 / 것 / 및 / 며 / 던 / 았 — mecab's NNG is a slot label and
// okt's entity lists contain substrings. Wiktionary's 683 are lexicographic senses,
// and build-vocab.mjs's nominal gate works against them. So the merge buys coverage
// at 2+ syllables and buys nothing but grammar at 1; data/monosyllables.txt stays
// the escape hatch for what Wiktionary misses.
const SINGLE_SYLLABLE_SOURCE = 'kaikki';

// mecab and okt store verb / adjective *stems* (마시, 아름답), so the headword is
// stem + 다. Both also store irregular allomorphs in the same file — 가까워 sits in
// VV.csv next to 가깝 — and 가까워다 is not a word.
//
// The tell is a stem ending in a vowel-contracted syllable, and the exception is the
// -어지다 / -아지다 passive, which is a headword in its own right. Measured over this
// dump, this rule rejects exactly the five junk forms the dumps produce (아다, 어다,
// 돌아다, 들어다, 벌어다) and keeps all nine real ones (떨어지다, 벌어지다, 쏟아지다,
// 이루어지다, 이어지다, 만들어지다, 많아지다, 멀어지다, 세워지다).
const ALLOMORPH = /(아|어|워|여|해)$/;

// -게 adverbs are dropped, from every source that has them.
//
// mecab tags 정확하게 / 빠르게 / 완벽하게 / 지나치게 / 자연스럽게 MAG, and it is right
// to: they are adverbs. They are also *derived* — 정확하다 is the headword and it is
// already in VA.csv — and they are what a player would never type. Left in, they walk
// straight through VERBAL_TAIL's 게 on the allowlist ticket and put 1,100-odd
// adverbial forms of adjectives in the pool. -히 and -이 adverbs (냉철히, 가까이) stay:
// VERBAL_TAIL does not touch them, so they were never the problem.
const DERIVED_ADVERB = /게$/;

// Proper nouns are excluded, and it is not a close call. mecab's NNP + Place + Person
// and okt's geolocations + brand + company_names come to 225,313 entries, 47,879 of
// them in the dump and 21,267 not currently guessable — and that recovery reads
// 가곡원류, 경상도지리지, 고금도서집성, 개국원종공신녹권. Classical text titles and
// address fragments. The vocabulary already has the proper nouns anybody would guess
// (서울, 한국) straight from the frequency dump, because a place name has no tail for
// a heuristic to catch.
//
// Also skipped, one file each: okt's kpop / lol / pokemon / bible / congress /
// twitter / spam / wikipedia_title_nouns (fandom and title dumps, not vocabulary),
// its names / family_names / given_names / modifier / suffix / josa (people and bound
// morphemes), its profane.txt (data/function-words.txt denylists the ones that showed
// up in a top 10 by hand and wins anyway, so importing them only to reject them is
// noise), and mecab's NNB /
// NNBC (dependent nouns and counters — 개, 명, 마리 mean nothing without a number),
// XR (bound roots), Foreign / Hanja / Symbol / Inflect / Preanalysis / NorthKorea /
// Wikipedia, and every ending, particle and affix file (EC EF EP ETM ETN IC J MAJ MM
// VCN VCP VX XPN XSA XSN XSV).
const MECAB = {
  'NNG.csv': 'noun',
  'NR.csv': 'num',
  'NP.csv': 'pron',
  'VV.csv': 'verb',
  'VA.csv': 'adj',
  'MAG.csv': 'adv',
  'CoinedWord.csv': 'noun',
};

const OKT = {
  'nouns.txt': 'noun',
  'entities.txt': 'noun',
  'foreign.txt': 'noun',
  'fashion.txt': 'noun',
  'neologism.txt': 'noun',
  'slangs.txt': 'noun',
  'verb.txt': 'verb',
  'adjective.txt': 'adj',
  'adverb.txt': 'adv',
};

// Wiktionary POS values worth keeping, mapped onto POS above. Everything else in the
// extract is dropped for a reason:
//   name                     proper nouns — see the note above.
//   character, syllable      Hanja readings (犬 → 개 견), not Korean words.
//   suffix, prefix, affix,   bound morphemes. -적, -님, 재-. A guess has to be a
//   interfix, root           whole word or the rank signal is meaningless.
//   particle, postp, det,    grammar. data/function-words.txt exists to keep this
//   conj                     out, and re-adding it here would undo it.
//   counter                  개, 명, 마리 — dependent, only meaningful after a number.
//   intj, phrase, proverb,   not single words, or not words at all.
//   punct, symbol,
//   romanization, contraction
const KAIKKI = new Set(['noun', 'verb', 'adj', 'adv', 'num', 'pron']);

// One letter per source, written into the third column. `k` is the trusted one.
const TAG = { kaikki: 'k', mecab: 'm', okt: 'o' };

const byWord = new Map(); // word -> { pos: Set, src: Set }
const perSource = new Map(); // source -> Set(word), for the report only

function add(source, word, pos) {
  if (!POS.has(pos)) throw new Error(`${source}: unknown pos ${pos}`);
  if (typeof word !== 'string' || !HANGUL.test(word)) return;
  if (pos === 'adv' && DERIVED_ADVERB.test(word)) return;
  // See SINGLE_SYLLABLE_SOURCE. Checked here rather than in build-vocab.mjs because
  // this is where we know which source a word came from.
  if ([...word].length === 1 && source !== SINGLE_SYLLABLE_SOURCE) return;
  if (!byWord.has(word)) byWord.set(word, { pos: new Set(), src: new Set() });
  byWord.get(word).pos.add(pos);
  byWord.get(word).src.add(TAG[source]);
  if (!perSource.has(source)) perSource.set(source, new Set());
  perSource.get(source).add(word);
}

/** stem -> dictionary form, or null if the stem is an irregular allomorph. */
function headword(stem, pos) {
  if (pos !== 'verb' && pos !== 'adj') return stem;
  if (ALLOMORPH.test(stem) && !stem.endsWith('지')) return null;
  return `${stem}다`;
}

const lines = async (file) =>
  (await readFile(path.join(RAW, file), 'utf8'))
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

async function required(file, hint) {
  try {
    return await lines(file);
  } catch {
    throw new Error(
      `data/raw/${file} is missing — ${hint}. The README's "Rebuilding the word data" ` +
        'section has every download.',
    );
  }
}

// ── Wiktionary ───────────────────────────────────────────────────────────────
// Streamed rather than read: the extract is ~190 MB of one JSON object per line.
const KAIKKI_SRC = path.join(RAW, 'kaikki-ko.jsonl');
let kaikkiEntries = 0;
{
  const rl = createInterface({
    input: createReadStream(KAIKKI_SRC, { encoding: 'utf8' }).on('error', () => {
      throw new Error(
        'data/raw/kaikki-ko.jsonl is missing — download the Kaikki Korean extract. ' +
          "See the README's \"Rebuilding the word data\" section.",
      );
    }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    kaikkiEntries++;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // A truncated download should not look like a small dictionary.
    }
    if (KAIKKI.has(entry.pos)) add('kaikki', entry.word, entry.pos);
  }
  if (kaikkiEntries < 50000) {
    throw new Error(
      `only ${kaikkiEntries} entries in data/raw/kaikki-ko.jsonl — the download looks ` +
        'truncated (the Korean extract is ~63,000 entries / ~190 MB)',
    );
  }
}

// ── mecab-ko-dic ─────────────────────────────────────────────────────────────
// CSV whose first field is the surface form: `먹,2420,3577,3980,VV,*,T,먹,*,*,*,*`.
for (const [file, pos] of Object.entries(MECAB)) {
  const rows = await required(
    `mecab/${file}`,
    'download mecab-ko-dic 2.1.1 (Apache 2.0)',
  );
  for (const row of rows) {
    const w = headword(row.slice(0, row.indexOf(',')), pos);
    if (w) add('mecab', w, pos);
  }
}

// ── open-korean-text ─────────────────────────────────────────────────────────
// One word per line, verbs and adjectives as stems.
for (const [file, pos] of Object.entries(OKT)) {
  const rows = await required(
    `okt/${file}`,
    'download the open-korean-text word lists (Apache 2.0)',
  );
  for (const row of rows) {
    const w = headword(row, pos);
    if (w) add('okt', w, pos);
  }
}

// ── write ────────────────────────────────────────────────────────────────────
const words = [...byWord.keys()].sort();
await writeFile(
  OUT,
  words
    .map((w) => {
      const { pos, src } = byWord.get(w);
      return `${w}\t${[...pos].sort().join(',')}\t${[...src].sort().join('')}`;
    })
    .join('\n') + '\n',
);

const countPos = (p) => words.filter((w) => byWord.get(w).pos.has(p)).length;
console.log(`kaikki     ${kaikkiEntries} entries read`);
for (const [src, set] of perSource) console.log(`  ${src.padEnd(8)} ${set.size} words`);
console.log(`merged     ${words.length} distinct words`);
console.log(`  trusted  ${words.filter((w) => byWord.get(w).src.has('k')).length} carry the kaikki tag`);
for (const p of POS) console.log(`  ${p.padEnd(5)}  ${countPos(p)}`);
const bySyl = new Map();
for (const w of words) {
  const n = [...w].length;
  bySyl.set(n, (bySyl.get(n) ?? 0) + 1);
}
for (const n of [...bySyl.keys()].sort((a, b) => a - b)) {
  console.log(`  ${n}-syl  ${bySyl.get(n)}`);
}
console.log(`wrote      ${path.relative(ROOT, OUT)}`);
