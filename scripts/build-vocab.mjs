// Builds the guess vocabulary + quantised vectors from the FastText Korean dump.
//
// Input : data/raw/ko_full.vec         (frequency-ordered, "word v1 .. v300" per line)
//         data/raw/morph.tsv           (Kiwi verdict per token — see morph-tag.py)
//         data/raw/ko-dictionary.tsv   (merged 3-source allowlist — see build-dictionary.mjs)
//         data/answers.txt             (curated answers — always kept)
//         data/monosyllables.txt       (curated 1-char nouns — always kept)
//         data/no-reveal.txt           (always kept, never a neighbour — see puzzle.mjs)
//         data/function-words.txt      (denylist — never kept, overrides the above)
// Output: data/vocab.json              (word list, index == vector row)
//         data/vectors.bin             (int8-quantised, L2-normalised rows)
//
// Two passes over the source. Pass 1 reads only the leading token of each line
// to decide the vocabulary; pass 2 re-reads and keeps vectors for the winners.
// Two cheap scans beat holding 500k x 300 floats in memory.
//
// The hard part is that FastText tokenises Korean without morphological
// analysis, so the dump is full of noun+particle forms (간식을, 틈에, 학교에서) and
// conjugations (났다, 났죠, 났을). Those are harmless as *guesses* but they wreck the
// neighbour list that drives the rank signal — you would see 간식을 / 간식은 / 간식의
// crowding the top 1000, and 화가's top 10 came back 났을 / 치민 / 짜증이.
//
// Three kinds of rule, and the differences are load-bearing:
//
//   * morphology — data/raw/morph.tsv, from scripts/morph-tag.py. Kiwi parses each
//     token and says whether it holds a 조사 or an 어미. This replaced six tail
//     regexes and a frequency heuristic in 2026-09-03; the git history has them. A
//     regex read a token's *shape*, which cannot separate 사용하지 from 아버지, and
//     every one of them carried a casualty table as the price. An analyser with a
//     lexicon does not need to guess, so nothing overrules an `infl` verdict.
//   * allowlists — data/raw/ko-dictionary.tsv. Two tiers (see basicFilter). They
//     answer whether a word *exists*, which is a different question from whether a
//     surface form is inflected, so they overrule `unk` and never `infl`. Wiktionary
//     lists 우린, 오빤, 네게 and 일어나라 as headwords; they are still not words.
//   * denylists — STOP, and data/function-words.txt. Hand-written decisions about
//     words that are in every dictionary and still bad guesses (있다, 우리, 이). Neither
//     the analyser nor the dictionary overrides these; they are the last word.

import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseAnswerFile, resolveAnswers } from '../lib/answers.mjs';
import { loadMorph } from '../lib/morph.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Overridable so a deeper slice of the dump can be measured against the current
// one without editing the script. The dump is frequency-ordered, so "how many
// lines" is the only knob that matters. Run with ONDO_DRY_RUN=1 to get a coverage
// report for a slice without writing vectors.bin.
const SRC = process.env.ONDO_VEC_SRC
  ? path.resolve(process.env.ONDO_VEC_SRC)
  : path.join(ROOT, 'data/raw/ko_full.vec');
const DICT_SRC = path.join(ROOT, 'data/raw/ko-dictionary.tsv');
const DIMS = 300;

// The parts of speech a one-syllable dictionary word has to have. See basicFilter.
const NOMINAL_POS = new Set(['noun', 'num', 'pron']);

// Past this many source tokens, a word has to be in the dictionary to get in.
//
// Depth and precision pull against each other: every extra 100k lines of the dump
// holds fewer real words and more fragments, proper nouns and run-together phrases,
// and a fragment in the top 10 spends the 🌋 불타는 band on half a word. Measured,
// going 500k → 1M lines with the heuristics alone adds 139,085 tokens of which 2,488
// are dictionary words. A 1.8% hit rate; the other 136,597 land in ladders.
//
// So the second half of the dump is read through the dictionary only, and the two
// halves of that trade separate cleanly. Gating past 500k costs *nothing* in
// coverage — noun 72.2%, verb 28.2%, adj 48.6%, identical to the ungated 1M build,
// because the words are what the dictionary matches and the junk is what it does
// not. It buys back 39.6 MB of vectors and 136,597 tokens' worth of ladder noise.
//
// The dump is now read to the end — all 2,000,000 rows — and the gate is what makes
// that safe rather than reckless. Rows 1M-2M hold 19,618 dictionary words at a 1.96%
// hit rate (rows 500k-1M were 3.49%), so 98% of the tail is dropped and the 2% that is
// not reads 콩나물밥, 푸닥거리, 기압골, 비행운, 종두법, 우스터소스, 풋사랑, 속곳, 쫄보,
// 명당자리 (풋사랑 would be here too, but 사랑 is an answer, so invariant 2 takes it). There is no depth left to add: this is the whole of cc.ko.300.
//
// Set to Infinity to apply the heuristics the whole way down, which is what the
// 500k build did — it doubles the vocabulary and adds 42 MB of ladder noise, because
// only 1.8% of the tokens past 500k are dictionary words.
const HEURISTIC_DEPTH = Number(process.env.ONDO_HEURISTIC_DEPTH ?? 500000);

