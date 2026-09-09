// HTTP-level tests against a real Next.js server.
//
// Two things are being checked that a unit test cannot see: that the routes are
// wired up correctly (Node runtime, data files reachable, headers surviving
// NextResponse), and that the answer never crosses the network on any endpoint
// except the explicit give-up one.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { startServer, guess, TEST_PUZZLE, ROOT } from './helpers/server.mjs';
import { getPuzzle, vocabSize, tierScale, TIER_MAX_RANK, LADDER_SIZE } from '../lib/puzzle.mjs';
import { loadVectors } from '../lib/vectors.mjs';

let server;
// Resolved in-process, so the expected answer never has to be hard-coded (and
// never appears in the test output unless something actually fails).
const puzzle = getPuzzle(TEST_PUZZLE);

before(async () => {
  server = await startServer({ puzzle: TEST_PUZZLE });
}, { timeout: 180000 });

after(async () => {
  await server?.stop();
});

describe('GET /api/puzzle', () => {
  test('returns the pinned puzzle metadata', async () => {
    const res = await fetch(`${server.baseUrl}/api/puzzle`, { cache: 'no-store' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.puzzleNumber, TEST_PUZZLE, 'ONDO_PUZZLE should pin the number');
    assert.equal(body.ladderSize, 1000);
    assert.ok(body.ceiling > 0 && body.ceiling <= 100, `ceiling=${body.ceiling}`);
    assert.ok(body.msUntilRollover > 0 && body.msUntilRollover <= 86400000);
  });

  // The footer states the whole temperature scale and is the only place it is
  // stated, so it renders from these rather than from literals. Asserted against
  // the source constants, not against numbers written out here — a test that
  // hard-coded 158228 would need editing every time the vocabulary is rebuilt,
  // which is exactly the coupling this endpoint exists to remove.
  test('carries the scale the footer explains', async () => {
    const res = await fetch(`${server.baseUrl}/api/puzzle`, { cache: 'no-store' });
    const body = await res.json();
    assert.equal(body.vocabSize, vocabSize());
    assert.deepEqual(body.scale, tierScale());
    // One row per tier, hottest first, with 얼음 last and open-ended. The footer
    // draws this in order, so the order is the contract.
    assert.deepEqual(
      body.scale.map((s) => s.key),
      ['blazing', 'hot', 'warm', 'tepid', 'cold', 'frozen'],
    );
    assert.equal(body.scale.at(-1).maxRank, null, '얼음 must have no upper bound');
    // Strictly increasing, or the six rows do not read as a ramp. This is also the
    // check that catches the pairing going wrong: TIERS is coldest-first and
    // TIER_MAX_RANK hottest-first, so zipping them the wrong way round produces a
    // scale that looks plausible row by row and descends.
    const bounds = body.scale.slice(0, -1).map((s) => s.maxRank);
    assert.deepEqual(bounds, TIER_MAX_RANK);
    for (let i = 1; i < bounds.length; i++) {
      assert.ok(bounds[i] > bounds[i - 1], `not increasing at ${i}`);
    }
    // Every row is drawable: an emoji and a Korean label, not just a key.
    for (const s of body.scale) {
      assert.match(s.label, /^[가-힣]+$/, `label not Korean: ${s.label}`);
      assert.ok(s.emoji.length > 0, `no emoji for ${s.key}`);
    }
  });

  test('never leaks the answer or the neighbour list', async () => {
    const res = await fetch(`${server.baseUrl}/api/puzzle`, { cache: 'no-store' });
    const text = await res.text();
    assert.ok(!text.includes(puzzle.answer), 'answer appeared in /api/puzzle');
    assert.deepEqual(
      Object.keys(JSON.parse(text)).sort(),
      ['ceiling', 'ladderSize', 'msUntilRollover', 'puzzleNumber', 'scale', 'vocabSize'],
    );
  });

  test('is not cacheable', async () => {
    const res = await fetch(`${server.baseUrl}/api/puzzle`, { cache: 'no-store' });
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  });
});

describe('POST /api/guess', () => {
  test('scores an ordinary word', async () => {
    const { status, body } = await guess(server.baseUrl, '고양이');
    assert.equal(status, 200);
    assert.equal(body.word, '고양이');
    assert.equal(body.puzzleNumber, TEST_PUZZLE);
    assert.equal(typeof body.similarity, 'number');
    assert.ok(body.rank === null || typeof body.rank === 'number');
    assert.ok(body.tier.key && body.tier.label && body.tier.emoji);
    assert.equal(body.solved, false);
  });

  test('accepts single-syllable words', async () => {
    // Regression: the entire 1-char range was missing from the vocabulary, so
    // the most natural Korean opening guesses were rejected as unknown words.
    for (const w of ['물', '불', '눈', '손', '꽃', '책', '집', '밤']) {
      const { status, body } = await guess(server.baseUrl, w);
      assert.equal(status, 200, `${w} was rejected: ${JSON.stringify(body)}`);
      assert.equal(body.word, w);
    }
  });

  test('solves on the answer', async () => {
    const { status, body } = await guess(server.baseUrl, puzzle.answer);
    assert.equal(status, 200);
    assert.equal(body.solved, true);
    assert.equal(body.similarity, 100);
    assert.equal(body.rank, 1);
  });

  test('the closest neighbour ranks 1 but does not solve', async () => {
    const { body } = await guess(server.baseUrl, puzzle.top10[0].word);
    assert.equal(body.rank, 1);
    assert.equal(body.solved, false);
  });

  test('normalises NFD-decomposed Hangul', async () => {
    // macOS IMEs and clipboards can hand over decomposed jamo. Without the NFC
    // normalise these look identical on screen but miss the vocabulary.
    const decomposed = '고양이'.normalize('NFD');
    assert.notEqual(decomposed, '고양이');
    const { status, body } = await guess(server.baseUrl, decomposed);
    assert.equal(status, 200);
    assert.equal(body.word, '고양이');
  });

  test('trims whitespace and strips inner spaces', async () => {
    const { status, body } = await guess(server.baseUrl, '  고 양 이 \n');
    assert.equal(status, 200);
    assert.equal(body.word, '고양이');
  });

  test('rejects a word outside the vocabulary without calling it a non-word', async () => {
    // The message blames the game's list, not the language. `사전에 없는 단어예요` is a
    // claim about Korean, and for an ordinary word it is false — the pool is one
    // curated slice, so a rejection means our coverage is short. Asserting the old
    // phrasing is *absent* is the half that matters: the new string could drift and
    // still be fine, but any wording that says "not a word" is the invariant-1 bug.
    const { status, body } = await guess(server.baseUrl, '없는단어');
    assert.equal(status, 404);
    assert.equal(body.error, 'unknown_word');
    assert.match(body.message, /이 게임 어휘에 없는/);
    assert.ok(!/사전에 없는/.test(body.message), `still claims the word is not Korean: ${body.message}`);
  });

  test('rejects non-Korean input', async () => {
    for (const w of ['hello', 'ねこ', '猫', '123', '고양이!', 'ㄱㄴㄷ']) {
      const { status, body } = await guess(server.baseUrl, w);
      assert.equal(status, 400, `${w} should be rejected`);
      assert.equal(body.error, 'not_korean', w);
      assert.match(body.message, /한글/);
    }
  });

  test('rejects empty input', async () => {
    for (const w of ['', '   ', '\n\t']) {
      const { status, body } = await guess(server.baseUrl, w);
      assert.equal(status, 400);
      assert.equal(body.error, 'empty');
    }
  });

  test('rejects over-long input', async () => {
    const { status, body } = await guess(server.baseUrl, '가'.repeat(13));
    assert.equal(status, 400);
    assert.equal(body.error, 'too_long');
  });

  test('rejects a non-string word', async () => {
    for (const word of [123, null, [], { a: 1 }, true]) {
      const res = await fetch(`${server.baseUrl}/api/guess`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ word }),
      });
      assert.equal(res.status, 400, JSON.stringify(word));
      assert.equal((await res.json()).error, 'bad_request');
    }
  });

  test('rejects a missing body and malformed JSON', async () => {
    for (const body of [undefined, 'not json', '{"word":']) {
      const res = await fetch(`${server.baseUrl}/api/guess`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'bad_request');
    }
  });

  test('is not cacheable', async () => {
    const { headers } = await guess(server.baseUrl, '바다');
    assert.match(headers.get('cache-control') ?? '', /no-store/);
  });

  test('every tier is reachable, and hotter always means more similar', async () => {
    // The temperature scale end to end, through the route rather than through
    // tierFor(): real vocabulary words at known ranks in the day's own ranking,
    // one per band. The words are resolved in-process and never printed — a
    // failure reports the rank, because the words near the top of the ladder are
    // very nearly the answer (inv 20).
    const V = loadVectors(path.join(ROOT, 'data'));
    const { order } = V.ranking(puzzle.answerIndex);

    // Probe the *middle* of each band, derived from the boundaries rather than
    // written out. Hard-coded probes were 5000/20000/60000, which were mid-band
    // under the old bounds and landed exactly ON two of the new ones — and a probe
    // sitting on a boundary is decided by float equality against the day's cold
    // break, so it reports a tier-off-by-one that is a test artefact rather than a
    // bug. Midpoints cannot do that, and they follow TIER_MAX_RANK for free.
    const keys = ['blazing', 'hot', 'warm', 'tepid', 'cold'];
    const bands = keys.map((key, i) => {
      const lower = i === 0 ? 0 : TIER_MAX_RANK[i - 1];
      return [Math.floor((lower + TIER_MAX_RANK[i]) / 2), key];
    });
    // 얼음 is unbounded above, so its midpoint is between the last boundary and the
    // end of the vocabulary.
    const last = TIER_MAX_RANK[TIER_MAX_RANK.length - 1];
    bands.push([Math.floor((last + vocabSize()) / 2), 'frozen']);

    const sims = [];
    for (const [rank, key] of bands) {
      const { status, body } = await guess(server.baseUrl, V.words[order[rank - 1]]);
      assert.equal(status, 200, `rank ${rank} was rejected: ${body.error}`);
      assert.equal(body.tier.key, key, `rank ${rank} came back as ${body.tier.key}`);
      sims.push(body.similarity);
    }
    // A hotter tier must never carry a lower similarity, or the two readouts on
    // the same row contradict each other.
    assert.deepEqual(sims, [...sims].sort((a, b) => b - a), `similarities: ${sims}`);
  });

  test('a losing guess response never contains the answer', async () => {
    for (const w of ['물', '고양이', '바다', '컴퓨터']) {
      const { body } = await guess(server.baseUrl, w);
      if (body.word === puzzle.answer) continue;
      assert.ok(
        !JSON.stringify(body).includes(puzzle.answer),
        `guessing ${w} leaked the answer`,
      );
    }
  });

  test('the solving response carries the answer’s neighbours, closest first', async () => {
    // The solved player has nowhere else to get this list from: /api/reveal is the
    // give-up path, and calling it would be a second round trip to learn something
    // they have already earned.
    const { body } = await guess(server.baseUrl, puzzle.answer);
    // Rounded here rather than imported from lib/puzzle.mjs, so the percent scale
    // the client renders is asserted rather than assumed.
    const expected = puzzle.top10.map((n) => ({
      word: n.word,
      similarity: Math.round(n.similarity * 10000) / 100,
    }));
    assert.deepEqual(body.top10, expected);
  });

  test('a losing guess response carries no neighbour list', async () => {
    // Ten words this close are a description of the answer, so they may only ride
    // on a response that ends the puzzle. Gated on the server: a patched client
    // must not be able to ask for them early.
    for (const w of ['물', '고양이', '바다', '컴퓨터']) {
      const { body } = await guess(server.baseUrl, w);
      assert.equal(body.solved, false, `${w} solved the puzzle — pick another word`);
      assert.equal(body.top10, undefined, `guessing ${w} shipped the neighbour list`);
      const serialised = JSON.stringify(body);
      for (const { word } of puzzle.top10) {
        // The guessed word is echoed back by design; it only matters if one of the
        // *other* nine appeared.
        if (word === body.word) continue;
        assert.ok(!serialised.includes(word), `guessing ${w} leaked a neighbour`);
      }
    }
  });

  test('is deterministic — the same guess always scores the same', async () => {
    const a = await guess(server.baseUrl, '고양이');
    const b = await guess(server.baseUrl, '고양이');
    assert.deepEqual(a.body, b.body);
  });
});

