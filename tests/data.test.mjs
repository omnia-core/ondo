// Invariants on the committed data files.
//
// The build pipeline is offline and only re-run when answers.txt changes, so a
// bad rebuild would otherwise ship silently and only show up as a weird puzzle
// weeks later. These assertions are the gate: they check the properties the
// game depends on rather than exact counts, so appending answers doesn't break
// them but a broken build does.

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadVectors } from '../lib/vectors.mjs';
import { parseAnswerFile, resolveAnswers } from '../lib/answers.mjs';
import { selfForms } from '../lib/morph.mjs';
import { LADDER_SIZE } from '../lib/puzzle.mjs';
import { ROOT } from './helpers/server.mjs';

const DATA = path.join(ROOT, 'data');
const read = (f) => readFileSync(path.join(DATA, f), 'utf8');

// Both build inputs, not shipped files: they live under the gitignored data/raw/ and
// are only on a machine that has run `npm run data:dict` / `npm run data:morph`.
// Every assertion that reads one returns early when it is absent.
const DICT_SRC = path.join(DATA, 'raw/ko-dictionary.tsv');
const MORPH_SRC = path.join(DATA, 'raw/morph.tsv');

/**
 * The Kiwi verdict per surface form, or null when data/raw/morph.tsv is absent
 * (it is gitignored — only a rebuild box has it).
 */
function verdicts() {
  if (!existsSync(MORPH_SRC)) return null;
  const map = new Map();
  for (const line of readFileSync(MORPH_SRC, 'utf8').split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) map.set(line.slice(0, tab), line.slice(tab + 1));
  }
  assert.ok(map.size > 1e6, `only ${map.size} tokens tagged — morph.tsv looks truncated`);
  return map;
}

let V, schedule, answers, mono, forbidden;

before(() => {
  V = loadVectors(DATA);
  schedule = JSON.parse(read('schedule.json'));
  answers = resolveAnswers(parseAnswerFile(read('answers.txt'))).answers;
  mono = parseAnswerFile(read('monosyllables.txt'));
  forbidden = parseAnswerFile(read('function-words.txt'));
});

describe('vocab.json / vectors.bin', () => {
  test('the vocabulary is large enough to be playable', () => {
    // A truncated rebuild is the realistic failure; this catches it loudly.
    assert.ok(V.count > 70000, `vocab is only ${V.count} words — rebuild failed?`);
  });

  test('has no duplicate words', () => {
    assert.equal(new Set(V.words).size, V.words.length);
  });

  test('every word is Hangul only, 1-8 syllables', () => {
    // 7 and 8 are dictionary-only: build-vocab.mjs's own HANGUL test stops at 6,
    // because past that the *undictionaried* dump is run-together phrases. A
    // dictionary headword bypasses it, and there are ~107 of those —
    // 오스트레일리아, 남아프리카공화국, 스테인드글라스, 크리스마스이브.
    for (const w of V.words) {
      assert.match(w, /^[가-힣]{1,8}$/, `unexpected vocabulary entry: ${JSON.stringify(w)}`);
    }
  });

  test('is ordered by descending source frequency', () => {
    // build-vocab.mjs relies on this for the particle-peeling comparison, and
    // pick-answers.mjs surfaces it in --audit. Spot-check that very common
    // words precede obscure ones.
    const rank = (w) => V.index.get(w);
    assert.ok(rank('호텔') < rank('고양이'), 'frequency ordering looks wrong');
    assert.ok(rank('여행') < rank('지우개'));
  });
});