// The size of the guess pool, or Infinity for "everything the filters allow".
//
// There is no cap any more, and the measurement is why. A cap of 80,000 made
// 49.4% of two-syllable-and-longer dictionary nouns guessable; lifting it over the
// same 250k-line slice reached only 51.6%, because the words a player misses are
// not sitting just past the cap — they are further down the frequency dump than we
// were reading. Doubling the slice to 500k lines and taking every eligible word
// reaches 61.4% at 158,228 words. So depth was the constraint and the cap was
// mostly decoration; keeping both knobs would just invite tuning the wrong one.
//
// Still overridable, because "what would a different pool size cost?" stays a
// question worth being able to answer: `ONDO_MAX_VOCAB=80000 ONDO_DRY_RUN=1`
// reports a pool without writing one. Changing it is not free — see the note on
// TIER_MAX_RANK in lib/puzzle.mjs, whose cold bands are sized against this count.
const MAX_VOCAB = Number(process.env.ONDO_MAX_VOCAB ?? Infinity);

// Pass 1 only: decide the vocabulary, report it, write nothing. Pass 2 is the
// expensive half (300 floats parsed per kept word) and a measurement does not
// need it.
const DRY_RUN = process.env.ONDO_DRY_RUN === '1';

// 2-6 syllables. Single syllables are handled separately via the curated
// allowlist in data/monosyllables.txt, because the dump's 1-char tokens are
// overwhelmingly particles and bound morphemes. 7+ syllables in this dump are
// almost entirely run-together phrases and proper nouns.
const HANGUL = /^[가-힣]{2,6}$/;

// The single-syllable denylist lives in data/function-words.txt, which explains the
// list and why it overrides both allowlists. Loaded below with the other curated
// files, since it needs no code. See the note on denylists at the top of this file.