describe('POST /api/reveal', () => {
  test('returns the answer and its ten nearest words', async () => {
    const res = await fetch(`${server.baseUrl}/api/reveal`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.puzzleNumber, TEST_PUZZLE);
    assert.equal(body.answer, puzzle.answer);
    assert.equal(body.top10.length, 10);
    for (const n of body.top10) {
      assert.equal(typeof n.word, 'string');
      assert.ok(n.similarity > 0 && n.similarity <= 100);
    }
  });

  test('top10 is ordered by descending similarity', async () => {
    const res = await fetch(`${server.baseUrl}/api/reveal`, { method: 'POST' });
    const { top10 } = await res.json();
    for (let i = 1; i < top10.length; i++) {
      assert.ok(top10[i - 1].similarity >= top10[i].similarity);
    }
  });

  test('is not cacheable', async () => {
    const res = await fetch(`${server.baseUrl}/api/reveal`, { method: 'POST' });
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  });
});

// Everything a crawler reads, and nothing a player does. These are HTTP routes like
// the three above — robots.txt and sitemap.xml are generated by app/robots.ts and
// app/sitemap.ts — so they are tested against a real server rather than by reading
// the source and hoping Next wired it up.
describe('crawler-facing routes', () => {
  test('robots.txt allows the game, blocks the API, and names the sitemap', async () => {
    const res = await fetch(`${server.baseUrl}/robots.txt`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /User-Agent: \*/i);
    assert.match(body, /Allow: \//);
    // /api/reveal answers with the day's word. POST-only is a property of crawlers,
    // not a guarantee, so the denial is stated.
    assert.match(body, /Disallow: \/api\//);
    assert.match(body, /Sitemap: https:\/\/ondo\.omnia-core\.com\/sitemap\.xml/);
    // The answer engines are listed by name — the point of /llms.txt and the FAQ
    // JSON-LD is to be quoted by them, so an accidental removal should fail here.
    for (const bot of ['GPTBot', 'ClaudeBot', 'PerplexityBot', 'Yeti']) {
      assert.ok(body.includes(bot), `${bot} is no longer named in robots.txt`);
    }
  });

  test('sitemap.xml carries the one page, dated at a KST midnight', async () => {
    const res = await fetch(`${server.baseUrl}/sitemap.xml`);
    assert.equal(res.status, 200);
    const body = await res.text();
    const loc = body.match(/<loc>([^<]+)<\/loc>/)?.[1];
    assert.equal(loc, 'https://ondo.omnia-core.com');
    // And it must be the *same string* as the canonical in the document. Next
    // normalises `canonical: '/'` against metadataBase, so whether that comes out
    // with a trailing slash is Next's decision, not ours: pinning both sides to one
    // literal is how the sitemap and the page end up claiming two URLs for one page.
    const canonical = (await (await fetch(server.baseUrl)).text()).match(
      /rel="canonical" href="([^"]+)"/,
    )?.[1];
    assert.equal(loc, canonical, 'the sitemap and the canonical disagree about the URL');
    assert.match(body, /<changefreq>daily<\/changefreq>/);
    const stamp = body.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1];
    assert.ok(stamp, 'no lastmod in the sitemap');
    // The whole reason lastModified is computed rather than left to the build: it
    // must be the most recent KST midnight, which is 15:00:00 UTC the day before.
    const at = new Date(stamp);
    assert.equal(at.getUTCHours(), 15, `lastmod ${stamp} is not a KST midnight`);
    assert.equal(at.getUTCMinutes(), 0);
    assert.ok(Date.now() - at.getTime() < 86400000, `lastmod ${stamp} is over a day old`);
  });

  test('llms.txt is served and states the rules without an answer', async () => {
    const res = await fetch(`${server.baseUrl}/llms.txt`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /^# 온도 Ondo/);
    // It is a summary an answer engine may quote verbatim, so the two claims that
    // would be wrong to quote are checked: the ladder depth and the tier bands.
    assert.ok(body.includes('1000'), 'llms.txt no longer states the ladder depth');
    for (const rank of TIER_MAX_RANK.slice(3)) {
      const man = Math.floor(rank / 10000);
      const chun = (rank % 10000) / 1000;
      const written = chun === 0 ? `${man}만` : `${man}만 ${chun}천`;
      assert.ok(body.includes(written), `llms.txt does not state ${rank} as ${written}`);
    }
    assert.ok(!body.includes(puzzle.answer), 'llms.txt contains the answer');
  });

  test('llms.txt states the real vocabulary size', async () => {
    // Invariant 27's failure mode, caught for real this time: the file said 약 20만
    // for two builds after the Kiwi rebuild took the pool to 144k, because nothing
    // asserted it. The footer's own number is generated from vocabSize() and the
    // tier bands above are asserted against TIER_MAX_RANK, so this was the one
    // quotable figure in the file with no source of truth behind it.
    const body = await (await fetch(`${server.baseUrl}/llms.txt`)).text();
    const man = Math.floor(vocabSize() / 10000);
    assert.ok(
      body.includes(`약 ${man}만`),
      `llms.txt does not state the vocabulary as 약 ${man}만 (it is ${vocabSize()})`,
    );
    // And no stale figure survives elsewhere in the file.
    for (const wrong of [...new Set([man - 1, man + 1, 20, 15, 8])].filter((n) => n !== man)) {
      assert.ok(!body.includes(`약 ${wrong}만`), `llms.txt still says 약 ${wrong}만`);
    }
  });
});

