// Browser tests for the game UI, driven by Playwright inside node:test so the
// whole suite runs under one runner.
//
// The focus and IME assertions here are not decoration. The input used to carry
// `disabled={busy}`, and disabling a focused input makes the browser blur it and
// tear down the IME context — so after every guess the caret left the box and the
// Korean input source dropped back to Latin, forcing the player to press 한/영
// again. A headless browser cannot switch input sources, but it can prove the
// element never loses focus and is never disabled, which is the mechanism.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { startServer, TEST_PUZZLE, ROOT } from './helpers/server.mjs';
import { getPuzzle, scoreGuess, tierScale } from '../lib/puzzle.mjs';

const INPUT = 'input[aria-label="추측할 단어"]';
const STORAGE_KEY = `ondo:v1:${TEST_PUZZLE}`;
const puzzle = getPuzzle(TEST_PUZZLE);

// The longest guess the input accepts is 12 characters, but the widest row a real
// player can produce is bounded by the vocabulary. Taken from vocab.json rather
// than invented, because the route rejects words it does not know.
const vocab = JSON.parse(readFileSync(path.join(ROOT, 'data/vocab.json'), 'utf8'));
const longWord = vocab.find((w) => [...w].length === 5);

// The two ends of the width tests below. Four syllables is what the sticky line has
// to hold on the narrowest phone — 87.1% of the vocabulary is four syllables or
// fewer — and the longest word in the pool is the case it is allowed to ellipsise
// at 320px, where the recovery is the wrapped table row instead. Both resolved from
// the data and never equal to the answer, so a run cannot end up solving the puzzle
// and unmounting the very region under test (invariant 20).
const guessable = (w) => w !== puzzle.answer;
const word4 = vocab.find((w) => [...w].length === 4 && guessable(w));
const longestWord = vocab.reduce((a, w) => (guessable(w) && [...w].length > [...a].length ? w : a));

// Thirty guesses, ordered warmest-first so the last one submitted is the coldest.
// That is the case that fails: the table sorts hottest-first, so a cold guess
// lands at the bottom of a list taller than the viewport. Scored in-process rather
// than hard-coded, so this keeps working when the vocabulary or the answer changes.
const CROWD = (() => {
  const scored = vocab
    .slice(0, 300)
    .map((word) => ({ word, ...(scoreGuess(puzzle, word) ?? {}) }))
    .filter((g) => typeof g.similarity === 'number' && !g.solved);
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, 30);
})();