// Multi-syllable function words and bound morphemes that survive the Hangul filter.
// Same standing as function-words.txt: a decision, not a heuristic, so the
// dictionary does not override it.
//
// Audited once, the same way data/function-words.txt was: every entry probed for its
// seven nearest neighbours in the dump. 123 of 127 came back as grammar or discourse
// and stayed — 자신 → 자기/본인/그녀, 보다 → 좀더/훨씬/더욱. Four did not, and left:
//
//   기타 → 밴조 보컬 백킹 배킹 숙박시설    the instrument, not "etc."
//   역할 → 역활 기능 분담 책무 소임        an ordinary noun
//   대상 → 부문 수상 종합대상 광고대상     大賞 / 對象, both content readings
//   가지 → 여러 다섯 나뭇 여섯 겹의        muddy: the counter beats 나뭇가지
//
// 기타 is the one that should not have been on the list at all — a player guessing an
// instrument was told the word does not exist. 가지 goes in on the same terms as 총 in
// function-words.txt: the counter reading holds the vector, which makes it an unhelpful
// guess rather than a broken one, and it is far too ordinary a word to reject outright.
//
// ── the second audit, and what it moved out ──────────────────────────────────
//
// The first audit asked the wrong question of 60 of these entries, and 기타 was the
// warning it did not follow. The report was `"만약" "다시" are not guessable`, and
// behind those two sat 우리, 매우, 정말, 누구, 어디 — free-standing words, every one
// in all three dictionaries, every one Kiwi-`clean`. What the first audit had written
// about them was true and beside the point: "they are bound or adverbial, nobody types
// them as a standalone guess, and they are frequent enough that a confident vector
// would crowd real ladders". The crowding objection is real. It is an objection to a
// word being a *neighbour*, not to it being a *guess*, and this set could only give
// one answer to both questions.
//
// data/no-reveal.txt gives the second answer separately: those 60 words are in the
// vocabulary and scored honestly, and can never take a ladder slot. That file
// documents where the line falls. Four classes stayed here because they are not
// guessable at all — conjunctions (그리고 또는), determiners (이런 모든 여러), verb
// and adjective lemmas (있다 좋다 보다), and bound nouns (때문 위해 따라).
//
// Added by the same audit: 20 inflected forms that reach this file's job from the
// other direction. Kiwi's best parse for each is an inflection, but a top-5 analysis
// is a single lexicon headword, so the `head` verdict admits them (see the note on
// that verdict below) and no dictionary vouches for them either way. They are 어떻다 /
// 그렇다 / 그러다 conjugations and bare -하다 stems: 어떻게, 그러다가, 은은, 굳건.
// This is a hand-checked list of 20 and not a rule, because the rule that selects
// them — `head` and not a dictionary headword — selects 68 words, and 35 of those are
// ordinary nouns the rule has no business touching: 알림, 맑음, 아름다움, 귀여움,
// 흐름도, 활용도, 참여도 (명사+度, the formation 자유도 is a headword for), 교육과,
// 보안과, 청소년과 (학과 and 부서 names), 휴가지, 학원가, 젊은층, and the loanwords
// 앰플, 보디, 네임, 아머, 키커. Separating the two needs the *part of speech* of
// Kiwi's headword analysis — noun readings stay, verbal and adverbial ones go — and
// data/raw/morph.tsv records only the verdict letter and discards the tag. Recovering
// it means changing morph-tag.py's output format and re-running it over the whole
// dump; until then this is 20 decisions. The 13 genuinely ambiguous ones (털이, 둘이,
// 도로가, 현대가, 일대일로, 부풀리기, 아대, 선사인, 다수인, 드렁큰, 싸우나, 머지,
// 그랑) are admitted, because 21 says a borderline word stays.
const STOP = new Set([
  '있다', '없다', '하다', '되다', '이다', '아니다', '같다', '많다', '좋다', '싶다',
  '있는', '없는', '하는', '되는', '있어', '없어', '해서', '그리고', '그러나',
  '하지만', '때문', '통해', '대해', '위해', '따라',
  '어떻', '이런',
  '그런', '저런', '어떤', '모든',
  '여러', '다른',
  '대한', '관한',
  '있고', '없고', '이며', '으로', '에서', '에게', '까지', '부터', '보다',
  '한다', '했다', '된다', '됐다', '준다', '간다', '온다', '본다', '만든',
  '또는', '또한', '통한', '중인',
  '지난',
  '오는', '이라', '라고', '이라는', '으며',
  // The 20 inflected forms above. Kiwi calls each of these `head`, no dictionary
  // lists them, and every one is a conjugation or a bare -하다 stem.
  '어떻게', '이렇게', '그렇게', '저렇게', '요렇게', '그렇다고', '그러면서', '그러니',
  '그러다가', '그래야', '말하자면', '뭐야', '어떠', '주러', '올래', '번다',
  '나른', '은은', '굳건', '그죠',
]);

const rank = new Map(); // word -> frequency rank (lower == more frequent)

// The Kiwi verdict per token, from data/raw/morph.tsv. That file's header documents
// each verdict; what matters here is which of them this build may overrule.
//
// Six regexes and a frequency heuristic used to live at this spot — VERBAL_TAIL,
// HADA_TAIL, NOMINAL_TAIL, GENITIVE_TAIL, DEPENDENT and dropParticleForm() — each
// with its own carve-out (GENITIVE_KEEP for -주의) and its own casualty table. They
// are gone. The reason they had casualty tables is that they read a token's last
// syllable and hoped: VERBAL_TAIL discarded 549 real nouns including 아버지, 어머니 and
// 카메라 to remove conjugations, dropParticleForm() deleted 전문가 and 소아과 because
// 전문 and 소아 are more frequent, and every attempt to loosen one of them let junk
// back in. An analyser answers the question directly, so the trade disappears
// instead of being priced.
//
// What sits here now is two lines in basicFilter, and their asymmetry is the point:
// `infl` is final and `unk` defers to the dictionary. See the comments at each.