// The metadata itself, from the served document. Asserted here rather than by reading
// layout.tsx because half of it only exists after Next renders the Metadata object,
// and a typo in a key name produces no tag at all rather than an error.
describe('the served document head', () => {
  let html;
  before(async () => {
    html = await (await fetch(`${server.baseUrl}/`, { cache: 'no-store' })).text();
  });

  // The body, not the head, but from the same fetch: what a crawler that runs no
  // JavaScript can read. Yeti and Daumoa are in that category, and the whole point of
  // the metadata above is to be indexed by them.
  test('states the real scale before any JavaScript runs', () => {
    const text = html
      .replace(/<script[\s\S]*?<\/script>/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ');
    // The regression this exists for: the help text used to render `0 단어` and an
    // empty tier list until /api/puzzle resolved on the client.
    assert.ok(!/\b0 단어/.test(text), 'the prerender says "0 단어" — statics are not server-side');
    const man = Math.floor(vocabSize() / 10000);
    assert.ok(text.includes(`${man}만 단어`), `the prerender does not state ${man}만 단어`);
    // All six tiers, and the ladder depth: the scale is the one thing on this page
    // that is worth indexing and it is the part that was entirely absent.
    for (const step of tierScale()) {
      assert.ok(text.includes(step.label), `the prerender omits the ${step.label} tier`);
    }
    assert.ok(text.includes(`${LADDER_SIZE}`), 'the prerender omits the ladder depth');
  });

  test('titles the genre, not just the brand', () => {
    const title = html.match(/<title>([^<]*)<\/title>/)?.[1] ?? '';
    // Nobody searches for the brand of a game they have not played. 단어 is the word
    // every Korean search for this genre contains.
    assert.ok(title.includes('단어'), `title is ${title}`);
    assert.ok(title.includes('온도'), `title is ${title}`);
  });

  test('carries a canonical, an og:locale and a description', () => {
    assert.match(html, /rel="canonical" href="https:\/\/ondo\.omnia-core\.com\/?"/);
    assert.match(html, /property="og:locale" content="ko_KR"/);
    assert.match(html, /name="description" content="[^"]{40,}"/);
    assert.match(html, /name="twitter:card" content="summary_large_image"/);
  });

  test('names the games players arrive by comparison with', () => {
    // 꼬맨틀 is how this genre is searched for in Korean. It is in the keywords and
    // in the FAQ answer about the difference, and both are load-bearing for how the
    // site is found — a rewrite that drops it should fail rather than go unnoticed.
    assert.ok(html.includes('꼬맨틀'), 'the head no longer mentions 꼬맨틀');
  });

  test('the JSON-LD parses, describes a free web game, and answers questions', () => {
    const raw = html.match(
      /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/,
    )?.[1];
    assert.ok(raw, 'no JSON-LD on the page');
    const data = JSON.parse(raw);
    const nodes = data['@graph'];
    const game = nodes.find((n) => n['@type'] === 'VideoGame');
    assert.equal(game.inLanguage, 'ko');
    assert.equal(game.isAccessibleForFree, true);
    assert.equal(game.offers.price, '0');
    const faq = nodes.find((n) => n['@type'] === 'FAQPage');
    assert.ok(faq.mainEntity.length >= 4, 'the FAQ shrank below four questions');
    for (const q of faq.mainEntity) {
      assert.match(q.name, /\?$/, `${q.name} is not a question`);
      assert.ok(q.acceptedAnswer.text.length > 40, `${q.name} has a stub answer`);
    }
  });

  test('the JSON-LD states the same rules the game does', () => {
    // The FAQ is a static module constant (invariant 27), so every number in it is
    // hand-written and every one can go stale silently — and two had. It said the
    // vocabulary was 20만, two builds after the pool became 144k, and it told answer
    // engines that "순위가 보이는 것 자체가 가까워졌다는 신호" — the exact claim ONDO-5
    // removed from the footer, still being published to be quoted verbatim.
    const raw = html.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/)?.[1];
    const answers = JSON.parse(raw)['@graph']
      .find((n) => n['@type'] === 'FAQPage')
      .mainEntity.map((q) => q.acceptedAnswer.text)
      .join('\n');
    const man = Math.floor(vocabSize() / 10000);
    assert.ok(answers.includes(`${man}만 개 단어`), `the FAQ does not say ${man}만 개 단어`);
    assert.ok(
      !/순위가 보이는 것 자체가/.test(answers),
      'the FAQ still tells answer engines that seeing a rank means you are close',
    );
    assert.match(answers, /세 자리 순위/);
    assert.match(answers, /1위도 정답이 아니라/);
    // 뜨거움's boundary is written out here, so pin it to the constant.
    assert.ok(
      answers.includes(`뜨거움(${TIER_MAX_RANK[1]}위 안)`),
      `the FAQ does not state 뜨거움 as ${TIER_MAX_RANK[1]}위 안`,
    );
  });

  test('serves no third-party analytics', () => {
    // The pair that is wired up is Vercel's own — see the suite below for why it is
    // asserted in the source rather than here. What CAN be checked in the served
    // document is the absence of the one thing that must never appear: gtag needs a
    // PIPA consent flow this game has no UI for.
    assert.ok(!html.includes('googletagmanager.com'), 'a gtag snippet appeared');
    assert.ok(!html.includes('google-analytics.com'), 'a Google Analytics snippet appeared');
  });
});