describe('single-syllable allowlist', () => {
  test('monosyllables.txt contains only single syllables', () => {
    for (const w of mono) {
      assert.equal([...w].length, 1, `${w} is not one syllable`);
    }
  });

  test('has no duplicates', () => {
    assert.equal(new Set(mono).size, mono.length);
  });

  test('most of the allowlist made it into the vocabulary', () => {
    const present = mono.filter((w) => V.index.has(w));
    // A couple sit outside the top-250k dump slice (윷, 삯); a large shortfall
    // means the allowlist stopped being applied.
    assert.ok(
      present.length >= mono.length - 5,
      `only ${present.length}/${mono.length} allowlisted syllables are in vocab`,
    );
  });

  test('no function word is guessable', () => {
    // The real risk of allowing 1-char words: particles leaking in. If this
    // fails, players can guess 을 and get a meaningless score.
    //
    // This used to assert the stronger "every 1-char word is on the allowlist",
    // which stopped being true when the Wiktionary allowlist opened single
    // syllables up (삼, 늪, 흙, 볕, 삵 are guessable and nobody curated them). The
    // property that actually mattered was always this one, and the allowlist was
    // standing in for it.
    const strays = V.words.filter((w) => forbidden.includes(w));
    assert.deepEqual(strays, [], `function words in vocab: ${strays.join(' ')}`);
  });

  test('the denylist is not contradicted by the allowlist', () => {
    // build-vocab.mjs throws on this rather than silently dropping the word, so
    // the assertion here is really about the two files staying consistent when
    // somebody edits one of them without running a rebuild.
    const both = mono.filter((w) => forbidden.includes(w));
    assert.deepEqual(both, [], `in both monosyllables.txt and function-words.txt: ${both.join(' ')}`);
  });

  test('single syllables are a small, mostly uncurated slice of the vocabulary', () => {
    // Two failure modes, one on each side. A collapse back towards `mono.length`
    // means the dictionary allowlist stopped being applied to 1-char words; a
    // blow-up means the nominal-part-of-speech gate in basicFilter came off and
    // verb stems and adverbs (봐, 줘, 꼭, 늘) are back in.
    const ones = V.words.filter((w) => [...w].length === 1);
    assert.ok(ones.length > mono.length * 2, `only ${ones.length} single syllables — dictionary not applied?`);
    assert.ok(ones.length < 1200, `${ones.length} single syllables — is the POS gate still on?`);
  });

  test('the words from the original bug report are guessable', () => {
    for (const w of ['물', '불', '눈', '손', '발', '밤', '별', '산', '강', '집', '꽃', '책']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('the words from the coverage report are guessable', () => {
    // 나 and 삼 were the report: both are ordinary words a player types, and both
    // were unguessable — 나 because it was on the function-word denylist, 삼
    // because nobody had curated it. 늪 / 흙 / 볕 are the same gap, unreported.
    //
    // 총, 밖, 아래, 위 and 찌 came off the denylist later, in the same spirit: see the
    // neighbour table in data/function-words.txt. 총 is there knowingly — its vector
    // is 총계, not 권총 — because rejecting it outright reads as the game being broken.
    for (const w of ['나', '너', '삼', '늪', '흙', '볕', '총', '밖', '아래', '위', '찌']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });
});

describe('verbs and adjectives', () => {
  test('dictionary forms are guessable', () => {
    // A category the game did not have. VERBAL_TAIL in build-vocab.mjs drops any
    // 3+ syllable token ending in 다, which is every dictionary form longer than
    // 먹다 — so 먹다 and 자다 worked and 마시다 and 아름답다 did not, purely on length.
    // The Wiktionary allowlist is what tells the two apart.
    for (const w of ['마시다', '달리다', '아름답다', '기다리다', '먹다']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('conjugations are still not guessable', () => {
    // The allowlist admits headwords only. If a conjugation gets in, the tail
    // heuristics have been loosened rather than bypassed, and the ladders fill up
    // with 마셨는데 / 마시면 / 마시던.
    for (const w of ['마셨습니다', '아름다웠던', '달렸으니까']) {
      assert.ok(!V.index.has(w), `${w} should not be guessable`);
    }
  });

  test('do not crowd the ladders of noun answers', () => {
    // The reason to measure rather than assume: the top 10 is the 🌋 불타는 band,
    // and spending it on a part of speech the answer can never be would be a
    // regression. Measured at 0.02 verb/adj entries per answer's top 10 when this
    // shipped, and the ones that appear are good neighbours (불다 for 바람, 깊다 for
    // 뿌리). The bar is deliberately loose — it catches a collapse, not drift.
    const sample = schedule.answers.slice(0, 40).map((a) => a.word);
    let verbal = 0;
    for (const w of sample) {
      verbal += V.nearest(V.index.get(w), 10).filter((n) => n.word.endsWith('다')).length;
    }
    assert.ok(verbal / sample.length < 1, `${(verbal / sample.length).toFixed(2)} 다-forms per top 10`);
  });
});

describe('the merged dictionary', () => {
  test('the TSV carries a source column', () => {
    // The third column is the trust tier, and build-vocab.mjs cannot work without
    // it. A two-column file means data/raw/ko-dictionary.tsv was written by an
    // older build-dictionary.mjs, which is a silent wrong-answer bug rather than a
    // crash: every mecab and okt word would be promoted to Wiktionary's tier and
    // 위한 / 등이 / 수가 would become guessable. build-vocab.mjs throws on it; this
    // asserts the file on disk is the new shape in the first place.
    if (!existsSync(DICT_SRC)) return; // gitignored — only present on a rebuild box
    const first = readFileSync(DICT_SRC, 'utf8').split('\n', 1)[0];
    assert.equal(first.split('\t').length, 3, `dictionary row is not 3 columns: ${first}`);
  });

  test('words only the merged sources have are guessable', () => {
    // Wiktionary alone did not have these; mecab-ko-dic and open-korean-text do.
    // This is the whole point of the merge, and the failure it prevents is a player
    // typing an ordinary word and being told it does not exist.
    for (const w of ['저작권자', '세숫대야', '가계부', '옷가지', '관광지', '고지서']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('a dictionary entry does not overrule the morphology', () => {
    // mecab-ko-dic is a *tokeniser* dictionary: "NNG" means "occupies a noun slot",
    // so it lists all of these as general nouns. They are inflections and glued
    // particle forms, and the only thing keeping them out is that an `infl` verdict
    // in data/raw/morph.tsv is final — see invariant 24. The dictionary decides
    // whether a word exists, never whether a surface form is a word.
    for (const w of ['위한', '가능한', '당신은', '인간의', '등이', '있었다', '많은']) {
      assert.ok(!V.index.has(w), `${w} should not be guessable`);
    }
  });

  test('the price of that: real nouns Kiwi has no entry for', () => {
    // The cost is real and this test states it rather than hiding it. All three are
    // dictionary nouns in all three sources, and all three are spelled like an
    // inflection Kiwi does know: 부인과 = 부인 + 과/JKB, 감열지 = 감 + 열/VV + 지/EF,
    // 펴낸이 = 펴내 + ㄴ/ETM + 이. Kiwi has no lexicon entry for the noun reading, so
    // the n-best rescue finds nothing and `infl` stands.
    //
    // No source-trust rule can recover them: 부인과 and 펴낸이 are listed by all
    // three dictionaries (`kmo`) and so are 우린 and 오빤. Admitting them means
    // admitting those.
    //
    // The loss is narrow because the common twin of each pair survives on its own
    // Kiwi entry — that is what the assertions below are for. If a future rule
    // recovers 부인과 without re-admitting 우린, delete this test happily.
    for (const w of ['부인과', '감열지', '펴낸이']) {
      assert.ok(!V.index.has(w), `${w} is a known casualty — if it is back, say so`);
    }
    for (const w of ['산부인과', '치과', '내과', '소아과', '지은이', '옮긴이']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('Wiktionary keeps its full bypass', () => {
    // The other side of that gate. HADA_TAIL's 한/할/함 and DEPENDENT between them
    // match these, and they are real words — 93 of them were nearly lost to a tier
    // split that applied those two rules to Wiktionary as well.
    for (const w of ['명함', '권한', '제한', '분할', '안과', '수도', '면도']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('long dictionary compounds are guessable', () => {
    // 7 and 8 syllables, past build-vocab.mjs's own HANGUL limit. Exactly the kind
    // of word somebody types out in full.
    for (const w of ['오스트레일리아', '남아프리카공화국', '크리스마스이브']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('newly admitted words do not crowd the ladders', () => {
    // Same bar as the verb/adj check above, for the same reason. Measured at 0.95
    // of the 10 slots per answer when the merge shipped, and the entries that show
    // up are good neighbours: 꿩과 and 산새 for 참새, 장농 for 옷장, 팽이치기 and
    // 쥐불놀이 for 연날리기, 고지서 and 차용증 for 영수증. The bar catches a collapse.
    const sample = schedule.answers.slice(0, 40).map((a) => a.word);
    let long = 0;
    for (const w of sample) {
      long += V.nearest(V.index.get(w), 10).filter((n) => [...n.word].length >= 7).length;
    }
    assert.ok(long / sample.length < 1, `${(long / sample.length).toFixed(2)} 7+-syllable entries per top 10`);
  });
});

describe('the whole dump, and the words the STOP list used to eat', () => {
  test('words from the far tail of the dump are guessable', () => {
    // These sit past line 1,000,000 in cc.ko.300 — they only exist in the pool
    // because build-vocab.mjs now reads the dump to its end. Rows past
    // HEURISTIC_DEPTH need dictionary membership, so the tail costs nothing in
    // junk: 98% of it is dropped and what survives is this.
    for (const w of ['콩나물밥', '기압골', '비행운', '종두법', '명당자리', '우스터소스']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('the words released from the STOP list are guessable', () => {
    // 기타 is the one that mattered: its vector is the instrument (밴조, 보컬,
    // 백킹), and a player guessing a guitar was told the word does not exist.
    // 역할 and 대상 are ordinary nouns. 가지 goes in on 총's terms — the counter
    // reading holds the vector, which makes it unhelpful, not broken.
    for (const w of ['기타', '역할', '대상', '가지']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('the free-standing words the second audit released are guessable', () => {
    // The report was `"만약" "다시" are not guessable`, and behind those sat another
    // 58. Every one is in all three dictionaries and Kiwi-clean, and the reason
    // recorded for rejecting them was about ladder noise, not about wordhood — so
    // they moved to data/no-reveal.txt, which answers the ladder question on its own.
    // If any of these is rejected again, the game is back to telling a player that an
    // everyday word does not exist.
    for (const w of ['만약', '다시', '우리', '매우', '정말', '누구', '어디', '언제',
                     '필요', '정도', '자신', '경우', '사용', '함께', '모두']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('the bound half of the STOP list is still rejected', () => {
    // What stayed, and why it is a different question from the words above: these
    // cannot be typed as a standalone guess at all. 있다 and 하지만 are grammar, 때문
    // and 위해 are bound nouns that need a modifier, 모든 and 여러 are 관형사, and
    // 어떻게 / 은은 are the inflected forms the second audit added.
    for (const w of ['있다', '하지만', '때문', '위해', '모든', '여러', '으로', '했다',
                     '어떻게', '이렇게', '은은', '그죠']) {
      assert.ok(!V.index.has(w), `${w} should not be guessable`);
    }
  });
});

// ONDO-21, then ONDO-26. Six tail regexes used to guess at this from a token's
// *shape*, which cannot separate 사용하지 from 아버지; they were replaced on 2026-09-04
// by Kiwi, which has a lexicon (scripts/morph-tag.py). The outcome assertions below
// outlived the rule they were written against and are kept as outcomes: a player
// typing 전문가 or 소아과 must not be told it is not a word, whatever decides that.
describe('nouns whose last syllable looks like a particle', () => {

  test('the headwords from the report are guessable', () => {
    // The exact list the card was filed with. 탐험가 is a scheduled answer, and 모험가 —
    // the single best guess a player could make on its day — was being rejected.
    for (const w of [
      '전문가', '소설가', '만화가', '모험가', '정치가', '사업가', '건축가',
      '소아과', '정신과', '피부과', '무인도', '설계도', '가속도', '등산로',
      '산책로', '전문의', '늙은이', '그저께', '초가을', '절대로',
    ]) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('the medical departments are all guessable, long and short', () => {
    // The tell that this was a bug rather than a boundary, and the reason it is a
    // separate test: 치과 / 안과 / 내과 / 외과 always worked and 소아과 / 정신과 / 피부과
    // did not, purely because the first four are 2 syllables and took a branch where
    // 과 was deliberately absent. Same word class, opposite outcome, decided by
    // length — which is what a player sees when they are told 정신과 is not a word one
    // guess after 내과 scored.
    //
    // 부인과 was on this list and is now a known casualty — see 'the price of that'
    // above. 산부인과 covers the guess.
    for (const w of ['치과', '안과', '내과', '외과', '소아과', '정신과', '피부과', '산부인과']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('the word classes nobody thought to report are guessable', () => {
    // Nothing on the card names these, and they are the larger half of the loss.
    // `보다` was in PARTICLES, so every -어보다 verb was peeled to its first two
    // syllables and dropped: 살펴보다 -> 살펴. Same for the -이 person nouns. Kiwi keeps
    // them for a better reason than the bypass did: 살펴보 is a VV stem and 다 its
    // ending, which is the `lemma` verdict, and 지은이 is a lexicon entry outright.
    for (const w of ['살펴보다', '찾아보다', '돌아보다', '쳐다보다', '들여다보다', '알아보다']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
    for (const w of ['젊은이', '늙은이', '옮긴이', '지은이', '딸아이']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('particle-attached junk is still not guessable', () => {
    // The failure the whole rule exists to prevent, stated as what a player sees: a
    // ladder full of 간식을 / 간식은 / 간식의 instead of words. 화가 shipped as #246 with
    // 난 and 나신 in its top 10, which is how ONDO-26 was found.
    for (const w of ['간식을', '학교에서', '사람들과', '전문가를', '소아과의', '봄에', '눈을']) {
      assert.ok(!V.index.has(w), `${w} should not be guessable`);
    }
    // Verb conjugations, the other half. Only the plain 다 form is a word.
    for (const w of ['났다', '났죠', '났을', '샀다', '팔면', '보니', '위한', '나는', '겁이']) {
      assert.ok(!V.index.has(w), `${w} should not be guessable`);
    }
    // 보다 is absent on purpose and from a different list: it is also the comparative
    // 조사, so data/function-words.txt denies it (invariant 24 — denylists last).
    for (const w of ['나다', '사다', '팔다', '일어나다', '살펴보다']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('nothing in the pool holds a 조사 or an 어미', () => {
    // The invariant the six regexes were reaching for and never got: not "few
    // inflections leak" but "an `infl` verdict is final", which is what makes
    // invariant 24 a tier rather than a pile of heuristics. 955246 of the dump's
    // 1423068 Hangul tokens carry it.
    //
    // The curated monosyllables are the documented exception. 넌 / 펌 / 옴 / 씰 parse
    // as 너 + 는 and 피 + 음, and they are in the pool because a human put them in
    // data/monosyllables.txt — invariant 4 keeps them guessable and unanswerable.
    const morph = verdicts();
    if (!morph) return; // gitignored — only present on a rebuild box
    const leaked = V.words.filter((w) => morph.get(w) === 'infl' && !mono.includes(w));
    assert.deepEqual(leaked, [], `${leaked.length} inflections in the pool: ${leaked.slice(0, 30).join(' ')}`);
  });

  test('a copula clause is not a dictionary form', () => {
    // 열쇠다 sat at #1 of 열쇠's own ladder and 카드다 at #7. Kiwi's best parse is
    // 열쇠 + 이/VCP + 다, an `infl`, but down the n-best list it offers the same shape
    // with 하/XSA where the copula was — NNG + XSA + 다, which is the shape 능숙하다 has,
    // so the lemma rule accepted it. The tell is that the restored morpheme has len 0:
    // the surface never contained a 하. Real derived forms spell theirs.
    for (const w of ['열쇠다', '카드다', '학생이다', '집이다']) {
      assert.ok(!V.index.has(w), `${w} is a clause, not a word`);
    }
    for (const w of ['능숙하다', '오목하다', '공부하다', '나다', '낫다']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('an unrecognised word still needs a dictionary to get in', () => {
    // The other tier. `unk` is Kiwi saying "no idea", which is an *existence*
    // question, so the dictionary overrules it — that is how 타코야키 and 홈트 are
    // guessable. It must not be a free pass: 8924 of the dump's 132583 `unk` tokens
    // are in the pool, and every one of them has to be a dictionary entry.
    const morph = verdicts();
    if (!morph || !existsSync(DICT_SRC)) return; // gitignored
    const dict = new Set();
    for (const row of readFileSync(DICT_SRC, 'utf8').split('\n')) {
      const word = row.split('\t')[0];
      if (word) dict.add(word);
    }
    const protectedWord = new Set([...answers, ...mono]);
    const free = V.words.filter(
      (w) => morph.get(w) === 'unk' && !dict.has(w) && !protectedWord.has(w),
    );
    assert.deepEqual(free, [], `${free.length} unrecognised words got in for free: ${free.slice(0, 30).join(' ')}`);
  });

  test('at least 90% of the dump\'s dictionary nouns are guessable', () => {
    // The coverage floor, and the number this whole rewrite is spending. The old
    // regexes left 96.4% of the noun headwords that cc.ko.300 actually contains;
    // Kiwi leaves 93.1%, and the difference is 부인과 / 감열지 / 펴낸이 and about 4500
    // more like them, weighed against 955246 inflections that no longer pollute a
    // ladder. Denominator is "in the dump", not "in the dictionary" — a word absent
    // from cc.ko.300 has no vector and no filter can recover it.
    //
    // The floor is what matters here, not the exact figure: a rule that starts
    // rejecting a whole word class shows up as a coverage cliff, which is how the
    // first attempt at this (53.8% killed, all of them compound nouns Kiwi splits)
    // was caught.
    if (!existsSync(DICT_SRC)) return; // gitignored — only present on a rebuild box
    const morph = verdicts();
    if (!morph) return;
    let inDump = 0;
    let guessable = 0;
    for (const row of readFileSync(DICT_SRC, 'utf8').split('\n')) {
      const [word, pos] = row.split('\t');
      if (!word || !pos || !pos.split(',').includes('noun')) continue;
      if (!morph.has(word)) continue; // not in cc.ko.300 at all
      inDump += 1;
      if (V.index.has(word)) guessable += 1;
    }
    const share = guessable / inDump;
    assert.ok(share >= 0.9, `only ${(100 * share).toFixed(1)}% of ${inDump} in-dump dictionary nouns are guessable`);
  });
});

describe('answers.txt', () => {
  test('every answer is at least 2 syllables', () => {
    // 1-syllable nouns are too polysemous to be a fair answer (배 = boat /
    // stomach / pear share one vector). They stay guessable, never answerable.
    const short = answers.filter((w) => [...w].length < 2);
    assert.deepEqual(short, [], `single-syllable answers: ${short.join(' ')}`);
  });

  test('has no duplicates', () => {
    assert.equal(new Set(answers).size, answers.length);
  });

  test('no answer contains another answer', () => {
    // Otherwise each leaks the other on its day.
    for (const a of answers) {
      for (const b of answers) {
        if (a !== b) assert.ok(!a.includes(b), `${a} contains the answer ${b}`);
      }
    }
  });

  test('every answer is Hangul only', () => {
    for (const a of answers) assert.match(a, /^[가-힣]{2,6}$/, a);
  });

  test('the two answers dropped for a mixed vector stay dropped', () => {
    // Criterion 5 in data/answers.txt. FastText stores one vector per surface form,
    // so an answer spelled like an inflection gets a frequency-weighted blend of both
    // senses — and unlike a junk *token*, this is the answer's own vector, which no
    // filter can reach. 보라's top 10 was 9/10 about 보다 and 사서's was entirely about
    // 사다, so a player guessing 도서관 on 사서's day would be told they are cold.
    //
    // Not derivable from the Kiwi verdict: 화가 is `clean` and still wrong. It stays
    // because it was played as #246 (invariant 14), as does 지도 (#234) — that is why
    // this is a two-word list and not a rule.
    for (const w of ['사서', '보라']) {
      assert.ok(!answers.includes(w), `${w} is back in the answer pool — read npm run data:audit first`);
    }
  });
});

describe('schedule.json', () => {
  test('is non-empty and covers at least a year', () => {
    assert.ok(schedule.answers.length >= 365, `only ${schedule.answers.length} answers scheduled`);
  });

  test('every scheduled answer is in the vocabulary at the recorded index', () => {
    // If these drift, /api/guess scores against the wrong word entirely — the
    // single worst failure this project can have, and it is silent.
    for (const { word, index } of schedule.answers) {
      assert.equal(V.words[index], word, `schedule index ${index} should be ${word}`);
      assert.equal(V.index.get(word), index);
    }
  });

  test('has no duplicate answers', () => {
    const words = schedule.answers.map((a) => a.word);
    assert.equal(new Set(words).size, words.length);
  });

  test('the frozen prefix is the schedule that shipped', () => {
    // Invariant 14's guard used to be asserted here as `frozen >= puzzleNumberAt()`,
    // which made this suite a function of the wall clock: it went red on the first day
    // nobody rebuilt, on a checkout where nothing was wrong, and stayed red while the
    // gap widened. That is a staleness report, not a defect, and a test that cries
    // every morning is one nobody reads by the time it means something.
    //
    // The rule it was reaching for is about *rebuilding*, not about the repo at rest,
    // so it lives at the moment damage would happen — wouldRewriteLiveAnswer(), which
    // pick-answers.mjs calls before it writes and tests/lib.order.test.mjs pins from
    // both sides with a fixed clock.
    //
    // What is left here is the part that is genuinely a property of the committed
    // file: the frozen prefix names real, distinct answers in play order. A hand-edit
    // that pushes `frozen` past what the schedule can back is exactly what slipped
    // past the old assertion whenever the calendar happened to agree with it.
    const prefix = schedule.answers.slice(0, schedule.frozen);
    assert.equal(prefix.length, schedule.frozen, 'frozen runs past the end of the schedule');
    assert.equal(new Set(prefix.map((a) => a.word)).size, prefix.length, 'a word is published twice');
    for (const { word, index } of prefix) {
      assert.equal(V.words[index], word, `published slot ${word} points at ${V.words[index]}`);
    }
  });

  test('is a permutation of the answer pool', () => {
    // answers.txt is the pool; the play order is generated (see lib/order.mjs). So
    // the schedule may reorder it but must not add, drop or duplicate a word.
    assert.deepEqual(
      schedule.answers.map((a) => a.word).sort(),
      answers.filter((w) => V.index.has(w)).sort(),
    );
  });

  test('records the launch epoch', () => {
    assert.equal(schedule.epoch, '2026-01-01');
  });

  test('every answer’s plural is kept off its own ladder', () => {
    // Invariant 25, over all 555 answers. The plural half needs no analyser, so it
    // runs everywhere: 고양이들 was #3 on 고양이's ladder and 이웃들 #1 on 이웃's, and a
    // form this list misses is a form that leads that day's 정답과 가까운 단어.
    for (const { word, excl } of schedule.answers) {
      const plural = `${word}들`;
      if (!V.index.has(plural)) continue;
      assert.ok(excl?.includes(V.index.get(plural)), `${plural} is not excluded from ${word}`);
    }
  });

  test('every answer’s own forms are recorded, exactly', () => {
    // The whole rule, recomputed from lib/morph.mjs against the shipped vocabulary —
    // the same call pick-answers.mjs makes. Catches a schedule built before a
    // vocabulary rebuild added a form, in either direction.
    const morph = verdicts();
    if (!morph) return; // gitignored — only present on a rebuild box
    for (const { word, excl } of schedule.answers) {
      const want = selfForms(word, V.index, morph)
        .map((w) => V.index.get(w))
        .sort((a, b) => a - b);
      assert.deepEqual(excl ?? [], want, `${word}: expected ${want.map((i) => V.words[i]).join(' ')}`);
    }
  });

  test('a recorded form is a real word that is not the answer', () => {
    for (const { word, index, excl } of schedule.answers) {
      for (const row of excl ?? []) {
        assert.notEqual(row, index, `${word} cannot exclude itself`);
        assert.ok(V.words[row].startsWith(word), `${V.words[row]} is not a form of ${word}`);
      }
    }
  });

  test('records how many days are published', () => {
    // The frozen prefix is what stops a rebuild renumbering a day someone has
    // already played. Without this field pick-answers.mjs would reshuffle from #1.
    assert.equal(typeof schedule.frozen, 'number');
    assert.ok(schedule.frozen >= 243, `frozen dropped to ${schedule.frozen}`);
    assert.ok(schedule.frozen <= schedule.answers.length);
  });
});

// Invariant 22. The answers must not cluster in time.
//
// answers.txt is curated in category blocks, and for the first 243 puzzles it was
// also played in that order, so the categories were played in runs: #241-249 were
// 냉장고, 세탁기, 텔레비전, 전화기, 컴퓨터, 자판기, 선풍기, 난로, 보일러. Measured over
// that region, the next day's answer landed inside today's top 1000 on 66.9% of days
// and the top 100 on 41.9% — so the best opening guess was always yesterday's answer,
// and a third of the ladder was free for anyone who played daily.
//
// Only checked from schedule.frozen onward. The published days cannot be fixed
// without renumbering puzzles players have already played, so their numbers are
// recorded here as the contrast rather than asserted away.
describe('answer spacing', () => {
  const WINDOW = 7;
  const FULL = process.env.ONDO_FULL === '1';

  /** Every pair of answers within WINDOW days of each other, from `from` onward. */
  function windowPairs(from) {
    const out = [];
    const A = schedule.answers;
    for (let i = Math.max(from, 1); i < A.length; i++) {
      for (let d = 1; d <= WINDOW && i - d >= 0; d++) {
        out.push({ slot: i + 1, agoDays: d, a: A[i], b: A[i - d] });
      }
    }
    return out;
  }

  test('no recent answer is a warm guess on a later day', () => {
    // The cheap form of the invariant: the mean similarity between answers played
    // within a week of each other must sit below the 0.179 random-pair baseline for
    // this pool. The exact per-answer rank check is the ONDO_FULL test below; this
    // one runs on every save and is what actually catches a bad regeneration.
    const pairs = windowPairs(schedule.frozen);
    const mean = pairs.reduce((s, p) => s + V.cosine(p.a.index, p.b.index), 0) / pairs.length;
    assert.ok(mean < 0.179, `mean within-week similarity ${mean.toFixed(3)} is at or above chance`);

    // No individual pair may be egregious either, or a single 겨울/가을 adjacency
    // could hide inside a good average.
    const worst = pairs
      .map((p) => ({ ...p, c: V.cosine(p.a.index, p.b.index) }))
      .sort((x, y) => y.c - x.c)[0];
    assert.ok(
      worst.c < 0.45,
      `#${worst.slot} ${worst.a.word} sits ${worst.agoDays}d after ${worst.b.word} at ${worst.c.toFixed(3)}`,
    );
  });

  test(`no answer is within the rank ladder of one played in the last ${WINDOW} days${FULL ? '' : ' (sampled)'}`, () => {
    // The exact invariant, and the one the game's own UI expresses: if a previous
    // answer falls inside today's top LADDER_SIZE it comes back with a rank number
    // next to it, which is the visible tell that the schedule is leaking.
    //
    // Needs the similarity at rank LADDER_SIZE for each answer, which is one full
    // 158k scan each — ~70s for all 557. Sampled by default, swept with ONDO_FULL=1.
    const A = schedule.answers;
    const need = new Set();
    for (const p of windowPairs(schedule.frozen)) {
      need.add(p.a.word);
      need.add(p.b.word);
    }
    const words = [...need];
    const step = FULL ? 1 : Math.ceil(words.length / 25);
    const checked = new Map();
    for (let i = 0; i < words.length; i += step) {
      const entry = A.find((a) => a.word === words[i]);
      const sims = V.similarityToAll(entry.index);
      const best = new Float64Array(LADDER_SIZE).fill(-2);
      for (let r = 0; r < sims.length; r++) {
        if (r === entry.index) continue;
        const s = sims[r];
        if (s <= best[LADDER_SIZE - 1]) continue;
        let j = LADDER_SIZE - 1;
        while (j > 0 && best[j - 1] < s) { best[j] = best[j - 1]; j--; }
        best[j] = s;
      }
      checked.set(entry.word, best[LADDER_SIZE - 1]);
    }

    const leaks = [];
    for (const p of windowPairs(schedule.frozen)) {
      const c = V.cosine(p.a.index, p.b.index);
      for (const [self, other] of [[p.a, p.b], [p.b, p.a]]) {
        const bar = checked.get(self.word);
        if (bar !== undefined && c >= bar) {
          leaks.push(`#${p.slot} ${other.word} is inside ${self.word}'s top ${LADDER_SIZE} (${p.agoDays}d apart)`);
        }
      }
    }
    assert.deepEqual(leaks.slice(0, 10), [], `${leaks.length} spacing leaks`);
  });

  test('the published region is the thing this replaced, and is left alone', () => {
    // Not a pass/fail on history — it cannot be changed. This pins the contrast so
    // the numbers in lib/order.mjs stay honest, and fails loudly if someone
    // "fixes" the old days and silently renumbers played puzzles.
    const old = windowPairs(0).filter((p) => p.slot <= schedule.frozen);
    const mean = old.reduce((s, p) => s + V.cosine(p.a.index, p.b.index), 0) / old.length;
    assert.ok(mean > 0.25, `published region now averages ${mean.toFixed(3)} — was it reordered?`);
  });
});

describe('words that contain an answer', () => {
  test('are guessable, because a rejection is the worse failure', () => {
    // This test asserted the exact opposite until 2026-09-02, and the reversal is
    // the point: invariant 2 used to drop all 11,796 of these so a warm score could
    // not spell the answer out. Reported as `how is "결혼식" not in the dictionary..`,
    // and the measurement backed the report — sharing syllables does not inflate
    // FastText similarity (오리/오리무중 8.0, 거리/거리끼다 2.6), so 결혼식's 55.4
    // against 결혼 is earned and rejecting it threw away a legitimately warm guess.
    //
    // The names here are chosen so each one is blocked by a *different* answer:
    // 결혼, 여행, 장례, 청소, 자동차.
    for (const w of ['결혼식', '신혼여행', '장례식', '청소기', '자동차산업']) {
      assert.ok(V.index.has(w), `${w} should be guessable`);
    }
  });

  test('the answers themselves are still guessable', () => {
    for (const a of answers) {
      assert.ok(V.index.has(a), `answer ${a} is not in the vocabulary`);
    }
  });

  test('but no answer contains another answer', () => {
    // The half of the old rule that stays, and it is not the same trade: here there
    // is no guess involved, so 지하철역's day would hand over 지하철 and vice versa
    // with nothing the player did. resolveAnswers() drops the longer of each pair.
    const set = new Set(answers);
    const pairs = [];
    for (const a of answers) {
      for (let len = 2; len < [...a].length; len++) {
        for (let i = 0; i + len <= [...a].length; i++) {
          const sub = [...a].slice(i, i + len).join('');
          if (set.has(sub)) pairs.push(`${a} contains ${sub}`);
        }
      }
    }
    assert.deepEqual(pairs, [], `answers containing other answers: ${pairs.join(', ')}`);
  });
});

describe('puzzle quality', () => {
  // A full scan of every answer means 557 passes over the 158k x 300 table, which
  // is ~24s — too slow to run on every save. Sample deterministically by default
  // and sweep everything with ONDO_FULL=1 (worth doing after editing answers.txt).
  const FULL = process.env.ONDO_FULL === '1';

  /** Top-1 and top-100 similarity, without nearest()'s full 158k sort. */
  function gradient(index) {
    const sims = V.similarityToAll(index);
    const best = new Float64Array(100).fill(-2);
    for (let i = 0; i < sims.length; i++) {
      if (i === index) continue;
      const s = sims[i];
      if (s <= best[99]) continue;
      let j = 99;
      while (j > 0 && best[j - 1] < s) {
        best[j] = best[j - 1];
        j--;
      }
      best[j] = s;
    }
    return { top1: best[0], top100: best[99] };
  }

  test(`every answer has a usable similarity gradient${FULL ? '' : ' (sampled)'}`, () => {
    // A flat or isolated answer makes an unplayable day. The thresholds here are
    // looser than the pick-answers --audit advisory ones: this is the hard floor
    // below which the puzzle is broken, not merely awkward.
    const all = schedule.answers;
    const step = FULL ? 1 : Math.ceil(all.length / 40);
    const sampled = all.filter((_, i) => i % step === 0);

    const bad = [];
    for (const { word, index } of sampled) {
      const { top1, top100 } = gradient(index);
      if (top1 < 0.25 || top1 - top100 < 0.03) {
        bad.push(`${word}(top1=${top1.toFixed(2)} gap=${(top1 - top100).toFixed(2)})`);
      }
    }
    assert.deepEqual(bad, [], `answers with no playable gradient: ${bad.join(' ')}`);
  });
});

// Invariant 19, from the other end. The data files are read at runtime with `fs`,
// so they only reach production if the build is told to carry them — and this is
// the one failure mode that cannot show up locally, because the files are simply
// *there* on a dev machine. Every guess 500s in production and nowhere else.
//
// Asserted against the config text rather than by importing it: next.config.mjs
// reads process.env at module load, and the point is to pin what is written down.
describe('the deployed bundle carries the data files', () => {
  const config = readFileSync(path.join(ROOT, 'next.config.mjs'), 'utf8');

  test('every file the runtime reads is declared in outputFileTracingIncludes', () => {
    // Taken from lib/, not listed by hand: these are the three files loadVectors()
    // and schedule() actually open, so a fourth one appearing in lib/ without a
    // matching declaration is what this is here to catch.
    const readAtRuntime = ['vectors.bin', 'vocab.json', 'schedule.json'];
    const lib = ['vectors.mjs', 'puzzle.mjs']
      .map((f) => readFileSync(path.join(ROOT, 'lib', f), 'utf8'))
      .join('\n');
    for (const f of readAtRuntime) {
      assert.ok(lib.includes(f), `lib/ no longer reads ${f} — update this list`);
      assert.ok(
        config.includes(`./data/${f}`),
        `${f} is read at runtime but missing from outputFileTracingIncludes`,
      );
    }
  });

  test('the FastText dumps are excluded from the trace', () => {
    // The tracer cannot resolve `path.join(process.cwd(), 'data')` statically and
    // falls back to the whole directory, which is 4.4 GB once data/raw/ exists.
    // Without this exclusion the 250 MB function limit is respected only because
    // .vercelignore happens to stop the upload — a different file, for a different
    // reason, that a future `vercel deploy` from a clean checkout would not need.
    assert.match(config, /outputFileTracingExcludes/);
    assert.match(config, /'\.\/data\/raw\/\*\*'/);
  });
});