function basicFilter(w) {
  // The two denylists first, because nothing overrides them. See FORBIDDEN.
  if (FORBIDDEN.has(w)) return false;
  if (STOP.has(w)) return false;

  // Curated single syllables bypass every heuristic below — they were chosen by
  // hand precisely because no heuristic can tell 물 from 를. Checked before the
  // HANGUL length test, which starts at 2 syllables.
  if (mono.has(w)) return true;

  // The morphology gate's rejecting half, hoisted above the single-syllable branch
  // below because that branch returns and would otherwise skip it. It did: 넌 (너는),
  // 걜 (그 애를), 쟨 (저 애는) and the ㅁ-nominalisations 앎 / 묾 / 풂 / 빎 are all
  // one-syllable dictionary entries, and all 27 of them were in the pool.
  const verdict = morph.get(w);
  if (verdict === 'infl') return false;

  // A dictionary headword of one syllable is decided here and nowhere else, because
  // none of the length-based rules below reach it. It needs a nominal part of speech:
  // at that length a 다-headword is indistinguishable from an inflected form, and
  // Wiktionary lists both: 선 (stood, 서다), 빈 (empty, 비다), 흰 (white, 희다), 봐,
  // 줘, 떠. It also lists 1-syllable adverbs that are only ever modifiers (꼭, 늘,
  // 푹, 씩) and romanization fragments tagged adv (롱, 앤, 웨, 윙). Requiring
  // noun/num/pron drops 49 of 732 and every one of them is in that set — no noun
  // is lost, because a real 1-syllable noun has a noun sense. Curated words are
  // already through above, so this cannot override monosyllables.txt.
  const known = dict.has(w);
  if (known && [...w].length === 1) return dictPos.get(w).some((p) => NOMINAL_POS.has(p));

  // The dictionary's two tiers used to be graded against six regexes here — Wiktionary
  // (`strong`) overruled all of them, mecab-ko-dic and open-korean-text (`weak`)
  // overruled three. That whole ladder collapsed when the analyser arrived, because it
  // existed to price regex false positives and there are no regexes left to price.
  //
  // What replaced it is a split by *question* rather than by source quality, and the
  // gate below is where it lives. Both tiers now count the same everywhere they count
  // at all, which is why STRONG_SOURCE and isStrong() are gone with the regexes.
  if (!known && !HANGUL.test(w)) return false;

  // The morphology gate's other half. See the header of scripts/morph-tag.py.
  //
  // A verdict of `infl` means Kiwi found a 조사 or an 어미 in the parse: 겁이 = 겁/NNG +
  // 이/JKS, 났죠 = 나/VV + 었/EP + 죠/EF, 번화가인 = 번화가/NNG + 이/VCP + ᆫ/ETM. Nothing
  // overrules it, and the dictionary least of all, because this is the one question a
  // crowd-written lexicon is bad at. Wiktionary lists 우린, 오빤, 네게, 와서, 일어나라 and
  // 부탁해요 as headwords, and tags 우린 `noun` — the same tag it gives 샤프펜슬, so there
  // is nothing in the row to separate them. Letting the allowlist through here is what
  // put 가면 / 가는 / 되어 back into 가게's top 10 in the measurement that decided this.
  //
  // `unk` is the opposite case: Kiwi does not recognise the token but there is no
  // inflection in it. That is a question about whether a word *exists* — 타코야키,
  // 그라피티, 홈트, 힌디어 against 반다라나이케, 헤이브라더, 수쿰빗 — and an allowlist is
  // exactly the right authority for it. Both tiers get to vouch: `unk` is where the
  // weak tier's coverage of loanwords is worth more than its confusion about noun
  // slots, and the noun-slot artefacts it used to smuggle in (등이, 수가, 위한, 만한)
  // are all `infl` now, so they never reach this line.
  if (verdict === 'unk') return known;
  // Not in morph.tsv means not a 1-6 syllable Hangul token, so it only got past the
  // HANGUL test by being a dictionary word: Latin, Hanja, digits, or 7+ syllables.
  // The dictionary is the only evidence available and it already spoke.
  return true;
}