// Asserted against app/layout.tsx rather than the served page, and the reason is the
// thing worth writing down: both Vercel components inject their loader client-side
// after hydration, and in development they inject a debug script from
// va.vercel-scripts.com instead of the /_vercel/insights path production serves. So
// there is no HTML here to assert on — a test that looked for the production URL
// would fail against `next dev` while the wiring was perfectly correct, and a test
// that drove a browser would make the suite depend on a third-party host. What is
// under test is that the two components are mounted at all, which is a source fact.
describe('analytics wiring', () => {
  const layout = readFileSync(path.join(ROOT, 'app/layout.tsx'), 'utf8');

  test('mounts Vercel Web Analytics and Speed Insights', () => {
    assert.match(layout, /import \{ Analytics \} from '@vercel\/analytics\/next'/);
    assert.match(layout, /import \{ SpeedInsights \} from '@vercel\/speed-insights\/next'/);
    assert.match(layout, /<Analytics \/>/);
    assert.match(layout, /<SpeedInsights \/>/);
  });

  test('sends no player input, because a guess is player input', () => {
    // Custom events are a Pro-plan feature and this is a Hobby team, so there are
    // none — but the rule outlives the plan: if track() ever lands here, it may
    // carry counts and outcomes, never the word somebody typed.
    // Every component in app/, listed by reading the directory: naming the files
    // would let a new one arrive with a track() call in it and still pass.
    const app = readdirSync(path.join(ROOT, 'app'))
      .filter((f) => f.endsWith('.tsx'))
      .map((f) => readFileSync(path.join(ROOT, 'app', f), 'utf8'))
      .join('');
    assert.ok(!/\btrack\(/.test(app), 'a track() call appeared — check it sends no words');
  });
});
