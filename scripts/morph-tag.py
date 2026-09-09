#!/usr/bin/env python3
"""Tags every Hangul token in the FastText dump with a morphological verdict.

Input : data/raw/ko_full.vec       (frequency-ordered, "word v1 .. v300" per line)
Output: data/raw/morph.tsv         ("surface<TAB>verdict" per line)

Why this exists. FastText tokenises Korean by whitespace, so the dump is a pile of
surface forms with no part of speech: 났다, 났죠, 났을, 겁이, 위한, 미국인들이. Those
are harmless as guesses but they wreck the neighbour list that drives the rank
signal, and build-vocab.mjs used to fight them with tail regexes. A regex reads a
token's *shape*, and shape cannot separate 사용하지 from 아버지 — that false-positive
rate is what six of the regexes and their casualty tables were paying for.

Kiwi is a morphological analyser with a lexicon, so it answers the question the
regexes were guessing at. Two of its outputs carry the weight:

  * the tag sequence — a token whose parse contains a 조사 (J*), an 어미 (E*), the
    copula (VCP) or a verb/adjective-forming suffix (XSV/XSA) is an inflected form,
    not a word. 겁이 = 겁/NNG + 이/JKS. 났죠 = 나/VV + 었/EP + 죠/EF.
  * Token.oov — whether a single morpheme is a real lexicon entry or Kiwi's
    unknown-word guess. This is what no regex could ever do: 사서 comes back as
    lexicon entry 15144 and 치민 as entry 2, the out-of-vocabulary placeholder. It is
    the whole reason 사서/지도/보라/놀람 survive while 치민/겁이/위한 do not.

The five verdicts, and which of them build-vocab.mjs may overrule:

  clean   every morpheme is content (a noun, adverb, numeral, prefix or suffix).
          Covers compounds Kiwi splits but does not inflect: 알뜰폰 = 알뜰 + 폰,
          노동개혁 = 노동 + 개혁, 이어달리기.
  lemma   the plain dictionary form of a verb or adjective: 나다, 낫다, 오목하다.
          Kiwi tags the final 다 as an 어미, so this needs its own rule or every
          headword verb would read as an inflection. Checked in the n-best pass as
          well as the best parse, because Kiwi reads 나다 as 나/NP + 이/VCP + 다/EF
          ("it's me") first.
  head    Kiwi's best parse is an inflection but some analysis in its top 5 is a
          single non-oov lexicon headword covering the whole surface. 사서 is more
          often 사/VV + 어서/EC in running text than 사서/NNG, and both are true;
          this says the noun exists. Narrow on purpose — see the HEAD comment for
          why proper nouns are not admitted here.
  unk     Kiwi does not recognise the token and it holds no 조사 or 어미. Foreign
          transliterations and rare compounds: 타코야키, 그라피티, 홈트, 반다라나이케.
          An *existence* question, so the Wiktionary allowlist may overrule it.
  infl    the parse holds a 조사 or 어미 and none of the above rescued it. A
          *morphology* question, so nothing overrules it — see invariant 24.

Run via `npm run data:morph`. Needs `pip install kiwipiepy`.
"""

import os
import re
import sys

try:
    from kiwipiepy import Kiwi
except ImportError:
    sys.exit(
        "kiwipiepy is missing — install it with:\n"
        "  pip install kiwipiepy\n\n"
        "It is the morphological analyser this build step is; there is no fallback.\n"
        "See the header of this file for what it decides."
    )

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.environ.get("ONDO_VEC_SRC") or os.path.join(ROOT, "data/raw/ko_full.vec")
OUT = os.path.join(ROOT, "data/raw/morph.tsv")

# Tag every Hangul token the dump has. Deliberately not narrowed to what the current
# build-vocab settings would keep: HEURISTIC_DEPTH and the syllable window are knobs
# people turn, and a cache keyed to one setting is a cache that silently goes stale.
# 1-6 syllables covers the curated monosyllables too.
HANGUL = re.compile(r"^[가-힣]{1,6}$")

# Kiwi appends an irregular-stem marker to some tags: VA-I, VV-R, XSA-I. The
# distinction is about conjugation, never about whether the token is a word, so
# every rule here reads the base tag.
def base(tag):
    return tag.split("-")[0]


# Morphemes that carry meaning on their own or build a compound. A parse made only of
# these is a word, however many pieces it has.
CONTENT = {
    "NNG", "NNP", "NNB", "NR", "NP",   # nouns, numerals, pronouns
    "MAG", "MAJ", "MM", "IC",          # adverbs, adnominals, interjections
    "XPN", "XSN", "XR",                # prefixes, noun suffixes, roots
    "SL", "SH", "SN",                  # Latin, Hanja, digits
}

# The two shapes a plain dictionary form can have before its final 다: a bare
# verb/adjective stem (나 + 다, 낫 + 다), or a root the suffix 하/되/시키 turns into one
# (능숙 + 하 + 다, 오목 + 하 + 다). Spelling the shape out rather than allowing any run
# of stem tags matters: "any stem" let 것보다 through as 것/NNG + 보/VV + 다/EF, which
# is a clause, and the same hole admitted 무엇보다 and 생각보다 (both really 보다/JKB).
VERB_STEM = {"VV", "VA", "VX"}
DERIVABLE = {"NNG", "NNP", "XR", "MAG"}
DERIVER = {"XSV", "XSA"}