// The page's fixed copy can contain any Korean word, so a raw
// `html.includes(puzzle.answer)` reports the shell itself as a leak: an answer
// rotation put 게임 at #500 and `<summary>게임 방법</summary>` is in the footer, with
// the same word in layout.tsx's meta description. The property under test is "no
// occurrence of the answer that the *day* put there", so mask the fixed copy first —
// every Korean-containing run of literal text in the two source files that contains
// the answer — and look at what survives. Word-agnostic on purpose: TEST_PUZZLE's
// word is not stable and no test may assume it (ONDO-14).
// Every component in app/, found rather than listed: the copy moved from page.tsx to
// game.tsx once already, and a hard-coded pair of filenames would have gone on passing
// while covering the file that no longer holds any Korean text.
const SHELL_COPY = readdirSync(path.join(ROOT, 'app'))
  .filter((f) => f.endsWith('.tsx'))
  .map((f) => readFileSync(path.join(ROOT, 'app', f), 'utf8'))
  .join('')
  .match(/[^<>"'`{}\n]*[가-힣][^<>"'`{}\n]*/g)
  ?.filter((s) => s.includes(puzzle.answer)) ?? [];

async function assertAnswerNotOnPage(page, message) {
  let html = await page.content();
  for (const fixed of SHELL_COPY) html = html.split(fixed).join('');
  assert.ok(!html.includes(puzzle.answer), message);
}

// Emulates the machine that went to sleep with the tab open, which is the case the
// rollover tests are about. Two shims, both deliberately narrow:
//
//   * `Date.now` gains a settable offset. It is the only clock the page reads, and
//     jumping it is what a suspended laptop does — no timer fires while it is away.
//   * `setInterval(fn, 1000)` becomes a no-op, so the countdown's own tick provably
//     cannot be what noticed the jump. What is left is the wake path, which is the
//     thing under test: rollover must not depend on an uninterrupted timer.
//
// Runs before any page script, so the page never sees the real Date.now.
function suspendableClock() {
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  window.__sleep = (ms) => {
    skew += ms;
  };
  const realSetInterval = window.setInterval;
  window.setInterval = (fn, ms, ...rest) =>
    ms === 1000 ? 0 : realSetInterval(fn, ms, ...rest);
}

// The browser binary is a separate download from the npm package, so tell the
// reader how to fix it rather than failing with a stack trace.
let browserReady = true;
try {
  browserReady = existsSync(chromium.executablePath());
} catch {
  browserReady = false;
}

const suite = browserReady ? describe : describe.skip;
if (!browserReady) {
  console.warn('\n  UI tests skipped — run `npx playwright install chromium` to enable them.\n');
}

suite('game UI', () => {
  let server, browser;

  before(async () => {
    server = await startServer({ puzzle: TEST_PUZZLE });
    browser = await chromium.launch();
  }, { timeout: 180000 });

  after(async () => {
    await browser?.close();
    await server?.stop();
  });

  /**
   * Fresh context per test so localStorage never leaks between them.
   * `setup` runs against the page before it navigates, for tests that need an init
   * script in place before the app's own scripts run.
   */
  async function withPage(fn, { setup } = {}) {
    const context = await browser.newContext({ locale: 'ko-KR' });
    const page = await context.newPage();
    if (setup) await setup(page);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      // Chromium logs "Failed to load resource ... 404" for every non-2xx fetch,
      // and several tests provoke a 404 on purpose. Those status codes are
      // asserted directly in api.test.mjs, so drop the browser's network noise
      // here and keep only real script errors.
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) {
        errors.push(m.text());
      }
    });
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      // `.no` only renders once /api/puzzle has resolved, which is also when
      // submit() stops short-circuiting on a null meta.
      await page.waitForSelector('h1 .no');
      await fn(page, errors);
      assert.deepEqual(errors, [], 'unexpected console/page errors');
    } finally {
      await context.close();
    }
  }

  const focusedLabel = (page) =>
    page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null);

  const rowWords = (page) =>
    page.$$eval('tbody tr td.word', (tds) => tds.map((td) => td.textContent));

  async function submitViaEnter(page, word) {
    await page.fill(INPUT, word);
    await page.press(INPUT, 'Enter');
    await page.waitForFunction(
      (w) => !!document.querySelector('.notice')?.textContent ||
        [...document.querySelectorAll('tbody tr td.word')].some((td) => td.textContent === w),
      word,
    );
  }

  describe('page shell', () => {
    test('renders the title and the pinned puzzle number', async () => {
      await withPage(async (page) => {
        assert.match(await page.textContent('h1'), /Ondo/);
        assert.equal(await page.textContent('h1 .no'), `#${TEST_PUZZLE}`);
      });
    });

    test('the logo loads and sits on the title baseline', async () => {
      await withPage(async (page) => {
        const mark = page.locator('h1 .mark');
        // naturalWidth is the assertion that matters: a 404 on /logo.svg still leaves
        // the <img> in the DOM, so merely finding the element proves nothing.
        assert.ok(await mark.evaluate((el) => el.naturalWidth > 0), '/logo.svg did not load');
        assert.equal(await mark.getAttribute('alt'), '', 'the mark is decorative');

        // Optically centred on the title text, not floating above or below it.
        const offset = await page.evaluate(() => {
          const m = document.querySelector('h1 .mark').getBoundingClientRect();
          const h = document.querySelector('h1').getBoundingClientRect();
          return Math.abs((m.top + m.bottom) / 2 - (h.top + h.bottom) / 2);
        });
        assert.ok(offset <= 3, `the mark is ${offset}px off the title's centre`);
      });
    });

    test('declares Korean as the document language', async () => {
      await withPage(async (page) => {
        assert.equal(await page.getAttribute('html', 'lang'), 'ko');
      });
    });

    test('shows the how-to-play details and the empty-state hint', async () => {
      await withPage(async (page) => {
        assert.match(await page.textContent('footer summary'), /게임 방법/);
        assert.match(await page.textContent('.empty'), /아무 단어나/);
      });
    });

    test('never ships the answer to the browser', async () => {
      await withPage(async (page) => {
        await assertAnswerNotOnPage(page, 'answer present in the served HTML');
      });
    });
  });

  describe('focus and IME', () => {
    test('the input is focused on load', async () => {
      await withPage(async (page) => {
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    test('focus stays in the input after submitting with Enter', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    test('focus stays in the input after clicking 입력', async () => {
      await withPage(async (page) => {
        await page.fill(INPUT, '바다');
        await page.click('button[type="submit"]');
        await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1);
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    test('the input is never disabled, even mid-request', async () => {
      // This is the root cause of the original bug. Delay the response so the
      // busy window is wide enough to observe.
      await withPage(async (page) => {
        await page.route('**/api/guess', async (route) => {
          await new Promise((r) => setTimeout(r, 600));
          await route.continue();
        });
        await page.fill(INPUT, '고양이');
        await page.press(INPUT, 'Enter');
        await page.waitForTimeout(250); // in flight
        assert.equal(await page.isDisabled(INPUT), false, 'input was disabled while busy');
        assert.equal(await focusedLabel(page), '추측할 단어', 'focus left the input while busy');
        await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1);
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    test('the input clears immediately so the next word can be typed', async () => {
      await withPage(async (page) => {
        await page.route('**/api/guess', async (route) => {
          await new Promise((r) => setTimeout(r, 400));
          await route.continue();
        });
        await page.fill(INPUT, '고양이');
        await page.press(INPUT, 'Enter');
        await page.waitForTimeout(150);
        assert.equal(await page.inputValue(INPUT), '', 'input should clear before the response');
      });
    });

    test('Enter mid-composition does not submit a half-formed syllable', async () => {
      // Hangul is assembled across keystrokes. Without the composition guard,
      // Enter while the IME is composing burns a guess on "바" or even "ㅂ".
      await withPage(async (page) => {
        await page.fill(INPUT, '바');
        await page.$eval(INPUT, (el) =>
          el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })),
        );
        await page.press(INPUT, 'Enter');
        await page.waitForTimeout(400);
        assert.equal(await page.$$eval('tbody tr', (r) => r.length), 0, 'a guess was submitted mid-composition');
        assert.equal(await page.inputValue(INPUT), '바', 'the composing text was cleared');

        // Committing the composition makes Enter work again.
        await page.$eval(INPUT, (el) =>
          el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })),
        );
        await page.fill(INPUT, '바다');
        await page.press(INPUT, 'Enter');
        await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1);
        assert.deepEqual(await rowWords(page), ['바다']);
      });
    });

    test('the submit button does not take focus on mousedown', async () => {
      await withPage(async (page) => {
        await page.fill(INPUT, '바다');
        await page.locator('button[type="submit"]').dispatchEvent('mousedown');
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });
  });

  describe('guessing', () => {
    test('a guess appears as a row with similarity, rank and tier', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        const row = page.locator('tbody tr').first();
        assert.equal(await row.locator('td.word').textContent(), '고양이');
        // Signed: similarity is a cosine in [-1, 1], so a cold guess renders as
        // -2.71 and always could. This was written against a fixture where 고양이
        // happened to score warm, and only the answer rotation exposed that.
        assert.match(await row.locator('td.sim').textContent(), /^-?\d+\.\d{2}$/);
        assert.match(await row.locator('td.tier').textContent(), /[가-힣]/);
      });
    });

    test('single-syllable guesses are accepted', async () => {
      // The reported bug, end to end through the UI.
      await withPage(async (page) => {
        for (const w of ['물', '불', '손']) await submitViaEnter(page, w);
        const words = await rowWords(page);
        for (const w of ['물', '불', '손']) assert.ok(words.includes(w), `${w} missing from the board`);
        assert.equal(await page.textContent('.notice'), '');
      });
    });

    test('rows are ordered hottest first', async () => {
      await withPage(async (page) => {
        for (const w of ['고양이', '바다', '학교']) await submitViaEnter(page, w);
        const sims = await page.$$eval('tbody td.sim', (tds) => tds.map((td) => Number(td.textContent)));
        const sorted = [...sims].sort((a, b) => b - a);
        assert.deepEqual(sims, sorted, 'guesses are not sorted by descending similarity');
      });
    });

    test('an unknown word shows a notice and adds no row', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '없는단어');
        const notice = await page.textContent('.notice');
        // Names the game's vocabulary, and never tells the player the word is not
        // Korean — see the API test of the same message for why that direction is the
        // one worth pinning.
        assert.match(notice, /이 게임 어휘에 없는/);
        assert.ok(!/사전에 없는/.test(notice), `still claims the word is not Korean: ${notice}`);
        assert.equal(await page.$$eval('tbody tr', (r) => r.length), 0);
      });
    });

    test('an unknown word is cleared from the box, and the notice names it', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '없는단어');
        assert.equal(await page.inputValue(INPUT), '', 'the rejected word is still in the box');
        // Clearing the box removes the only other record of what was refused, so the
        // notice has to carry the word itself.
        assert.match(await page.textContent('.notice'), /없는단어/);
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    test('any other rejection keeps the word so a typo can be edited', async () => {
      await withPage(async (page) => {
        // Not Korean, so the route rejects it before it ever reaches the vocabulary.
        await submitViaEnter(page, 'abc');
        assert.match(await page.textContent('.notice'), /한글/);
        assert.equal(await page.inputValue(INPUT), 'abc');
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    test('a repeated guess is reported without a duplicate row', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, '고양이');
        assert.match(await page.textContent('.notice'), /이미 추측한 단어/);
        assert.equal(await page.$$eval('tbody tr', (r) => r.length), 1);
      });
    });

    test('the guess counter and best-guess line track the board', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, '바다');
        assert.match(await page.textContent('.count'), /추측 2회/);
        assert.match(await page.textContent('.best'), /가장 가까운 추측/);
      });
    });
  });

  // The 순번 column exists because the table is sorted by temperature: without it
  // the order the player tried words in — the only record of how they got here — is
  // unrecoverable from the board. Its one hard rule is that a number belongs to a
  // word for good, so re-guessing cannot mint a new one.
  describe('the guess number', () => {
    /** word -> the 순번 shown on its row. */
    const numbers = (page) =>
      page.$$eval('tbody tr', (rows) =>
        Object.fromEntries(
          rows.map((tr) => [
            tr.querySelector('td.word').textContent,
            tr.querySelector('td.seq').textContent,
          ]),
        ),
      );

    test('each word carries the number of the guess it was', async () => {
      await withPage(async (page) => {
        // Deliberately not in temperature order, so the column has to disagree with
        // the row order for the test to mean anything.
        const words = ['고양이', puzzle.top10[0].word, '바다'];
        for (const w of words) await submitViaEnter(page, w);
        assert.deepEqual(await numbers(page), {
          [words[0]]: '1',
          [words[1]]: '2',
          [words[2]]: '3',
        });
      });
    });

    test('it counts guesses, not rows — so it disagrees with the sort', async () => {
      await withPage(async (page) => {
        // top10[0] is the warmest word there is, guessed second, so it sorts to the
        // top of the table while keeping the number 2. If the column were derived
        // from row position it would read 1 here.
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.top10[0].word);
        const first = page.locator('tbody tr').first();
        assert.equal(await first.locator('td.word').textContent(), puzzle.top10[0].word);
        assert.equal(await first.locator('td.seq').textContent(), '2');
      });
    });

    test('re-guessing a word does not advance its number', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, '바다');
        await submitViaEnter(page, '고양이');
        // Still 1 and 2 — the repeat neither renumbered 고양이 nor took a third slot.
        assert.deepEqual(await numbers(page), { 고양이: '1', 바다: '2' });
        assert.match(await page.textContent('.count'), /추측 2회/);
      });
    });

    test('a repeat says which guess the word was', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, '바다');
        await submitViaEnter(page, '고양이');
        // The number it had, not the number this attempt would have been.
        assert.match(await page.textContent('.notice'), /1번째 추측/);
      });
    });

    test('the numbers survive a reload', async () => {
      // Nothing about the ordinal is stored, so this is really asserting that the
      // saved board keeps its order — which is what the column is derived from.
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.top10[0].word);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('tbody tr');
        assert.deepEqual(await numbers(page), {
          고양이: '1',
          [puzzle.top10[0].word]: '2',
        });
      });
    });

    test('it is announced with the guess', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, '바다');
        // The one reading a screen-reader player cannot recover by re-reading the
        // row, so it leads the sentence.
        assert.match(await page.textContent('p.sr-only'), /^2번째, 바다,/);
      });
    });
  });

  // The 온도 column is the readout the game is named after, and it is the only
  // signal a cold guess gets — there is no rank below the ladder. So it has to be
  // readable without colour, announced to people not reading the table at all, and
  // it must not resize the table when the label changes length.
  describe('temperature', () => {
    test('the emoji is decoration and the Korean label is the text', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        const cell = page.locator('tbody td.tier').first();
        assert.equal(await cell.locator('span[aria-hidden="true"]').count(), 1);
        // The label survives with the emoji hidden, so the temperature is never
        // carried by colour (or by an emoji name) alone.
        const label = await cell.evaluate((td) => {
          const emoji = td.querySelector('span[aria-hidden="true"]').textContent;
          return td.textContent.replace(emoji, '').trim();
        });
        assert.match(label, /^[가-힣]{2,3}$/, `unexpected tier label: ${label}`);
      });
    });

    test('an accepted guess is announced once, as one sentence', async () => {
      await withPage(async (page) => {
        const live = page.locator('.sr-only[role="status"]');
        assert.equal(await live.count(), 1, 'expected exactly one hidden status region');
        assert.equal(await live.getAttribute('aria-live'), 'polite');
        assert.equal(await live.getAttribute('aria-atomic'), 'true');
        assert.equal((await live.textContent()).trim(), '', 'announced before any guess');

        await submitViaEnter(page, '고양이');
        // Guess number, word, similarity, temperature — and the rank only when there
        // is one. A bare number would be read out with no context at all.
        assert.match(
          await live.textContent(),
          /^\d+번째, 고양이, 유사도 -?\d+\.\d{2}(, \d+위)?, [가-힣]{2,3}$/,
          await live.textContent(),
        );
        // Errors stay in the visible notice; the two regions never compete.
        assert.equal(await page.textContent('.notice'), '');
        assert.equal(
          await live.evaluate((el) => el.getBoundingClientRect().width <= 1),
          true,
          'the status line is meant to be announced, not drawn',
        );
      });
    });

    test('the 온도 column does not resize when a longer label lands', async () => {
      // 얼음 is 2 syllables and every other label is 3. With the column sized to
      // its content the whole table would reflow the first time a non-얼음 row
      // arrives, mid-game — the jitter tabular-nums exists to prevent.
      await withPage(async (page) => {
        await submitViaEnter(page, '불');
        const width = () => page.locator('th.tier').evaluate((th) => th.getBoundingClientRect().width);
        const before = await width();
        await submitViaEnter(page, puzzle.top10[0].word);
        const after = await width();
        const classes = await page.$$eval('tbody td.tier', (tds) =>
          tds.map((td) => td.className),
        );
        // Premise: the two rows really are different temperatures.
        assert.equal(new Set(classes).size, 2, `expected two tiers, got ${classes}`);
        assert.equal(after, before, `온도 column moved from ${before} to ${after}`);
      });
    });

    test('the table does not overflow a 375px viewport', async () => {
      await withPage(async (page) => {
        await page.setViewportSize({ width: 375, height: 800 });
        // A long guess, a visible rank and a 3-syllable label all at once, which
        // is the widest the row ever gets.
        await submitViaEnter(page, longWord);
        await submitViaEnter(page, puzzle.top10[0].word);
        const { scrollWidth, clientWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        assert.equal(scrollWidth, clientWidth, 'the board scrolls sideways at 375px');
      });
    });

    test('the help text explains the scale and no longer over-promises a rank', async () => {
      await withPage(async (page) => {
        // Ships open, so no click — see the note in the scale tests below.
        assert.ok(await page.$eval('footer details', (d) => d.open), '게임 방법 is closed');
        const help = await page.textContent('footer details');
        assert.ok(!help.includes('거의 다 온 겁니다'), 'still promises the player is nearly there');
        assert.match(help, /순위가 보이기 시작하면 온도도/);
        // The six-tier order is spelled out somewhere, or the labels are six
        // Korean words in no discoverable order.
        for (const label of ['얼음', '차가움', '미지근', '따뜻함', '뜨거움', '불타는']) {
          assert.ok(help.includes(label), `help text never mentions ${label}`);
        }
      });
    });

    test('the help text says a three-digit rank is weak, and that 1위 is not the answer', async () => {
      // ONDO-5. Removing "거의 다 온 겁니다" above stopped the game lying; it did not
      // make it say anything. Both halves of the card are copy, so both are pinned:
      // a rank is stronger the lower it is, "near" starts at 뜨거움, and the top of
      // the ladder is a different word from the answer.
      await withPage(async (page) => {
        assert.ok(await page.$eval('footer details', (d) => d.open), '게임 방법 is closed');
        const help = await page.textContent('footer details');
        assert.match(help, /순위는\s*낮을수록\s*강한 신호/);
        assert.match(help, /세 자리\s*순위/);
        assert.match(help, /1위도 정답이 아니라/);
        // 뜨거움 is named by label, not by number, so this copy cannot go stale
        // against TIER_MAX_RANK. The rank itself is printed by the scale rows below,
        // from the server — that assertion lives in the scale describe block.
        assert.match(help, /정답 근처라는 신호는\s*뜨거움부터/);
        assert.ok(
          !/\b100위 안부터|\b100위부터/.test(help),
          'the copy hard-codes a tier boundary instead of naming the tier',
        );
      });
    });

    // The scale was one run of prose with six emoji, six labels and five ranks
    // between `·` separators — it wrapped mid-tier on a phone and split labels from
    // their own numbers. Rows are the fix, so the row *pairing* is what to pin:
    // reading a tier next to the wrong bound is the failure that still looks fine.
    describe('the temperature scale in the help text', () => {
      /** Each row of the scale as a player reads it: label on the left, bound on the right. */
      const rows = (page) =>
        page.$$eval('footer .scale li', (lis) =>
          lis.map((li) => ({
            label: li.querySelector('.tier').textContent.trim(),
            bound: li.querySelector('.num').textContent.trim(),
            key: li.querySelector('.tier').className,
          })),
        );

      // Mirrors krRank() in app/page.tsx. Deliberately a second copy: it makes this
      // test a statement about the *shape* a bound is rendered in — Korean groups by
      // 만, so 20000 reads "2만" and not "20,000" — rather than about the particular
      // numbers, which change whenever the vocabulary is rebuilt. If the page's
      // formatter drifts from this, the drift is the finding.
      const krRank = (n) => {
        if (n < 10000) return String(n);
        const man = Math.floor(n / 10000);
        const rest = n % 10000;
        if (rest === 0) return `${man}만`;
        if (rest % 1000 === 0) return `${man}만 ${rest / 1000}천`;
        return `${man}만 ${rest}`;
      };

      test('is one row per tier, hottest first, each beside its own boundary', async () => {
        await withPage(async (page) => {
          // No click: the <details> ships open. Clicking would collapse it, and every
          // measurement below would then be taken on a hidden element and pass.
          assert.ok(await page.$eval('footer details', (d) => d.open), '게임 방법 is closed');
          const scale = await rows(page);
          const served = tierScale();
          assert.equal(scale.length, served.length, 'a tier is missing from the scale');
          assert.deepEqual(
            scale.map((r) => ({
              label: r.label.replace(/^\S+\s*/u, ''), // drop the decorative emoji
              bound: r.bound,
              key: r.key,
            })),
            served.map((s) => ({
              label: s.label,
              bound: s.maxRank === null ? '그 밖 전부' : `${krRank(s.maxRank)}위 안`,
              // The tier colour rides on the label, which is what makes six rows read
              // as one ramp rather than six facts.
              key: `tier t-${s.key}`,
            })),
          );
        });
      });

      test('does not overflow a 375px viewport', async () => {
        await withPage(async (page) => {
          await page.setViewportSize({ width: 375, height: 800 });
          // No click: the <details> ships open. Clicking would collapse it, and every
          // measurement below would then be taken on a hidden element and pass.
          assert.ok(await page.$eval('footer details', (d) => d.open), '게임 방법 is closed');
          const { scrollWidth, clientWidth } = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          }));
          assert.equal(scrollWidth, clientWidth, 'the help text scrolls sideways at 375px');
          // One line per tier, which is the whole point — the prose version wrapped
          // to three lines and broke between a label and its number.
          const heights = await page.$$eval('footer .scale li', (lis) =>
            lis.map((li) => li.getBoundingClientRect().height),
          );
          for (const h of heights) {
            assert.ok(h > 0 && h < 32, `a scale row wrapped (height ${h})`);
          }
        });
      });
    });
  });

  // The table is sorted hottest-first, so the guess just made is usually nowhere
  // near the top of it. Past ~16 rows the answer to the only question the game asks
  // — "how close was that?" — is below the fold, and the page does not scroll, so
  // from the player's side the input just cleared and nothing happened.
  describe('the guess just made', () => {
    const READOUT = '.latest';

    /** The readout's readings, as a player reads them left to right. */
    const readout = (page) =>
      page.locator(READOUT).evaluate((el) => ({
        order: el.querySelector('.seq').textContent,
        word: el.querySelector('.word').textContent,
        similarity: el.querySelector('.sim').textContent,
        rank: el.querySelector('.rank').textContent,
        tier: el.querySelector('.tier').textContent.trim(),
      }));

    const inViewport = (page, selector) =>
      page.locator(selector).evaluate((el) => {
        const b = el.getBoundingClientRect();
        return b.top >= 0 && b.bottom <= window.innerHeight && b.height > 0;
      });

    test('is readable without scrolling at thirty guesses', async () => {
      await withPage(async (page) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        for (const g of CROWD) await submitViaEnter(page, g.word);

        // Premise, or the test proves nothing: the row for that guess really is
        // off-screen, and the page really has not scrolled to find it.
        assert.equal(await page.locator('tbody tr').count(), CROWD.length);
        assert.equal(await page.evaluate(() => window.scrollY), 0);
        assert.equal(
          await inViewport(page, 'tbody tr.fresh'),
          false,
          'the fresh row is already visible, so this no longer reproduces the bug',
        );

        assert.equal(await inViewport(page, READOUT), true, 'the readout is below the fold');
        const shown = await readout(page);
        assert.equal(shown.word, CROWD.at(-1).word);
        assert.equal(shown.similarity, CROWD.at(-1).similarity.toFixed(2));
        assert.match(shown.tier, /[가-힣]{2,3}$/);
      });
    });

    test('shows the same numbers as the row it duplicates', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.top10[0].word);
        const shown = await readout(page);
        const row = await page.locator('tbody tr.fresh').evaluate((tr) => ({
          order: tr.querySelector('td.seq').textContent,
          word: tr.querySelector('td.word').textContent,
          similarity: tr.querySelector('.sim').textContent,
          rank: tr.querySelector('.rank').textContent,
          tier: tr.querySelector('.tier').textContent.trim(),
        }));
        assert.deepEqual(shown, row, 'the readout and the row disagree about the same guess');
        // And the row is still findable in the table, still marked.
        assert.equal(await page.locator('tbody tr.fresh').count(), 1);
      });
    });

    test('its columns line up with the table underneath', async () => {
      // The whole reason .latest is a grid with the table's own track sizes. Get
      // this wrong and the numbers land a couple hundred pixels off the ones they
      // duplicate, and the line stops reading as the same kind of row.
      await withPage(async (page) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.top10[0].word);
        const box = (sel) =>
          page.locator(sel).first().evaluate((el) => {
            const b = el.getBoundingClientRect();
            return { left: Math.round(b.left), right: Math.round(b.right) };
          });
        for (const [readout, cell] of [
          [`${READOUT} .seq`, 'tbody td.seq'],
          [`${READOUT} .sim`, 'tbody td.sim'],
          [`${READOUT} .rank`, 'tbody td.rank'],
          [`${READOUT} .tier`, 'tbody td.tier'],
          [`${READOUT} .bar > span`, 'tbody td.bar > span'],
        ]) {
          assert.deepEqual(await box(readout), await box(cell), `${readout} is not above ${cell}`);
        }
      });
    });

    test('stays visible once the player has scrolled into the table', async () => {
      await withPage(async (page) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        for (const g of CROWD) await submitViaEnter(page, g.word);
        await page.evaluate(() => window.scrollTo(0, 600));
        await page.waitForTimeout(150);
        // Sticky, so it is pinned to the top of the viewport rather than gone with
        // the header. Without this, "readable without scrolling" only holds for a
        // player who happened to be at the top of the page.
        assert.equal(await page.evaluate(() => window.scrollY), 600, 'the scroll did not take');
        assert.equal(await inViewport(page, READOUT), true, 'the readout scrolled away');
        assert.equal(
          await page.locator(READOUT).evaluate((el) => Math.round(el.getBoundingClientRect().top)),
          0,
        );
        // Opaque, or rows would show through it while it is pinned over them.
        const bg = await page.locator(READOUT).evaluate((el) => getComputedStyle(el).backgroundColor);
        assert.ok(!/rgba\(0, 0, 0, 0\)|transparent/.test(bg), `readout background is ${bg}`);
      });
    });

    test('submitting does not scroll the board on its own', async () => {
      // Constraint on the card: nothing here may move what the player was reading.
      // Typed at the top, submitted after scrolling, so the only thing that could
      // move the page is the app's own render.
      //
      // Submitted through the form rather than with Enter on purpose. Chromium
      // scrolls a focused input's caret into view on any keystroke, so pressing
      // Enter while the input is off-screen jumps the page back up on its own —
      // that happens with this readout removed from the DOM entirely, so it is
      // the browser's behaviour and not something this test can hold the app to.
      // Measured as "the row the player was looking at is still where it was",
      // not as "window.scrollY is unchanged". The board is sorted by temperature,
      // so a new row lands wherever its similarity puts it — often above the
      // viewport — and Chromium's scroll anchoring then bumps scrollY by exactly
      // that row's height so the visible rows do not jump. That bump is the
      // property holding, not breaking: asserting raw scrollY equality made this
      // test pass or fail on where the day's data happened to sort one word (it
      // flipped when 우리 entered the vocabulary and pushed 고양이 one row down).
      await withPage(async (page) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        for (const g of CROWD) await submitViaEnter(page, g.word);
        await page.fill(INPUT, '고양이');
        await page.evaluate(() => window.scrollTo(0, 600));
        await page.waitForTimeout(120);
        // Read back rather than assuming: scrollTo clamps to the document height,
        // and a short board would silently make this test about nothing.
        const anchor = await page.evaluate(() => {
          const row = [...document.querySelectorAll('tbody tr')].find(
            (tr) => tr.getBoundingClientRect().top >= 0,
          );
          return {
            scrollY: window.scrollY,
            word: row?.querySelector('td.word').textContent ?? null,
            top: row ? Math.round(row.getBoundingClientRect().top) : null,
          };
        });
        assert.ok(anchor.scrollY > 400, `the board is too short to scroll (${anchor.scrollY})`);
        assert.ok(anchor.word, 'no row is on screen, so there is nothing to hold still');
        await page.evaluate(() => document.querySelector('form.guess').requestSubmit());
        await page.waitForFunction(
          () => document.querySelector('.latest .word')?.textContent === '고양이',
        );
        const after = await page.evaluate((word) => {
          const row = [...document.querySelectorAll('tbody tr')].find(
            (tr) => tr.querySelector('td.word').textContent === word,
          );
          return row ? Math.round(row.getBoundingClientRect().top) : null;
        }, anchor.word);
        assert.ok(
          after !== null && Math.abs(after - anchor.top) <= 1,
          `the board scrolled itself: ${anchor.word} moved from ${anchor.top} to ${after}`,
        );
      });
    });

    test('re-guessing a word re-shows that word’s score', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.top10[0].word);
        await submitViaEnter(page, '고양이');
        assert.match(await page.textContent('.notice'), /이미 추측한 단어예요/);
        // The useful thing to do with a duplicate: answer the question again
        // rather than only scolding.
        assert.equal((await readout(page)).word, '고양이');
        assert.equal(await page.locator('tbody tr').count(), 2, 'the duplicate was appended');
      });
    });

    test('is absent before the first guess and once the game ends', async () => {
      await withPage(async (page) => {
        assert.equal(await page.locator(READOUT).count(), 0, 'shown with nothing to show');
        page.on('dialog', (d) => d.accept());
        await submitViaEnter(page, '고양이');
        assert.equal(await page.locator(READOUT).count(), 1);
        await page.click('button.ghost');
        await page.waitForSelector('.solved');
        assert.equal(await page.locator(READOUT).count(), 0, 'still shown after giving up');
      });
    });

    test('is not a second live region', async () => {
      // The hidden status line already speaks this. A screen reader would
      // otherwise announce the same guess twice.
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        assert.equal(await page.locator(`${READOUT}[aria-live]`).count(), 0);
        assert.equal(await page.locator(`${READOUT}[role="status"]`).count(), 0);
        // Scoped to .wrap: Next injects its own route announcer outside it.
        assert.equal(await page.locator('.wrap [aria-live]').count(), 2, 'live region count changed');
      });
    });

    test('does not overflow a 375px viewport', async () => {
      await withPage(async (page) => {
        await page.setViewportSize({ width: 375, height: 800 });
        await submitViaEnter(page, longWord);
        await submitViaEnter(page, puzzle.top10[0].word);
        const { scrollWidth, clientWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        assert.equal(scrollWidth, clientWidth, 'the readout scrolls sideways at 375px');
        // The word is the point of the line, so it is the bar that gives way —
        // ellipsising the word instead would defeat the whole thing.
        const word = await page.locator(`${READOUT} .word`).evaluate((el) => ({
          text: el.textContent,
          clipped: el.scrollWidth > el.clientWidth + 1,
        }));
        assert.equal(word.clipped, false, `the word was clipped: ${word.text}`);
        assert.equal(
          await page.locator(`${READOUT} .bar`).evaluate((el) => getComputedStyle(el).display),
          'none',
        );
      });
    });

    // `.latest` copied the table's six fixed tracks so its readings would sit above the
    // columns they duplicate — and below 590px there are no such columns to sit above:
    // `table-layout: auto` sizes to content, so the table collapses to min-content and
    // stops answering to those hints. The grid went on reserving 44+72+82 = 198px above
    // columns totalling 123px, and the word paid for it. `방금 <4 syllables>` needs 89px
    // and got 58px at 360px, the modal Android width in Korea, so the one thing this line
    // exists to say was the part that got cut, while the label survived.
    //
    // Measured at real device widths rather than eyeballed at one, which is how 375px —
    // the only width ONDO-2 checked, and the width it *just* fit at — hid this.
    describe('on a narrow phone', () => {
      // 320 is the floor a phone still ships at; 360 is the modal Korean Android; 375 is
      // ONDO-2's one verified width; 390/396/414/430 are the current iPhones and the top
      // of the band where an 8-syllable word used to overflow (ONDO-28); 591 is the first
      // width where the readout mirrors the table again and 620 is the .wrap max-width,
      // where it does mirror it and nothing may move; 1440 is a laptop.
      const WIDTHS = [320, 360, 375, 390, 396, 414, 430, 591, 620, 1280, 1440];

      // Below this the readout is allowed to ellipsise the longest word in the pool;
      // at and above it, never. 320px leaves 284px of content box, and `방금` plus an
      // 8-syllable word needs 129px inside the 98px the collapsed table's word column
      // gets there — see the test that spends the bar column instead, further down.
      const NO_ELLIPSIS_FROM = 360;

      /** The columns in the order a player reads them; `''` is the bar, which has no label. */
      const LABELS = ['순번', '단어', '유사도', '순위', '', '온도'];
      const WITHOUT_BAR = LABELS.filter((l) => l !== '');

      /**
       * Two guesses at `width` — one ranked, so 순위 and 온도 are both populated and the
       * row is as wide as it ever gets — then everything worth measuring about the
       * readout, the document and the table in one round trip.
       */
      async function layoutAt(page, width, word) {
        await page.setViewportSize({ width, height: 800 });
        await submitViaEnter(page, puzzle.top10[0].word);
        await submitViaEnter(page, word);
        return page.evaluate(() => {
          const fit = (el) => ({
            cw: el.clientWidth,
            sw: el.scrollWidth,
            // +1 for sub-pixel text metrics: a 0.5px rounding is not a clipped word.
            clipped: el.scrollWidth > el.clientWidth + 1,
            text: el.textContent,
          });
          const edge = (sel) =>
            Math.round(document.querySelector(sel).getBoundingClientRect().right);
          const shown = (sel) => getComputedStyle(document.querySelector(sel)).display !== 'none';
          return {
            who: fit(document.querySelector('.latest .who')),
            word: fit(document.querySelector('.latest .word')),
            cell: fit(document.querySelector('tbody tr.fresh td.word')),
            height: document.querySelector('.latest').getBoundingClientRect().height,
            docSw: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
            labels: [...document.querySelectorAll('thead th')]
              .filter((th) => getComputedStyle(th).display !== 'none')
              .map((th) => th.textContent),
            barShown: shown('thead th.bar'),
            seqShown: shown('.latest .seq'),
            edges: {
              latest: { sim: edge('.latest .sim'), rank: edge('.latest .rank'), tier: edge('.latest .tier') },
              table: {
                sim: edge('tbody tr.fresh td.sim'),
                rank: edge('tbody tr.fresh td.rank'),
                tier: edge('tbody tr.fresh td.tier'),
              },
            },
          };
        });
      }

      for (const width of WIDTHS) {
        test(`holds a four-syllable guess and does not scroll sideways at ${width}px`, async () => {
          await withPage(async (page) => {
            const m = await layoutAt(page, width, word4);

            // The acceptance criterion, and the reason the line exists: the word is
            // whole. Asserted on .who as well as .word because the ellipsis lives on
            // .who — a clipped 방금 would pass a check on the word alone.
            assert.equal(m.who.clipped, false, `방금 line clipped at ${width}px: ${m.who.text}`);
            assert.equal(m.word.clipped, false, `the word was clipped at ${width}px: ${m.word.text}`);

            // A one-column page that scrolls sideways reads as a broken site. 26px of it
            // at 320px is what the bar column's 80px floor was buying.
            assert.ok(
              m.docSw <= m.innerW,
              `the page scrolls sideways at ${width}px (${m.docSw} in ${m.innerW})`,
            );

            // The fix must not be paid for with a taller sticky region: it sits over the
            // table, so growing it trades a clipped word for covered rows. 39.5px is one
            // line; two would be past 55.
            assert.ok(m.height <= 44, `.latest grew to ${m.height}px at ${width}px`);

            // Order and meaning of the columns, which the card put out of scope for
            // changing. Only the unlabelled bar folds, and only at ≤375px — every column
            // a player could name by its header survives at every width.
            assert.deepEqual(
              m.labels,
              width > 375 ? LABELS : WITHOUT_BAR,
              `columns changed at ${width}px`,
            );
            assert.equal(m.barShown, width > 375, `bar column visibility wrong at ${width}px`);
            // 순번 leaves the readout below 590px only — it is in the live region and on
            // the row, so it is the one reading that is free to go.
            assert.equal(m.seqShown, width > 590, `.latest 순번 visibility wrong at ${width}px`);
          });
        });
      }

      // ONDO-28. The four-syllable sweep above is the modal case; this is the worst one,
      // and it failed at both ends of the range for opposite reasons. At 376-396px the
      // word column's `nowrap` made its min-content the whole word, so `table-layout:
      // auto` could not shrink it and the *table* overflowed — 7px of horizontal scroll
      // on an iPhone 15, sliding the board under the thumb reading it. At 591-1280px the
      // readout mirrors the table, and with the bar pinned at 34% the word column got
      // 119px for a 141px reading, so the widest screens showed *less* of the word than a
      // 430px phone. One page for the whole sweep on purpose: eleven fresh contexts to
      // measure eleven viewports is ~20s of Chromium for arithmetic that does not
      // depend on a clean page.
      test('the longest word in the vocabulary fits at every width, and never scrolls', async () => {
        await withPage(async (page) => {
          for (const width of WIDTHS) {
            const m = await layoutAt(page, width, longestWord);

            // A one-column page that scrolls sideways reads as a broken site.
            assert.equal(
              m.docSw,
              m.innerW,
              `the page scrolls sideways at ${width}px (${m.docSw} in ${m.innerW})`,
            );

            // The 방금 line prints the word in full everywhere it has the room. Asserted
            // on .who, not .word: the ellipsis lives on .who, so a clipped 방금 would
            // pass a check on the word alone.
            if (width >= NO_ELLIPSIS_FROM) {
              assert.equal(
                m.who.clipped,
                false,
                `방금 line clipped at ${width}px: ${m.who.cw}px for ${m.who.sw}px of ${m.who.text}`,
              );
            }

            // Below that, the recovery is the highlighted row ~20px down, where the cell
            // wraps between Hangul syllable blocks. No `title` tooltip — hover-only
            // recovery is not recovery on a phone. So the row is never allowed to clip.
            assert.equal(m.cell.clipped, false, `the row cell clipped ${m.cell.text} at ${width}px`);
            assert.equal(m.cell.text, longestWord);

            // Not paid for with a taller sticky region: it sits over the table, so growing
            // it trades a clipped word for covered rows. 39.5px is one line, two are past 55.
            assert.ok(m.height <= 44, `.latest grew to ${m.height}px at ${width}px`);
          }
        });
      });

      test('the readout still shares the table’s right edges with a long word', async () => {
        // The alignment above is measured with a 4-syllable word at 1280px, where the
        // word column has slack. The fix for the desktop ellipsis moved the fixed column
        // from the bar to the word, and the first attempt — a `min-width` floor — left the
        // table over-subscribed, so it shrank 순번 to 40px against the readout's 44px. A
        // long word at the narrow end of the mirrored range is where that shows.
        await withPage(async (page) => {
          const m = await layoutAt(page, 591, longestWord);
          assert.deepEqual(m.edges.latest, m.edges.table, 'the readout no longer lines up');
        });
      });

      test('the readout still shares the table’s right edges at 620px', async () => {
        // The desktop layout this card preserves, pinned at the breakpoint rather than
        // only at 1280px: 620px is .wrap's max-width, so it is the narrowest width where
        // .latest still mirrors the table, and the first place a stray narrow rule would
        // show up.
        await withPage(async (page) => {
          const m = await layoutAt(page, 620, word4);
          assert.deepEqual(m.edges.latest, m.edges.table, 'the readout no longer lines up');
        });
      });
    });
  });

  describe('persistence', () => {
    test('guesses survive a reload', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, '바다');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('tbody tr');
        assert.equal(await page.$$eval('tbody tr', (r) => r.length), 2);
        assert.match(await page.textContent('.count'), /추측 2회/);
      });
    });

    test('progress is stored under a per-puzzle key', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        const saved = await page.evaluate((k) => localStorage.getItem(k), STORAGE_KEY);
        assert.ok(saved, `nothing stored at ${STORAGE_KEY}`);
        const parsed = JSON.parse(saved);
        assert.equal(parsed.guesses.length, 1);
        assert.equal(parsed.solved, false);
        assert.equal(parsed.revealed, null);
        // localStorage is readable by anything running on the origin, so the
        // neighbourhood must not be sitting in it during a game either.
        assert.equal(parsed.neighbours, null);
      });
    });

    test('corrupt stored progress does not break the page', async () => {
      await withPage(async (page) => {
        await page.evaluate((k) => localStorage.setItem(k, '{not json'), STORAGE_KEY);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('h1 .no');
        assert.equal(await page.$$eval('tbody tr', (r) => r.length), 0);
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    // Renaming the game changed the storage prefix, and a player mid-game when that
    // shipped had their board under the old one. Read as a fallback rather than
    // migrated: the stale key is scoped to a puzzle number, so it goes away by
    // itself tomorrow and there is nothing to clean up.
    test('a board saved under the pre-rename key is still found', async () => {
      await withPage(
        async (page) => {
          await page.waitForSelector('tbody tr');
          assert.deepEqual(await rowWords(page), ['고양이']);
          // Today's writes land on the new key, so the old one is read once and
          // then irrelevant.
          await submitViaEnter(page, '바다');
          const saved = JSON.parse(
            await page.evaluate((k) => localStorage.getItem(k), STORAGE_KEY),
          );
          assert.equal(saved.guesses.length, 2);
        },
        {
          setup: (page) =>
            page.addInitScript(
              ([key, body]) => localStorage.setItem(key, body),
              [
                `natmal-ondo:v1:${TEST_PUZZLE}`,
                JSON.stringify({
                  guesses: [
                    {
                      word: '고양이',
                      similarity: 12.34,
                      rank: null,
                      tier: { key: 'frozen', label: '얼음', emoji: '🧊' },
                      solved: false,
                    },
                  ],
                  solved: false,
                  revealed: null,
                }),
              ],
            ),
        },
      );
    });
  });

  describe('solving', () => {
    test('the answer ends the game and hides the form', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector('.solved');
        assert.match(await page.textContent('.solved h2'), /정답!/);
        assert.equal(await page.$$eval('form.guess', (f) => f.length), 0, 'form should be gone');
        assert.match(await page.textContent('.solved p'), /2번의 추측/);
      });
    });

    test('the solved state survives a reload', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector('.solved');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.solved');
        assert.equal(await page.$$eval('form.guess', (f) => f.length), 0);
      });
    });

    // The board is sorted hottest-first and is usually taller than the viewport, so
    // when the panel sat under the table a player who solved from thirty guesses
    // deep saw the input vanish and nothing else. "정답!" has to be where they
    // already are, which means the top of the page and the top of the viewport.
    describe('the end of the game is at the top', () => {
      const topOf = (page, selector) =>
        page.locator(selector).evaluate((el) => el.getBoundingClientRect().top);

      test('the panel is above the board in the document', async () => {
        await withPage(async (page) => {
          await submitViaEnter(page, '고양이');
          await submitViaEnter(page, puzzle.answer);
          await page.waitForSelector('.solved');
          // Document order, not pixels: this is the property a screen reader and a
          // print stylesheet see too.
          const before = await page.evaluate(() => {
            const panel = document.querySelector('.solved');
            const table = document.querySelector('table');
            return !!(
              table && panel.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING
            );
          });
          assert.ok(before, 'the end-of-game panel renders below the board');
          assert.ok(await topOf(page, '.solved') < await topOf(page, 'table'));
        });
      });

      test('solving from deep in a long board scrolls the news into view', async () => {
        await withPage(async (page) => {
          // Short viewport plus thirty guesses: the player is provably scrolled away
          // from the top when the answer lands, which is the case that failed.
          await page.setViewportSize({ width: 375, height: 500 });
          for (const g of CROWD) await submitViaEnter(page, g.word);
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          assert.ok(
            await page.evaluate(() => window.scrollY) > 100,
            'the test never scrolled away from the top',
          );
          await submitViaEnter(page, puzzle.answer);
          await page.waitForSelector('.solved');
          await page.waitForFunction(() => window.scrollY === 0);
          const box = await page.locator('.solved h2').boundingBox();
          assert.ok(box.y >= 0 && box.y < 500, `정답! is off-screen at y=${box.y}`);
        });
      });

      test('scrolling back to the board is not fought by the countdown', async () => {
        await withPage(async (page) => {
          await page.setViewportSize({ width: 375, height: 500 });
          for (const g of CROWD) await submitViaEnter(page, g.word);
          await submitViaEnter(page, puzzle.answer);
          await page.waitForSelector('.solved');
          await page.waitForFunction(() => window.scrollY === 0);
          // The panel's countdown re-renders once a second. An unlatched scroll would
          // yank the page back up under a player reading their own guesses.
          await page.evaluate(() => window.scrollTo(0, 400));
          await page.waitForTimeout(1400);
          assert.equal(
            await page.evaluate(() => window.scrollY),
            400,
            'something scrolled the page back to the top',
          );
        });
      });

      test('the solving guess is announced as the answer, first', async () => {
        await withPage(async (page) => {
          await submitViaEnter(page, puzzle.answer);
          await page.waitForSelector('.solved');
          // Same news, for someone who is not looking at the panel. Leading, because
          // appended it would arrive behind four numbers that stopped mattering.
          const spoken = await page.textContent('p.sr-only');
          assert.match(spoken, /^정답!/, `announcement did not lead with 정답: ${spoken}`);
          assert.ok(spoken.includes(puzzle.answer), spoken);
        });
      });
    });

    test('the share text is spoiler-free', async () => {
      await withPage(async (page) => {
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector('.solved');
        await page.click('.solved button');
        await page.waitForFunction(() => document.querySelector('.solved button')?.textContent?.includes('복사'));
        const text = await page.evaluate(() => navigator.clipboard.readText());
        assert.ok(text.includes(`#${TEST_PUZZLE}`), `share text missing puzzle number: ${text}`);
        assert.ok(!text.includes(puzzle.answer), `share text leaks the answer: ${text}`);
        assert.ok(!text.includes('고양이'), `share text leaks a guess: ${text}`);
        assert.match(text, /[🧊❄️💧🌤️🔥🌋]/u, `share text has no temperature strip: ${text}`);
      });
    });

    test('the share text describes the game, not just the result', async () => {
      // Counts, ranks and tiers only — that is what makes performance shareable
      // without breaking invariant 3. Opening with one of the answer's own neighbours
      // is the only way to *guarantee* a ranked guess before the winning one, which is
      // what the 순위 진입 line reports; a word like 고양이 may well never rank, and then
      // the line is correctly omitted and the test would be asserting nothing.
      await withPage(async (page) => {
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        await submitViaEnter(page, puzzle.top10[1].word);
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector('.solved');
        await page.click('.solved button');
        await page.waitForFunction(() =>
          document.querySelector('.solved button')?.textContent?.includes('복사'),
        );
        const text = await page.evaluate(() => navigator.clipboard.readText());
        assert.match(text, /^온도 Ondo #\d+$/m, `no titled header line: ${text}`);
        assert.match(text, /2번째 추측에 정답/, `no guess count: ${text}`);
        assert.match(text, /순위 진입 1번째 추측/, `no ladder-entry line: ${text}`);
        // A link, or every share is a screenshot of a game nobody can find.
        assert.ok(text.includes('https://ondo.omnia-core.com'), `no link: ${text}`);
        // Still nothing a reader could guess a word from — and the neighbour that was
        // guessed to produce the rank must not be in there either.
        assert.ok(!text.includes(puzzle.answer), `share text leaks the answer: ${text}`);
        assert.ok(!text.includes(puzzle.top10[1].word), `share text leaks a guess: ${text}`);
      });
    });

    test('the share strip is temperature emoji and nothing else', async () => {
      // The scale change redistributes the marks in the strip, so this is worth
      // pinning: no Hangul below the two header lines, and every mark from the
      // fixed six-emoji set, or the strip could start spelling out guesses.
      await withPage(async (page) => {
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        for (const w of ['고양이', '학교', '물', '불']) await submitViaEnter(page, w);
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector('.solved');
        await page.click('.solved button');
        await page.waitForFunction(() => document.querySelector('.solved button')?.textContent?.includes('복사'));
        // Found rather than indexed: the share text grew a conditional 순위 진입 line,
        // so the strip is not always the third one. The strip is the line made only of
        // marks from the six-emoji set, which is also what this test is about.
        const text = await page.evaluate(() => navigator.clipboard.readText());
        const strip = text
          .split('\n')
          .find((l) => l.length > 0 && l.replace(/[🧊❄️💧🌤️🔥🌋️]/gu, '') === '');
        assert.ok(strip, `no strip line in the share text: ${text}`);
        // Variation selectors ride along with ❄️ and 🌤️.
        assert.equal(strip.replace(/[🧊❄️💧🌤️🔥🌋️]/gu, ''), '', `strip has non-emoji marks: ${strip}`);
        assert.ok(!/[가-힣]/.test(strip), `strip contains Hangul: ${strip}`);
      });
    });
  });

  describe('giving up', () => {
    test('reveals the answer and ends the game', async () => {
      await withPage(async (page) => {
        page.on('dialog', (d) => d.accept());
        await submitViaEnter(page, '고양이');
        await page.click('button.ghost');
        await page.waitForSelector('.solved');
        assert.match(await page.textContent('.solved h2'), new RegExp(`정답은 ${puzzle.answer}`));
        assert.equal(await page.$$eval('form.guess', (f) => f.length), 0);
      });
    });

    test('the share text says how close the player got', async () => {
      // The 포기 counterpart of 순위 진입: a rank if they ever had one. Nobody shares a
      // loss that says only "포기", and "최고 3위까지" is a game worth telling someone
      // about. One neighbour guessed, so a rank is guaranteed.
      await withPage(async (page) => {
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        page.on('dialog', (d) => d.accept());
        await submitViaEnter(page, puzzle.top10[2].word);
        await page.click('button.ghost');
        await page.waitForSelector('.solved');
        await page.click('.solved button');
        await page.waitForFunction(() =>
          document.querySelector('.solved button')?.textContent?.includes('복사'),
        );
        const text = await page.evaluate(() => navigator.clipboard.readText());
        assert.match(text, /포기 · 1번 추측/, `no give-up line: ${text}`);
        assert.match(text, /최고 \d+위까지/, `no best rank: ${text}`);
        assert.ok(!text.includes(puzzle.answer), `share text leaks the answer: ${text}`);
        assert.ok(!text.includes(puzzle.top10[2].word), `share text leaks a guess: ${text}`);
      });
    });

    test('a cancelled confirm keeps the game going', async () => {
      await withPage(async (page) => {
        page.on('dialog', (d) => d.dismiss());
        await submitViaEnter(page, '고양이');
        await page.click('button.ghost');
        await page.waitForTimeout(300);
        assert.equal(await page.$$eval('.solved', (s) => s.length), 0);
        assert.equal(await page.$$eval('form.guess', (f) => f.length), 1);
      });
    });
  });

  // The answer's own neighbourhood, which is the game's only teaching moment: it
  // is what makes forty cold guesses make sense in hindsight. These ten words are
  // very nearly the answer, so absence during play is checked as carefully as
  // presence after it. Expected rows are resolved in-process (inv 20) and a
  // failure reports a position rather than a word.
  describe('the answer’s neighbours', () => {
    const NEAR = '.solved .near';
    const expected = puzzle.top10.map((n) => [
      n.word,
      (Math.round(n.similarity * 10000) / 100).toFixed(2),
    ]);

    /** [word, similarity] per drawn row, in DOM order. */
    const rows = (page) =>
      page.$$eval(`${NEAR} li`, (li) =>
        li.map((el) => [
          el.querySelector('.word')?.textContent,
          el.querySelector('.num')?.textContent,
        ]),
      );

    test('are listed closest first after solving', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector(NEAR);
        assert.deepEqual(await rows(page), expected);
      });
    });

    test('are listed closest first after giving up', async () => {
      await withPage(async (page) => {
        page.on('dialog', (d) => d.accept());
        await submitViaEnter(page, '고양이');
        await page.click('button.ghost');
        await page.waitForSelector(NEAR);
        assert.deepEqual(await rows(page), expected);
      });
    });

    test('are absent while the game is in progress', async () => {
      // Includes the closest neighbour there is: getting a rank of 1 must not start
      // the list either. The other two are cold filler, and are resolved rather
      // than hard-coded — `학교` was a safe cold word until the play order was
      // generated and #500 became `학생`, whose #3 neighbour it is (ONDO-14).
      // A filler must not *contain* a neighbour either, or the substring check
      // below would trip on the filler's own row (학교 inside 학교생활).
      const near = puzzle.top10.map((n) => n.word);
      const cold = vocab
        .filter((w) => w !== puzzle.answer && !near.some((n) => w.includes(n)))
        .slice(0, 2);
      const guesses = [...cold, puzzle.top10[0].word];

      await withPage(async (page) => {
        assert.equal(await page.locator('.near').count(), 0, 'shown before a guess');
        // The empty board is the baseline, not the empty string. A neighbour can be an
        // ordinary Korean word that the app's own copy already uses — #500's #6 is 매일,
        // which is in the countdown's help text — and hard-coding around that would go
        // stale the next time the play order is regenerated, exactly as `학교` did.
        // Only what *appeared* between here and the guesses can have been carried by a
        // guess response, which is the leak this test is about.
        const before = await page.content();
        for (const w of guesses) await submitViaEnter(page, w);
        assert.equal(await page.locator('.near').count(), 0, 'shown mid-game');
        // Not merely undrawn — the words must not be in the document at all, which
        // is what would happen if a guess response had carried them. #1 is skipped
        // because it was just guessed, so it is legitimately on the board.
        const html = await page.content();
        const checked = [];
        for (let i = 1; i < puzzle.top10.length; i++) {
          const word = puzzle.top10[i].word;
          if (before.includes(word)) continue;
          checked.push(word);
          assert.ok(!html.includes(word), `neighbour #${i + 1} (${word}) is in the DOM`);
        }
        // Or a day whose whole reveal list happens to be common copy would assert nothing.
        assert.ok(checked.length >= 5, `only ${checked.length} neighbours were checkable`);
      });
    });

    test('survive a reload of a finished puzzle', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector(NEAR);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(NEAR);
        assert.deepEqual(await rows(page), expected);
      });
    });

    test('are not added to the share text', async () => {
      await withPage(async (page) => {
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        await submitViaEnter(page, puzzle.answer);
        await page.waitForSelector(NEAR);
        await page.click('.solved button');
        await page.waitForFunction(() =>
          document.querySelector('.solved button')?.textContent?.includes('복사'),
        );
        const text = await page.evaluate(() => navigator.clipboard.readText());
        for (let i = 0; i < puzzle.top10.length; i++) {
          assert.ok(!text.includes(puzzle.top10[i].word), `share text leaks neighbour #${i + 1}`);
        }
      });
    });
  });

  // Midnight KST while the tab is open. The server resolves the day per request, so
  // once it has rolled over, a guess made on the old board comes back scored against
  // a different answer — which is worse than useless, because it contradicts the rows
  // already on screen and there is no way for the player to tell.
  describe('KST rollover', () => {
    const NEXT_PUZZLE = TEST_PUZZLE + 1;
    const NEXT_KEY = `ondo:v1:${NEXT_PUZZLE}`;

    /**
     * Make the server look like it has moved on to the next puzzle, by rewriting
     * nothing but the puzzle number the three endpoints report. ONDO_PUZZLE pins the
     * real server to #500, and the client's contract is the number, so this is the
     * whole of what a rollover looks like from the page's side.
     */
    async function serverMovesOn(page) {
      const renumber = async (route, extra = {}) => {
        const res = await route.fetch();
        const body = await res.json();
        await route.fulfill({
          status: res.status(),
          json: { ...body, puzzleNumber: NEXT_PUZZLE, ...extra },
        });
      };
      await page.route('**/api/puzzle', (route) => renumber(route, { msUntilRollover: 86400000 }));
      await page.route('**/api/guess', (route) => renumber(route));
      await page.route('**/api/reveal', (route) => renumber(route));
    }

    const sleepMachine = (page, ms) => page.evaluate((n) => window.__sleep(n), ms);
    const wake = (page) =>
      page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const onPuzzle = (page, n) =>
      page.waitForFunction((want) => document.querySelector('h1 .no')?.textContent === want, `#${n}`);

    const countdownSeconds = async (page) => {
      const [h, m, s] = (await page.textContent('.solved p .num')).trim().split(':').map(Number);
      return h * 3600 + m * 60 + s;
    };

    test('a guess scored on another puzzle is refused, not appended', async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        assert.deepEqual(await rowWords(page), ['고양이']);

        await serverMovesOn(page);
        await page.fill(INPUT, '바다');
        await page.press(INPUT, 'Enter');
        await onPuzzle(page, NEXT_PUZZLE);

        assert.equal(await page.$$eval('tbody tr', (r) => r.length), 0, '어제 rows survived');
        assert.match(await page.textContent('.notice'), /새 단어/);
        assert.ok(await page.$('.empty'), 'the new day should start from the empty state');
        // The word is still worth guessing, so it stays in the box — and the caret
        // and IME context stay with it.
        assert.equal(await page.inputValue(INPUT), '바다');
        assert.equal(await focusedLabel(page), '추측할 단어');
      });
    });

    test("the previous day's progress is left intact and unmixed", async () => {
      await withPage(async (page) => {
        await submitViaEnter(page, '고양이');
        await serverMovesOn(page);
        await submitViaEnter(page, '바다');
        await onPuzzle(page, NEXT_PUZZLE);

        const read = async (key) => JSON.parse(await page.evaluate((k) => localStorage.getItem(k), key));
        const yesterday = await read(STORAGE_KEY);
        assert.deepEqual(yesterday.guesses.map((g) => g.word), ['고양이'], 'yesterday was rewritten');
        assert.equal(yesterday.solved, false);
        const today = await read(NEXT_KEY);
        assert.deepEqual(today.guesses, [], "yesterday's rows leaked into today's key");
      });
    });

    test('rollover is noticed on return to the tab, with no countdown tick', async () => {
      await withPage(
        async (page) => {
          await submitViaEnter(page, '고양이');
          await serverMovesOn(page);
          // 26 hours is past any possible deadline. setInterval(1000) is neutralised
          // in this context, so the countdown cannot be what noticed.
          await sleepMachine(page, 26 * 3600 * 1000);
          await wake(page);
          await onPuzzle(page, NEXT_PUZZLE);

          assert.equal(await page.$$eval('tbody tr', (r) => r.length), 0);
          assert.match(await page.textContent('.notice'), /새 단어/);
          assert.equal(await focusedLabel(page), '추측할 단어', 'the recovery moved focus');
        },
        { setup: (page) => page.addInitScript(suspendableClock) },
      );
    });

    test('the countdown recovers wall-clock time rather than resuming', async () => {
      await withPage(
        async (page) => {
          // The countdown is only on screen once the day is over for this player —
          // an always-visible one would be the timer invariant 5 rules out.
          await submitViaEnter(page, puzzle.answer);
          await page.waitForSelector('.solved');
          const before = await countdownSeconds(page);
          const shown = await page.textContent('.solved p .num');

          // Never sleep past rollover. A fixed 30 minutes made this test fail for the
          // last half hour of every Seoul day: the countdown correctly floors at 0, so
          // `moved` became "however much was left" rather than the length of the gap,
          // and the assertion read as a countdown bug at 23:34 and passed at 23:29.
          const gap = Math.min(30 * 60, Math.floor(before / 2));
          await sleepMachine(page, gap * 1000);
          await wake(page);
          await page.waitForFunction(
            (prev) => document.querySelector('.solved p .num')?.textContent !== prev,
            shown,
          );

          const moved = before - (await countdownSeconds(page));
          assert.ok(
            Math.abs(moved - gap) <= 10,
            `countdown moved ${moved}s over a ${gap}s gap, expected ~${gap}`,
          );
        },
        { setup: (page) => page.addInitScript(suspendableClock) },
      );
    });

    test("giving up after rollover does not print the new day's answer", async () => {
      await withPage(async (page) => {
        page.on('dialog', (d) => d.accept());
        await submitViaEnter(page, '고양이');
        await serverMovesOn(page);
        await page.click('button.ghost');
        await onPuzzle(page, NEXT_PUZZLE);

        assert.equal(await page.$$eval('.solved', (s) => s.length), 0, 'ended the wrong day');
        assert.match(await page.textContent('.notice'), /새 단어/);
        await assertAnswerNotOnPage(page, 'the answer reached the page');
      });
    });
  });
});
