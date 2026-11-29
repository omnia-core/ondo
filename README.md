# Ondo (온도)

<img src="public/logo-lockup.svg" alt="Ondo" width="196" height="48">

A Korean daily word game in the vein of [Semantle](https://semantle.com) / 꼬맨틀. One
hidden word per day; every guess is scored by **how close its meaning is** to the
answer, not its spelling. Guess `냉장고` when the answer is `세탁기` and you get
58.43 — 2nd closest word out of 143,754.

Built to be played *while you work*: no timer, no guess limit, progress persists in
the tab, and the board is a quiet table of text and numbers rather than something
that looks like a game.

Play it at **[ondo.omnia-core.com](https://ondo.omnia-core.com)**.

```
◜◝ Ondo #242                               추측 5회

 순번  단어      유사도    순위                            온도
   5   세탁기    100.00     1위  ████████████████████  🌋 불타는
   3   냉장고     58.43     2위  ███████████████████·  🌋 불타는
   4   전화기     37.33    17위  ███████████·········  🔥 뜨거움
   2   기계       30.41    86위  ████████············  🌤️ 따뜻함
   1   고양이     11.33      —   ██··················  🧊 얼음
```

## Quick start

**The word data is not in this repository, so a fresh clone does not run yet.** Build it
first — [Rebuilding the word data](#rebuilding-the-word-data), which is a 1.2 GB
download and four build steps — then:

```bash
npm install
npm run test:setup   # one-off: downloads Chromium for the browser tests
npm run dev          # http://localhost:3000
npm test             # everything: types, unit, HTTP API, browser
```

Four suites need no word data and pass on a bare clone:

```bash
npm run test:types
node --test tests/lib.order.test.mjs tests/lib.answers.test.mjs \
            tests/css.contrast.test.mjs tests/logo.test.mjs
```

Jump to: [Architecture](#architecture) · [Rebuilding the word
data](#rebuilding-the-word-data) · [Testing](#testing)

## How it plays

- A new word at **midnight KST**. The page counts down and reloads itself on rollover.
- Every guess returns a cosine similarity (0–100) against the answer's word vector.
- If a guess is among the answer's **1000 nearest words**, it also gets a rank. A rank
  appearing is what makes the game solvable rather than a shot in the dark — but the
  ladder's tail is nearly flat, so the help text says what a rank is actually worth: a
  three-digit rank means the direction is right, and 정답 근처 starts at 🔥 뜨거움. `1위`
  is not the answer either; it is the closest *other* word.
- Temperature tiers are computed from **rank, not raw similarity**, because peak
  similarity varies a lot per answer: `겨울` has a neighbour at 0.77 while `지우개` tops
  out at 0.38. Ranking against the day's own neighbours self-normalises, so the
  temperature means the same thing every day. The bands are ranks over the whole
  143,754-word vocabulary:

  | 🧊 얼음 | ❄️ 차가움 | 💧 미지근 | 🌤️ 따뜻함 | 🔥 뜨거움 | 🌋 불타는 |
  | --- | --- | --- | --- | --- | --- |
  | 75,001+ | 75,000위 안 | 25,000위 안 | 1,000위 안 | 100위 안 | 10위 안 |

  The two cold boundaries are fractions of the pool (~13% and ~38%) rather than fixed
  ranks, so they move when the vocabulary does. 따뜻함 begins exactly where the rank
  column does, so "a rank appeared" and "the temperature rose" are one event. The
  client renders the whole table from `/api/puzzle`, so the in-game help text cannot
  drift out of step with the data.
- The **순번** column is which guess a word was. The table sorts hottest-first, so
  without it the order you tried things in is not recoverable from the board.
  Re-guessing a word costs no guess and keeps the number it already had.
- Answers played **within a week of each other are never warm against one another**, so
  opening with yesterday's answer tells you nothing. See
  [Answer spacing](#answer-spacing).
- Share output is spoiler-free but not featureless: puzzle number, how the game ended
  and in how many guesses, the guess that first broke into the top 1,000 (or, on a
  giveup, the best rank reached), a downsampled strip of temperature emoji, and the
  link. No words, and no similarity percentages — a rank is a distance, a `88.4%` is a
  fingerprint another player can search their own list for.
- When the puzzle ends the outcome renders **at the top of the page**, where the input
  box was, and the page scrolls there once. With it, the answer's **ten nearest words**,
  listed with their similarity. That list is the only teaching moment the game has: it
  answers "why was everything I tried cold?". The answer's own forms are not in it —
  고양이들 is not a fact about 고양이 — nor are words a Korean speaker would read as
  broken output, which are hand-listed in `data/no-reveal.txt`.

## Architecture

```
app/
  page.tsx              server shell — puts the ladder depth, pool size and tier
                        scale in the HTML so a crawler without JS reads real numbers
  game.tsx              game UI (client) — localStorage per puzzle number
  api/puzzle/route.ts   today's number + ladder depth + peak similarity
  api/guess/route.ts    scores one guess
  api/reveal/route.ts   give up
  layout.tsx            metadata, JSON-LD, the two analytics components
  robots.ts             generated robots.txt — allows the game, blocks /api/
  sitemap.ts            generated sitemap.xml — one URL, dated at KST midnight
  icon.svg              favicon, apple-icon.png, opengraph-image.png — generated
public/
  logo.svg              the mark, linked from the page header — generated
  logo-lockup.svg       mark + wordmark — generated
  llms.txt              the rules in prose, for answer engines
lib/
  vectors.mjs           int8 similarity engine (shared with scripts/)
  puzzle.mjs            KST rollover, answer schedule, rank ladder, tiers
  answers.mjs           answer parsing + containment rules
  order.mjs             play-order scheduling: spacing, seeded shuffle
  morph.mjs             reads morph.tsv; names the answer's own forms
data/                   not in this repository — see Quick start
  vectors.bin           143,754 × 300 int8 vectors (41.7 MB, you build it)
  vocab.json            the guessable word list    (2.5 MB, you build it)
  schedule.json         generated play order       (19 KB, holds every answer)
  answers.txt           curated answer pool — edit this (order is NOT play order)
  monosyllables.txt     curated 1-syllable nouns — edit this
  function-words.txt    denylist: never guessable, overrides everything
  no-reveal.txt         guessable, never a neighbour — edit this
  raw/morph.tsv         a Kiwi verdict per surface form (gitignored, cached, ~100s)
scripts/
  morph-tag.py          Kiwi over every token in the dump → a verdict per word
  build-vocab.mjs       FastText dump → vocab + vectors
  build-dictionary.mjs  3 dictionaries → the merged allowlist build-vocab.mjs reads
  pick-answers.mjs      validate answers, build schedule, --audit quality gate
  audit-answers.mjs     print the neighbour ladder of contested answers
  inspect-neighbors.mjs eyeball neighbours for any word
  audit-reveal.mjs      rank every reveal-list word by how likely it is to be junk
  build-logo.mjs        the logo, drawn from the tier palette in globals.css
tests/
  lib.*.test.mjs        similarity engine, puzzle/date logic, answer rules, play order
  data.test.mjs         invariants on the built data files
  api.test.mjs          HTTP against a real server, plus crawler routes and metadata
  ui.test.mjs           real browser: focus, IME, persistence, solve flow
  logo.test.mjs         the committed logo files match what the generator emits
```

**The answer never reaches the browser.** `/api/guess` scores server-side and returns
only similarity, rank, and tier. `schedule.json` contains the answers, so it stays
server-side — never import it into a client component. The answer's ten nearest words
are held to the same rule: ten words that close describe the answer, so they ride only
on a response that *ends* the puzzle — `/api/reveal`, or the one `/api/guess` response
where `solved` is true.

**No ML at runtime.** Similarity is a dot product over int8 vectors: rows are
L2-normalised, quantised, then given a per-row scale of `1/‖q‖` over their own int8
bytes, so `cos(a,b) = sa · sb · dot(qa,qb)` is a true cosine guaranteed to land in
`[-1, 1]`. A full scan is ~43M int8 multiply-adds — a few milliseconds. The 1000-word
ladder is computed once per day and cached in module scope. That is why the whole game
deploys as a stateless serverless function with no database.

## Rebuilding the word data

**This section is not optional here — it is how you get a runnable checkout.** `data/`
is absent on purpose: `schedule.json` maps every puzzle number to its answer and
`answers.txt` is the whole 555-word candidate pool, so shipping either would hand every
future day's word to anyone who cloned the repo — the same thing `public/llms.txt` asks
answer engines not to do. Build a vocabulary from the FastText dump, curate your own
`answers.txt`, and the game runs against those.

Nothing the steps below download is redistributed either: they are derived copies of
other people's corpora, and `vectors.bin` and `vocab.json` are the artifacts built from
them.

**`data/raw/` is disposable.** It reaches ~4.5 GB, the game never reads it, and the full
test suite passes without it. Delete it whenever you want the disk back and re-run these
steps on a machine that needs to rebuild. What you keep afterwards is ~44 MB of `data/`,
which is everything the game needs.

**1. Get the vectors.** All 2M rows of FastText's Korean vectors, 1.18 GB of download:

```bash
mkdir -p data/raw
curl -sL https://dl.fbaipublicfiles.com/fasttext/vectors-crawl/cc.ko.300.vec.gz \
  | gzip -dc > data/raw/ko_full.vec                          # ~4.5 GB, gitignored
```

**2. Get the dictionaries.** Three of them, merged into one build-time allowlist:

```bash
# Wiktionary, via Kaikki — CC BY-SA 3.0
curl -sL https://kaikki.org/dictionary/Korean/kaikki.org-dictionary-Korean.jsonl \
  -o data/raw/kaikki-ko.jsonl                               # ~190 MB, gitignored

# mecab-ko-dic 2.1.1 — Apache 2.0. Unpacked whole, then the CSVs flattened:
# --wildcards and --one-top-level are GNU tar only, and macOS ships bsdtar.
mkdir -p data/raw/mecab /tmp/mecab-ko-dic
curl -sL https://bitbucket.org/eunjeon/mecab-ko-dic/downloads/mecab-ko-dic-2.1.1-20180720.tar.gz \
  | tar xz -C /tmp/mecab-ko-dic --strip-components=1
find /tmp/mecab-ko-dic -name '*.csv' -exec cp {} data/raw/mecab/ \;

# open-korean-text — Apache 2.0. The repo splits the lists one directory per part of
# speech; the build reads data/raw/okt/*.txt flat, so the four are flattened into one.
mkdir -p data/raw/okt
git clone --depth 1 https://github.com/open-korean-text/open-korean-text /tmp/okt
U=/tmp/okt/src/main/resources/org/openkoreantext/processor/util
cp "$U"/noun/*.txt "$U"/verb/*.txt "$U"/adjective/*.txt "$U"/adverb/*.txt data/raw/okt/

npm run data:dict                                           # → ko-dictionary.tsv
```

**3. Tag the morphology.** FastText tokenises Korean by whitespace, so the dump is a
pile of surface forms with no part of speech: 났다, 났죠, 겁이, 위한, 미국인들이. Those
are harmless as guesses but they wreck the neighbour ladder the whole rank signal rests
on. Kiwi, a morphological analyser with a real lexicon, decides which forms are words:

```bash
pip install kiwipiepy                                       # ~40 MB with its model
npm run data:morph                                          # → data/raw/morph.tsv, ~100s
```

Of the dump's 1,423,068 distinct 1–6 syllable Hangul tokens, **955,246 hold a 조사 or an
어미** and are dropped. `morph.tsv` depends only on the dump, so it is cached —
`rebuild-data.sh` reuses it, and you delete it when a rule in `morph-tag.py` changes.

The division of labour is by *question*: the analyser owns morphology, the dictionary
owns existence, and the denylists in `data/function-words.txt` and `data/no-reveal.txt`
decide last. Each of those files has a header recording what it holds and why.

**4. Build**, in this order:

```bash
npm run data:vocab              # → vectors.bin + vocab.json
npm run data:answers -- --audit # → schedule.json, plus a quality report
npm run data:audit              # read the neighbour ladder of every contested answer
npm run data:check 고양이 김치   # inspect neighbours for specific words
npm run data:audit-reveal       # what a human should read before editing no-reveal.txt
ONDO_FULL=1 npm run test:unit   # confirm the rebuild kept every invariant
```

Always run `npm run data:answers` after `npm run data:vocab` — the schedule stores
vocabulary row indices, and a rebuild renumbers them. `tests/data.test.mjs` catches a
forgotten re-run, which otherwise scores every guess against the wrong word.

`data:answers` refuses to run if `frozen` does not already cover today's puzzle number,
because a rebuild that renumbers the live day rescores every guess a player has already
made against a word they never saw. Pass `--freeze <today>` once you have confirmed the
deployed answer is still in that slot; `POST /api/reveal` on production tells you what
it is.

`npm run data:vocab` prints coverage per part of speech — the share of the dictionary
words the dump actually has vectors for that ended up guessable (currently 93.1% of
nouns, 87.5% of verbs, 90.5% of adjectives). That, not vocabulary size, is the number a
change to the pipeline has to move.

### Curating answers

`data/answers.txt` is the file you actually maintain — one word per line, `#` for
comments. Currently **576 lines → 555 accepted**, about 1.5 years of daily puzzles.

**The order of that file is not the play order.** It is grouped by category (동물, 음식,
집·사물 …) so a human can maintain 550 words; the play order is generated by
`lib/order.mjs`. Appending is safe and never renumbers a published puzzle. **Deleting is
not** — removing an already-published answer fails the build, because every day after it
would shift.

`--audit` flags answers whose similarity gradient makes for a bad puzzle:

| flag | meaning |
| --- | --- |
| `isolated` | top1 < 0.35 — sits alone in vector space, no warm signal for players |
| `trivial` | top1 > 0.78 — a near-synonym hands it over in one guess |
| `flat` | top1−top100 < 0.08 — no gradient to climb, guessing feels random |

A flag is advisory, not fatal. Read the printed top-5 neighbours and judge: `지우개`
flags as `isolated` but its neighbours are 연필/공책, which plays fine. The real failures
are answers whose neighbours are *semantically wrong*, and those were cut during
curation — `가지` (the counter sense "다섯 가지" owns the vector, not the eggplant), `연기`
(acting / smoke / postponement blur into one muddy vector), `기타` ("etc." buries the
guitar), and `광대`, `딱지`, `자랑`, `하마`.

### Answer spacing

Two answers played within a week of each other must not be warm against one another.
Concretely: neither may fall inside the other's top `LADDER_SIZE` (1000), which is
exactly the bar at which the game starts showing a rank number next to a guess.

For the first 243 puzzles the pool was played in file order, which meant playing the
categories in runs — days #241–249 were 냉장고, 세탁기, 텔레비전, 전화기, 컴퓨터, 자판기,
선풍기, 난로, 보일러 — so the best opening guess was always yesterday's answer. Over the
556 adjacent pairs of that schedule the next answer landed inside today's top 1000 on
66.9% of days and the top 100 on 41.9%. Under the generated order both are 0%, and mean
adjacent-day similarity fell from 0.361 to 0.166 (the random-pair baseline for this pool
is 0.179, so the constraint is actively excluding warm pairs).

`schedule.json` carries `frozen: N` — the number of days already published, which are
never reordered. Bump it when publishing catches up:

```bash
npm run data:answers -- --freeze 243   # freeze #1-#243, regenerate #244+
```

The placer is a seeded randomised greedy (`SPACING_SEED` in `pick-answers.mjs`), so
rebuilding from an unchanged `answers.txt` produces an unchanged `schedule.json`.
`lib/order.mjs` documents why it is neither pure random nor pure most-constrained-first.

## Testing

`npm test` is the whole story. It runs four suites in order and stops at the first
failure.

```bash
npm run test:setup   # one-off (~100 MB): downloads the Chromium the UI tests drive
npm test             # types → unit → API → browser
```

| command | needs | covers |
| --- | --- | --- |
| `npm run test:types` | — | `tsc --noEmit` |
| `npm run test:unit` | a built `data/` | similarity engine, KST date maths, answer rules, data invariants, palette contrast |
| `npm run test:api` | boots `next dev` on a free port | the real HTTP endpoints, robots.txt, sitemap.xml, llms.txt, the document head |
| `npm run test:ui` | Chromium | a real browser: focus, IME, persistence, solving, giving up, KST rollover |

Everything runs on `node --test`, built into Node 22 — no second framework, no config
file, no transform step. Test files are plain ESM.

```bash
node --test tests/lib.puzzle.test.mjs           # one file
node --test --watch tests/lib.vectors.test.mjs  # re-run on save

# by name, across the fast suites — matches substrings of test and suite names
node --test --test-name-pattern="single-syllable" tests/lib.*.test.mjs tests/data.test.mjs
```

Pass file paths or globs, not the `tests/` directory — Node's runner tries to load a
bare directory as a module and dies with `Cannot find module`.

When iterating on the API or UI tests, reuse a server you already have up instead of
paying the ~15s cold compile on every run:

```bash
ONDO_PUZZLE=500 npm run dev
ONDO_BASE_URL=http://localhost:3000 npm run test:api
```

**You can leave `npm run dev` running while the suite runs.** The harness compiles into
`.next-test/` rather than `.next/`, via `ONDO_DIST_DIR` in `next.config.mjs`. Two
`next dev` processes sharing one build directory overwrite each other's chunks, and the
loser answers JSON requests with an HTML error page. Don't remove that split.

Every test pins `ONDO_PUZZLE=500` and resolves the expected answer in-process through
`getPuzzle()` rather than hard-coding it. Three things follow: no test depends on the
current date, appending to `answers.txt` never breaks one, and **a failing test's output
cannot spoil the puzzle someone is currently playing**. Don't paste a literal answer into
a test.

### Environment variables

| var | effect |
| --- | --- |
| `ONDO_PUZZLE` | Pins the puzzle number. Ignored when `NODE_ENV=production`, so it cannot affect a deploy — `lib.puzzle.test.mjs` asserts that. |
| `ONDO_BASE_URL` | Point the API/UI tests at an already-running server instead of spawning one. |
| `ONDO_FULL=1` | Make `data.test.mjs` sweep all 555 answers instead of sampling — both the similarity gradient and the exact answer-spacing check (~2 min). Worth it after editing `answers.txt`. |
| `GOOGLE_SITE_VERIFICATION` | Search Console's per-site token. The `<meta>` tag is omitted when unset. |
| `NAVER_SITE_VERIFICATION` | Naver Search Advisor's token, same deal. |
| `ONDO_STATS_URL` | Webhook that receives one JSON row per solve or give-up — see [Outcome stats](#outcome-stats). Nothing is sent when unset. |

### Outcome stats

Each solve and each give-up POSTs `{ at, puzzle, outcome, guesses }` to `ONDO_STATS_URL`
after the response has gone out (`lib/stats.mjs`). No words, no IP. `guesses` is the
client's own count, so treat it as a player-reported number, and expect a few
duplicate rows from people solving the same puzzle in two browsers.

The free setup is a Google Sheet: **Extensions → Apps Script**, paste this, then
**Deploy → New deployment → Web app**, execute as *Me*, access *Anyone*, and set the
`/exec` URL as `ONDO_STATS_URL` in Vercel (Production only):

```js
function doPost(e) {
  const r = JSON.parse(e.postData.contents);
  SpreadsheetApp.getActiveSheet().appendRow([r.at, r.puzzle, r.outcome, r.guesses]);
  return ContentService.createTextOutput('ok');
}
```

A pivot table on puzzle × outcome is then each answer's solve rate, and the median of
`guesses` on solved rows is its difficulty.

### Rate limit

`/api/guess` and `/api/reveal` are rate-limited by a Vercel Firewall rule, not in
code: **Project → Firewall → Configure → New Rule**, *If* Request Path *starts with*
`/api/`, *Then* Rate Limit, fixed window, 100 requests / 60 s, keyed by IP, action
429. A player typing guesses never gets near 100 a minute; a script walking the
vocabulary does. It is a cost and nuisance guard, not answer protection — the vectors
are public, so a patient solver can triangulate the answer from a few hundred
similarities at any rate.

### When something fails

| symptom | cause |
| --- | --- |
| `server never became ready at ...` | The failure dumps the captured `next dev` output underneath it — read that. Usually a compile error or a data file missing from the bundle, not a test problem. |
| every UI test skipped | Chromium isn't downloaded. Run `npm run test:setup`. The suite skips rather than fails so `npm test` still works without it. |
| `Unexpected token '<', "<!DOCTYPE "` | A `next dev` is writing into the same build directory as the harness. Check that `distDir` is still wired to `ONDO_DIST_DIR`. |
| `unexpected console/page errors` | A real script error in the browser. `withPage()` filters Chromium's network noise, since several tests provoke a 404 on purpose, and fails on everything else. |
| `data.test.mjs` schedule/index mismatch | You ran `npm run data:vocab` without re-running `npm run data:answers`. See [Rebuilding the word data](#rebuilding-the-word-data). |
| a UI test hangs on a `confirm()` | Give-up uses a native dialog. Attach `page.on('dialog', ...)` *before* the click, as the existing tests do. |

### What to run after changing what

| changed | run |
| --- | --- |
| `app/game.tsx`, `app/page.tsx` | `npm run test:ui` |
| `app/api/**` | `npm run test:api` |
| `lib/**` | `npm run test:unit` |
| `data/answers.txt`, `data/monosyllables.txt`, `data/function-words.txt`, `data/no-reveal.txt` | [rebuild](#rebuilding-the-word-data), then `ONDO_FULL=1 node --test tests/data.test.mjs` |
| anything, before pushing | `npm test` |

## Credits

Word vectors are [FastText](https://fasttext.cc/docs/en/crawl-vectors.html) `cc.ko.300`
(CC BY-SA 3.0). The build-time allowlist merges
[Wiktionary via Kaikki](https://kaikki.org/dictionary/Korean/) (CC BY-SA 3.0),
[mecab-ko-dic](https://bitbucket.org/eunjeon/mecab-ko-dic) (Apache 2.0) and
[open-korean-text](https://github.com/open-korean-text/open-korean-text) (Apache 2.0);
morphology comes from [kiwipiepy](https://github.com/bab2min/kiwipiepy) (LGPL-2.1). None
of those corpora are redistributed here — see
[Rebuilding the word data](#rebuilding-the-word-data).