# Tags a single-morpheme lexicon entry may carry to count as a headword. Excludes
# verb and adjective stems: 사서 as 사/VV is the verb 사다, not a noun, and admitting
# bare stems would let every conjugation base in.
#
# NNP is excluded too, and that one is not obvious. NNP is Kiwi's proper-noun
# *guesser*, and unlike NNG it reports oov=False for surfaces it has never seen, so
# the oov check below cannot filter it. Down the n-best list Kiwi will happily offer
# "the whole surface is a proper noun" for anything: 사이에서, 명이, 말도, 이상이,
# 하나로, 유명한, 인한. With NNP in this set that rescued 5275 inflections. Nothing
# real is lost — a genuine proper noun (고갱, 서울, 삼성전자, 제주도) parses as a
# single NNP on the *best* analysis, which `clean` already keeps, and this rule only
# ever sees tokens whose best parse was an inflection.
HEAD = {"NNG", "NR", "MAG", "MAJ", "IC", "XR"}

# The tags that make a parse an inflection rather than a word.
INFLECTIONAL = {"VCP", "VCN", "XSV", "XSA"}


def inflectional(tag):
    t = base(tag)
    return t.startswith("J") or t.startswith("E") or t in INFLECTIONAL


def clean(toks):
    # A lone out-of-vocabulary morpheme is Kiwi saying "no idea", not "this is a
    # noun". Without this check every unknown token would pass as a clean NNG.
    if len(toks) == 1 and toks[0].oov:
        return False
    return all(base(t.tag) in CONTENT for t in toks)


def lemma(toks):
    if len(toks) < 2 or toks[-1].form != "다" or base(toks[-1].tag) not in ("EF", "EC"):
        return False
    # A morpheme Kiwi restored rather than read has len 0 — the surface never contained
    # it. That is how the copula shows up in 열쇠다 (열쇠 + 이/VCP·len 0 + 다), and down
    # the n-best list Kiwi offers the same shape with 하/XSA in the copula's place, which
    # is exactly the NNG + XSA + 다 pattern below. So 열쇠다 and 카드다 read as lemmas and
    # sat at #1 and #7 of their own answer's ladder. A real 하 is spelled: 능숙하다 gives
    # 하/XSA len 1.
    if any(t.len == 0 for t in toks):
        return False
    stem = [base(t.tag) for t in toks[:-1]]
    if len(stem) == 1:
        return stem[0] in VERB_STEM
    return len(stem) == 2 and stem[0] in DERIVABLE and stem[1] in DERIVER


# Second chance for a token whose best parse read as an inflection. Kiwi ranks by
# corpus likelihood, and for a word that is *also* spelled like an inflection the
# inflection usually wins — 사서 is more often 사/VV + 어서/EC than 사서/NNG, and 나다
# is more often 나/NP + 이/VCP + 다/EF ("it's me") than the verb 나다. Both readings
# are true; the question here is only whether the word reading exists at all, so any
# analysis in the top 5 counts.
def rescue(kiwi, w):
    for toks, _score in kiwi.analyze(w, top_n=5):
        if len(toks) == 1 and toks[0].form == w and not toks[0].oov and base(toks[0].tag) in HEAD:
            return "head"
        if lemma(toks):
            return "lemma"
    return None


def main():
    if not os.path.exists(SRC):
        sys.exit(
            f"missing {os.path.relpath(SRC, ROOT)} — download the FastText dump first; "
            "see 'Rebuilding the word data' in README.md"
        )

    seen = []
    have = set()
    # errors="replace" rather than strict: the dump holds a handful of invalid UTF-8
    # sequences, and Node's readline substitutes U+FFFD for them too, so this keeps
    # both readers seeing the same tokens. A mangled token never matches HANGUL.
    with open(SRC, encoding="utf-8", errors="replace") as fh:
        next(fh, None)  # "2000000 300" header
        for line in fh:
            sp = line.find(" ")
            if sp <= 0:
                continue
            w = line[:sp]
            if w in have or not HANGUL.match(w):
                continue
            have.add(w)
            seen.append(w)
    print(f"read       {len(seen)} distinct Hangul tokens from {os.path.relpath(SRC, ROOT)}", flush=True)

    kiwi = Kiwi(num_workers=os.cpu_count() or 4)

    # One batched pass settles most tokens. Only what it rejects needs the n-best
    # lookup, which is ~40x slower per token.
    verdict = {}
    contested = []
    for w, toks in zip(seen, kiwi.tokenize(seen)):
        if clean(toks):
            verdict[w] = "clean"
        elif lemma(toks):
            verdict[w] = "lemma"
        else:
            contested.append((w, toks))
    print(f"batch      {len(verdict)} settled, {len(contested)} need the lexicon lookup", flush=True)

    for w, toks in contested:
        rescued = rescue(kiwi, w)
        if rescued:
            verdict[w] = rescued
        elif any(inflectional(t.tag) for t in toks):
            verdict[w] = "infl"
        else:
            verdict[w] = "unk"

    with open(OUT, "w", encoding="utf-8") as fh:
        for w in seen:
            fh.write(f"{w}\t{verdict[w]}\n")

    counts = {}
    for v in verdict.values():
        counts[v] = counts.get(v, 0) + 1
    print(f"wrote      {os.path.relpath(OUT, ROOT)}")
    for v in ("clean", "lemma", "head", "unk", "infl"):
        n = counts.get(v, 0)
        print(f"  {v:6}   {n:7} ({100 * n / len(seen):.1f}%)")


if __name__ == "__main__":
    main()