async function* sourceLines() {
  const rl = createInterface({
    input: createReadStream(SRC, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  let n = 0;
  for await (const line of rl) {
    if (n++ === 0) continue; // "2000000 300" header
    yield line;
  }
  rl.close();
}

// Curated answers must never be filtered out, whatever the heuristics think.
const answerText = await readFile(path.join(ROOT, 'data/answers.txt'), 'utf8');
const { answers: answerList, dropped: answerDrops } = resolveAnswers(parseAnswerFile(answerText));
const answers = new Set(answerList);

// Curated single-syllable nouns. parseAnswerFile is just "one word per line with
// # comments", which is the same format, so it is reused here.
const monoText = await readFile(path.join(ROOT, 'data/monosyllables.txt'), 'utf8');
const mono = new Set(parseAnswerFile(monoText));

// The denylist, in the same format. See data/function-words.txt.
const FORBIDDEN = new Set(parseAnswerFile(await readFile(path.join(ROOT, 'data/function-words.txt'), 'utf8')));

const badMono = [...mono].filter((w) => [...w].length !== 1 || FORBIDDEN.has(w));
if (badMono.length) {
  throw new Error(
    `data/monosyllables.txt: ${badMono.join(' ')} — must be exactly one syllable and not a ` +
      `function word. See FORBIDDEN in this file for why.`,
  );
}

// Guessable but never a neighbour. See data/no-reveal.txt for the whole argument;
// what matters here is only that these words get into the pool, which they need help
// with — every one of them was on STOP until the second audit, and most are frequent
// enough that a heuristic reading their shape would call them grammar. So they are
// protected the same way answers and monosyllables are. lib/puzzle.mjs is what keeps
// them out of ladders; this file's whole job is to let them in.
const noReveal = new Set(parseAnswerFile(await readFile(path.join(ROOT, 'data/no-reveal.txt'), 'utf8')));

const contradicted = [...noReveal].filter((w) => FORBIDDEN.has(w) || STOP.has(w));
if (contradicted.length) {
  throw new Error(
    `data/no-reveal.txt: ${contradicted.join(' ')} — also denylisted, so the two files ` +
      'disagree about whether the word exists. Remove it from one of them.',
  );
}

// The dictionary allowlist. "word<TAB>pos,pos<TAB>sources" from build-dictionary.mjs.
// The parts of speech gate single syllables and drive the coverage report; the source
// tags decide which heuristics a word may overrule (see basicFilter).
const dictText = await readFile(DICT_SRC, 'utf8').catch(() => {
  throw new Error(
    `${path.relative(ROOT, DICT_SRC)} is missing — run \`npm run data:dict\` first ` +
      '(it needs the three dictionary downloads; see the README).',
  );
});
const dictPos = new Map();
const dictSrc = new Map();
for (const line of dictText.split('\n')) {
  if (!line) continue;
  const [word, pos, src] = line.split('\t');
  if (!word || !pos) continue;
  if (src === undefined) {
    throw new Error(
      `${path.relative(ROOT, DICT_SRC)} has no source column — it was written by an older ` +
        'build-dictionary.mjs. Re-run `npm run data:dict`.',
    );
  }
  dictPos.set(word, pos.split(','));
  dictSrc.set(word, src);
}
const dict = new Set(dictPos.keys());

// The morphological verdicts. "surface<TAB>verdict", one line per distinct Hangul
// token in the dump — see scripts/morph-tag.py for what each verdict means and why
// only one of them is final.
const morph = await loadMorph(ROOT);

// ── pass 1: decide the vocabulary ────────────────────────────────────────────
let scanned = 0;
for await (const line of sourceLines()) {
  const sp = line.indexOf(' ');
  if (sp <= 0) continue;
  const w = line.slice(0, sp);
  scanned++;
  if (!rank.has(w)) rank.set(w, scanned);
}

const keep = new Set();
const ordered = [...rank.keys()];
let deepDrops = 0;
for (const w of ordered) {
  const protectedWord = answers.has(w) || mono.has(w) || noReveal.has(w);
  if (keep.size >= MAX_VOCAB && !protectedWord) continue;
  if (protectedWord) { keep.add(w); continue; }
  // Past HEURISTIC_DEPTH the dump stops being worth guessing at. See the constant.
  if (rank.get(w) > HEURISTIC_DEPTH && !dict.has(w)) { deepDrops++; continue; }
  if (!basicFilter(w)) continue;
  // No leak filter here, deliberately, and this is a reversal — invariant 2 used to
  // drop every word containing an answer (자동차산업 -> 자동차, 결혼식 -> 결혼) on the
  // grounds that a warm score spells the answer out. It cost 11,796 words, 3,167 of
  // them dictionary words the dump can score, and the report that killed it was
  // `how is "결혼식" not in the dictionary..`.
  //
  // What was measured before removing it. First, the scores are not orthographic
  // artefacts: sharing syllables does not inflate FastText similarity — 오리/오리무중
  // is 8.0, 거리/거리끼다 2.6, 제비/제비뽑기 11.6 — and semantic neighbours with no
  // overlap beat substring ones, 결혼/신랑 48.9 against 결혼/결혼반지 34.6. So 결혼식's
  // 55.4 is earned and the old rejection was throwing away a legitimately warm guess.
  //
  // Second, the real cost, over 80 sampled answers and the 602 blocked words that
  // have vectors: 37 enter the top 10 (0.46 of the 10 🌋 slots per answer, most
  // answers pay zero) and 85 more land in 11-100. The answers that pay are the
  // compound-formers — 지진 gives 4 slots to 지진도/대지진/지진해일/인공지진, 우주 4 to
  // 우주여행/우주론/우주국/우주선, and 대성당 arrives at 62 as 성당's #1. That is a real
  // syllable-peeling shortcut for those days, taken knowingly: a rejection reads as
  // the game being broken, and an easy day does not.
  //
  // The answer-vs-answer half of the rule stays — resolveAnswers() still refuses to
  // let 지하철 and 지하철역 both be answers, because there each would leak the other on
  // its own day with no guess involved.
  keep.add(w);
}

// ── plurals ──────────────────────────────────────────────────────────────────
//
// `X + 들` where X is itself in the pool. 선생님들, 이웃들, 고양이들: 들 is a plural
// suffix and nothing else, so the form carries no meaning its base does not already
// carry. 732 of them were guessable, and on the four days where the base word is the
// answer the plural printed `1위` — a player could reach the top of the ladder twice
// without winning. ONDO-22 kept them off their own answer's reveal list; it could not
// stop them being guessable on the other 551 days, where they are a wasted guess whose
// score says nothing the base word would not say louder.
//
// Run as a post-filter rather than inside basicFilter, because the test is "is the base
// in the pool" and the pool is not finished until the loop above is. Three syllables
// minimum: at two, 들 is more likely to be the whole word than a suffix (아들 is an
// answer). A form the dictionary lists as a headword in its own right survives — 사람들,
// 아이들, 스캔들, 당신들, 그녀들, 양아들, 그대들, 그네들, 동무들, 자네들, 실버들.
//
// KEEP_PLURAL is the two words the headword test does not save. Both are loanwords whose
// last syllable is 들 by coincidence and whose stem happens to be in the pool too, so the
// rule reads them as plurals of something: 스핀들 as 스핀 + 들, 크레이들 as 크레이 + 들.
// Of the 732, these are the only two — the other 730 are visibly X + 들 (회원님들,
// 여성분들, 교수님들, 게이머들, 심사위원들). 많이들 and 흔히들 are adverb + 들 and are
// correct to drop.
const KEEP_PLURAL = new Set(['스핀들', '크레이들']);
const plurals = [];
for (const w of keep) {
  if (!w.endsWith('들') || [...w].length < 3) continue;
  if (KEEP_PLURAL.has(w) || dict.has(w)) continue;
  // An answer is never dropped, whatever the rule thinks. No answer reaches this line
  // today (아들 is two syllables), but the guarantee is the point.
  if (answers.has(w) || mono.has(w) || noReveal.has(w)) continue;
  if (!keep.has(w.slice(0, -1))) continue;
  plurals.push(w);
}
for (const w of plurals) keep.delete(w);

const missingAnswers = [...answers].filter((a) => !rank.has(a));
const missingMono = [...mono].filter((m) => !rank.has(m));
// A no-reveal word the dump has no vector for is not merely absent from the pool —
// lib/puzzle.mjs looks each one up by word and would find nothing, so the word would
// silently become guessable-and-revealable if the dump ever changed under it. Reported
// rather than thrown, because the answer is to remove the line, not to fail the build.
const missingNoReveal = [...noReveal].filter((w) => !keep.has(w));

/**
 * What share of the dictionary is guessable, per part of speech.
 *
 * The number that matters is not the vocabulary size — it is this. A pool can grow
 * by 100k tokens and cover no more of the words a player actually reaches for, which
 * is what the 80,000 cap turned out to be doing (see MAX_VOCAB). Only counted over
 * words the dump has a vector for at all, alongside the raw dictionary total, so the
 * gap between "our filters lost it" and "the dump never had it" stays visible.
 */
/**
 * How the pool breaks down by Kiwi verdict, and how much each verdict was asked for.
 *
 * Printed on every build because the morphology gate is now the single biggest filter
 * in the file — it decides 1.4 million tokens — and a silent shift in the mix is how a
 * kiwipiepy upgrade would change the game without anyone noticing.
 */
function morphBreakdown(pool) {
  const inPool = new Map();
  const inDump = new Map();
  for (const w of rank.keys()) {
    const v = morph.get(w) ?? 'n/a';
    inDump.set(v, (inDump.get(v) ?? 0) + 1);
  }
  for (const w of pool) {
    const v = morph.get(w) ?? 'n/a';
    inPool.set(v, (inPool.get(v) ?? 0) + 1);
  }
  const rows = [];
  for (const v of ['clean', 'lemma', 'head', 'unk', 'infl', 'n/a']) {
    const seen = inDump.get(v) ?? 0;
    if (!seen) continue;
    const kept = inPool.get(v) ?? 0;
    rows.push(
      `  ${v.padEnd(5)} ${String(kept).padStart(7)} of ${String(seen).padStart(7)}` +
        ` = ${((100 * kept) / seen).toFixed(1)}%`,
    );
  }
  return rows;
}

function dictionaryCoverage(pool) {
  const rows = [];
  for (const pos of ['noun', 'verb', 'adj', 'adv', 'num', 'pron']) {
    const words = [...dictPos.keys()].filter((w) => dictPos.get(w).includes(pos));
    const inDump = words.filter((w) => rank.has(w));
    const guessable = inDump.filter((w) => pool.has(w));
    const pct = (a, b) => (b === 0 ? '  n/a' : `${((100 * a) / b).toFixed(1)}%`);
    rows.push(
      `  ${pos.padEnd(5)} ${String(guessable.length).padStart(6)} of ${String(words.length).padStart(6)}` +
        ` = ${pct(guessable.length, words.length)}   (${pct(guessable.length, inDump.length)} of the ${inDump.length} in the dump)`,
    );
  }
  return rows;
}

if (DRY_RUN) {
  const bySyllables = new Map();
  for (const w of keep) {
    const n = [...w].length;
    bySyllables.set(n, (bySyllables.get(n) ?? 0) + 1);
  }
  const kept = keep.size;
  console.log(`scanned    ${scanned} source tokens`);
  console.log(`eligible   ${kept} words (cap ${MAX_VOCAB})`);
  for (const n of [...bySyllables.keys()].sort((a, b) => a - b)) {
    console.log(`  ${n}-syl   ${bySyllables.get(n)}`);
  }
  console.log(`would be   ${((16 + kept * 4 + kept * DIMS) / 1048576).toFixed(1)} MB of vectors`);
  console.log(`plurals    ${plurals.length} X+들 forms dropped (base in the pool, not a headword)`);
  console.log(`no-reveal  ${noReveal.size} guessable-but-never-a-neighbour words`);
  console.log(`depth      ${deepDrops} non-dictionary tokens dropped past line ${HEURISTIC_DEPTH}`);
  console.log(`morphology ${morph.size} tokens tagged by Kiwi`);
  for (const row of morphBreakdown(keep)) console.log(row);
  console.log(`dictionary ${[...keep].filter((w) => dict.has(w)).length} of ${dict.size} allowlist words guessable`);
  for (const row of dictionaryCoverage(keep)) console.log(row);
  // The word list on its own, for coverage checks against an external dictionary.
  // Separate from data/vocab.json on purpose: that file is only valid alongside a
  // matching vectors.bin (invariant 15), and a measurement must not touch the set.
  if (process.env.ONDO_DRY_RUN_OUT) {
    await writeFile(path.resolve(process.env.ONDO_DRY_RUN_OUT), JSON.stringify([...keep]));
    console.log(`wrote      ${process.env.ONDO_DRY_RUN_OUT}`);
  }
  process.exit(0);
}

// ── pass 2: collect vectors for the chosen words ─────────────────────────────
const words = [];
const vectors = [];
for await (const line of sourceLines()) {
  const sp = line.indexOf(' ');
  if (sp <= 0) continue;
  const word = line.slice(0, sp);
  if (!keep.has(word)) continue;
  keep.delete(word); // guard against duplicate tokens in the dump

  const parts = line.slice(sp + 1).split(' ');
  if (parts.length < DIMS) continue;

  const v = new Float32Array(DIMS);
  let sum = 0;
  for (let i = 0; i < DIMS; i++) {
    const x = +parts[i];
    v[i] = x;
    sum += x * x;
  }
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) continue;
  for (let i = 0; i < DIMS; i++) v[i] /= norm;

  words.push(word);
  vectors.push(v);
}

// ── int8 quantisation, per-row scale ────────────────────────────────────────
// A normalised 300-d row has components around +-0.1, so one global scale would
// waste most of the int8 range. Per-row scaling holds cosine to ~3 decimals at
// a quarter of the float32 size.
const count = words.length;
const scales = new Float32Array(count);
const quants = new Int8Array(count * DIMS);

for (let r = 0; r < count; r++) {
  const v = vectors[r];
  let maxAbs = 0;
  for (let i = 0; i < DIMS; i++) {
    const a = Math.abs(v[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const step = maxAbs / 127;
  const off = r * DIMS;
  let qNorm = 0;
  for (let i = 0; i < DIMS; i++) {
    const q = Math.max(-127, Math.min(127, Math.round(v[i] / step)));
    quants[off + i] = q;
    qNorm += q * q;
  }
  // Store 1/||q|| rather than the quantisation step. Rounding leaves ||q|| * step
  // slightly off 1, so reusing the step as the dequantisation scale made rows
  // non-unit and let cos(a,a) reach 1.002 — similarities that could exceed 100%.
  // Normalising by the int8 norm makes each stored row exactly unit-length, so
  // cos(a,b) = sa * sb * dot(qa,qb) is a true cosine, guaranteed within [-1,1].
  scales[r] = qNorm > 0 ? 1 / Math.sqrt(qNorm) : 0;
}

const header = Buffer.alloc(16);
header.write('NOKV1\0\0\0', 0, 8, 'ascii');
header.writeUInt32LE(count, 8);
header.writeUInt32LE(DIMS, 12);

await writeFile(
  path.join(ROOT, 'data/vectors.bin'),
  Buffer.concat([header, Buffer.from(scales.buffer), Buffer.from(quants.buffer)]),
);
await writeFile(path.join(ROOT, 'data/vocab.json'), JSON.stringify(words));

const mb = (16 + count * 4 + count * DIMS) / 1048576;
console.log(`scanned    ${scanned} source tokens`);
console.log(`vocab      ${count} words`);
console.log(`vectors    data/vectors.bin  ${mb.toFixed(1)} MB`);
console.log(`  1-char   ${words.filter((w) => [...w].length === 1).length} (${mono.size} of them curated)`);
console.log(`answers    ${answers.size} curated, ${missingAnswers.length} not in dump`);
if (missingAnswers.length) console.log(`  missing: ${missingAnswers.join(' ')}`);
if (missingMono.length) console.log(`  1-char not in dump (${missingMono.length}): ${missingMono.join(' ')}`);
console.log(`plurals    ${plurals.length} X+들 forms dropped (base in the pool, not a headword)`);
console.log(`no-reveal  ${noReveal.size} guessable-but-never-a-neighbour words`);
if (missingNoReveal.length) console.log(`  no vector, so still revealable: ${missingNoReveal.join(' ')}`);
console.log(`depth      ${deepDrops} non-dictionary tokens dropped past line ${HEURISTIC_DEPTH}`);
// Coverage, not vocabulary size, is what says whether a build got better. Printed on
// the real build too, not just --dry-run, so a regression shows up in the one command
// anybody actually runs. `words` rather than `keep`: pass 2 drains keep as it goes.
const shipped = new Set(words);
console.log(`morphology ${morph.size} tokens tagged by Kiwi`);
for (const row of morphBreakdown(shipped)) console.log(row);
console.log(`dictionary ${words.filter((w) => dict.has(w)).length} of ${dict.size} allowlist words guessable`);
for (const row of dictionaryCoverage(shipped)) console.log(row);
if (answerDrops.length) {
  console.log(`shadowed   ${answerDrops.length} answers dropped (contain another answer):`);
  console.log(`  ${answerDrops.map((d) => `${d.dropped}<-${d.because}`).join(' ')}`);
}
console.log(`head       ${words.slice(0, 15).join(' ')}`);
console.log(`tail       ${words.slice(-15).join(' ')}`);
