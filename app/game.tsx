'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type Tier = { key: string; label: string; emoji: string };
/** A tier plus the last rank inside it. `maxRank` is null for 얼음, which has no top. */
type ScaleStep = Tier & { maxRank: number | null };
type Guess = {
  word: string;
  similarity: number;
  rank: number | null;
  tier: Tier;
  solved: boolean;
};
// A guess plus the number it was. Derived, never stored — see `ordered` below.
type Row = Guess & { order: number };
type Meta = {
  puzzleNumber: number;
  ladderSize: number;
  /** Guessable words. Named in the footer, so it comes from the server, not a literal. */
  vocabSize: number;
  /** The whole temperature scale, hottest first, drawn as a list in the help text. */
  scale: ScaleStep[];
  ceiling: number;
  msUntilRollover: number;
};
// The answer's nearest words. Only ever arrives on a response that ends the
// puzzle — /api/reveal, or the solving guess — so this is null for the whole game.
type Neighbour = { word: string; similarity: number };

const STORAGE_PREFIX = 'ondo:v1:';

// The key the game used when it was called 낱말온도. Read as a fallback, not
// migrated: a player mid-game when the rename shipped keeps today's board, and the
// stale key expires on its own tomorrow because keys are per puzzle number.
const LEGACY_STORAGE_PREFIX = 'natmal-ondo:v1:';

type Saved = {
  guesses: Guess[];
  solved: boolean;
  revealed: string | null;
  neighbours: Neighbour[] | null;
};

// The board carries the number of the puzzle it belongs to. Keeping the two in one
// state means a rollover replaces them together and there is no render — however
// brief — where today's number is paired with yesterday's rows. That pairing is
// what would write yesterday's board under today's storage key.
type Board = Saved & { puzzleNumber: number };

// A stable empty array: `board?.guesses ?? []` would hand the memos a new identity
// on every render before the puzzle has loaded.
const NO_GUESSES: Guess[] = [];

// Said in the notice region, which is a line of text — the day turning is not an
// event that deserves a modal.
const ROLLED_OVER = '자정이 지나 새 단어로 바뀌었어요. 어제 기록은 그대로 저장돼 있어요.';
const ROLLOVER_FAILED = '날이 바뀌었어요. 새로고침 해주세요.';

function load(puzzleNumber: number): Saved {
  const empty: Saved = { guesses: [], solved: false, revealed: null, neighbours: null };
  if (typeof window === 'undefined') return empty;
  try {
    const raw =
      window.localStorage.getItem(STORAGE_PREFIX + puzzleNumber) ??
      window.localStorage.getItem(LEGACY_STORAGE_PREFIX + puzzleNumber);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<Saved>;
    // Filtered per entry rather than trusted wholesale: the list is rendered as
    // `similarity.toFixed(2)`, so one hand-edited row without a number would take
    // the finished page down with a TypeError.
    const near = (Array.isArray(parsed.neighbours) ? parsed.neighbours : []).filter(
      (n: unknown): n is Neighbour =>
        typeof (n as Neighbour)?.word === 'string' &&
        typeof (n as Neighbour)?.similarity === 'number',
    );
    return {
      guesses: Array.isArray(parsed.guesses) ? parsed.guesses : [],
      solved: Boolean(parsed.solved),
      revealed: typeof parsed.revealed === 'string' ? parsed.revealed : null,
      neighbours: near.length > 0 ? near : null,
    };
  } catch {
    return empty;
  }
}

function save(puzzleNumber: number, state: Saved) {
  try {
    window.localStorage.setItem(STORAGE_PREFIX + puzzleNumber, JSON.stringify(state));
  } catch {
    /* private browsing / quota — the game still works for this session */
  }
}

// One sentence per accepted guess, announced and never drawn. A scored guess
// writes nothing visible except a row that sorts by temperature — so at any real
// guess count it lands below the fold, and a screen-reader player was told
// nothing at all. Commas rather than the `·` used on screen: assistive tech reads
// a middle dot inconsistently, and this string is only ever spoken.
//
// The guess number leads, because the 순번 column is the one reading a screen
// reader cannot get by re-reading the table: every other cell is on the row, but
// the ordinal only means anything against the chronological order the sort hides.
function announcement(g: Row) {
  const parts = [`${g.order}번째`, g.word, `유사도 ${g.similarity.toFixed(2)}`];
  if (g.rank !== null) parts.push(`${g.rank}위`);
  parts.push(g.tier.label);
  // 정답 leads, for the same reason the panel moved to the top of the page: it is
  // the one reading that ends the game, and appended it would arrive behind four
  // numbers that stopped mattering the moment it was true.
  return g.solved ? `정답! ${parts.join(', ')}` : parts.join(', ');
}

/**
 * A rank in Korean myriads: 100 → "100", 1000 → "1000", 22000 → "2만 2천".
 *
 * `toLocaleString` cannot do this — ko-KR gives "22,000", and the footer is a
 * sentence, not a table. Korean groups by 만 (10⁴), so a comma every three digits
 * is the wrong grouping to read aloud.
 */
function krRank(n: number) {
  if (n < 10000) return String(n);
  const man = Math.floor(n / 10000);
  const rest = n % 10000;
  if (rest === 0) return `${man}만`;
  if (rest % 1000 === 0) return `${man}만 ${rest / 1000}천`;
  return `${man}만 ${rest}`;
}

/** The pool size, rounded down to 만: 172,949 → "17만". An exact count reads as noise. */
function krApprox(n: number) {
  return n < 10000 ? String(n) : `${Math.floor(n / 10000)}만`;
}

function formatCountdown(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

/**
 * The parts of `Meta` that are the same for every puzzle and every player, handed
 * over by the server component in page.tsx instead of waited for.
 *
 * They are in `Meta` too, and /api/puzzle still sends them — this is the *initial*
 * copy, not a second source. Before it existed the help text rendered `0 단어` and
 * an empty tier list until the first fetch resolved, which is what a crawler that
 * does not run JavaScript sees for the whole visit: Naver's Yeti indexed a page
 * whose only stated numbers were wrong.
 */
export type Statics = Pick<Meta, 'ladderSize' | 'vocabSize' | 'scale'>;

export default function Game({ statics }: { statics: Statics }) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [input, setInput] = useState('');
  const [notice, setNotice] = useState('');
  // Spoken-only counterpart to `notice`, which stays the single *visible* status
  // region. A guess either errors or scores, so the two never fire together.
  const [announce, setAnnounce] = useState('');
  const [busy, setBusy] = useState(false);
  const [latest, setLatest] = useState<string | null>(null);
  // The instant the day turns, in client-clock terms. Every reading of the
  // countdown is derived from this and Date.now(), never counted down, so a gap in
  // the ticks cannot leave the page on a day the server has already left.
  const [rolloverAt, setRolloverAt] = useState<number | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  const composing = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const rolling = useRef(false);

  const guesses = board?.guesses ?? NO_GUESSES;
  const solved = board?.solved ?? false;
  const revealed = board?.revealed ?? null;
  const neighbours = board?.neighbours ?? null;

  /** Seat a puzzle together with its own saved board. */
  const adopt = useCallback((data: Meta) => {
    setMeta(data);
    setRolloverAt(Date.now() + data.msUntilRollover);
    setCountdown(data.msUntilRollover);
    setBoard({ puzzleNumber: data.puzzleNumber, ...load(data.puzzleNumber) });
  }, []);

  // Load today's puzzle, then rehydrate that day's saved progress.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch('/api/puzzle', { cache: 'no-store' });
        const data: Meta = await res.json();
        if (!alive) return;
        adopt(data);
      } catch {
        if (alive) setNotice('퍼즐을 불러오지 못했어요. 새로고침 해주세요.');
      }
    })();
    return () => {
      alive = false;
    };
  }, [adopt]);

  // Move the page onto the new day: re-ask the server which puzzle it is now, and
  // seat that puzzle's own board — empty on a fresh day, and yesterday's rows stay
  // where they are under yesterday's key. Called from the countdown reaching the
  // deadline, from coming back to the tab, and from a response that arrived scored
  // against a different day. Re-seating in place rather than reloading is what lets
  // the player be told why their board just changed.
  const rollOver = useCallback(async () => {
    if (rolling.current) return;
    rolling.current = true;
    try {
      const res = await fetch('/api/puzzle', { cache: 'no-store' });
      const data: Meta = await res.json();
      adopt(data);
      setLatest(null);
      setAnnounce('');
      setNotice(ROLLED_OVER);
      rolling.current = false;
    } catch {
      // Stays latched on purpose: the countdown is past its deadline, so releasing
      // the guard would retry once a second for as long as the network is down.
      // Nothing is at risk in the meantime — submit() and giveUp() refuse to touch
      // the board when the response disagrees about the day.
      setNotice(ROLLOVER_FAILED);
    }
  }, [adopt]);

  // Countdown to the next KST midnight, recomputed from the clock on every tick
  // rather than decremented. A sleeping laptop or a background-throttled tab stops
  // delivering ticks, and subtracting 1000 per tick would then hold the page on
  // yesterday's puzzle for as long as it was away — while /api/guess had already
  // moved on to today's answer.
  useEffect(() => {
    if (rolloverAt === null) return;
    const sync = () => {
      const remaining = rolloverAt - Date.now();
      setCountdown(Math.max(0, remaining));
      if (remaining <= 0) rollOver();
    };
    const id = setInterval(sync, 1000);
    // The interval only covers the tab that stayed awake. These two cover the tab
    // that did not: both fire on return without any timer having survived.
    const onWake = () => {
      if (document.visibilityState !== 'hidden') sync();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [rolloverAt, rollOver]);

  // One write per board, under the key the board itself names.
  useEffect(() => {
    if (!board) return;
    const { puzzleNumber, ...saved } = board;
    save(puzzleNumber, saved);
  }, [board]);

  const submit = useCallback(async () => {
    if (!meta || busy || solved) return;
    const word = input.normalize('NFC').trim().replace(/\s+/g, '');
    if (!word) return;

    // A repeat is answered from state and never sent, so it costs no guess and the
    // board keeps the number the word had the first time. Saying which number that
    // was is the point: the table is sorted by temperature, so "did I already try
    // this, and when?" is otherwise a scan of every row.
    const repeated = guesses.findIndex((g) => g.word === word);
    if (repeated !== -1) {
      const existing = guesses[repeated];
      setNotice(
        `이미 추측한 단어예요 — ${repeated + 1}번째 추측, ${existing.similarity.toFixed(2)}`,
      );
      setLatest(word);
      setInput('');
      return;
    }

    setBusy(true);
    setNotice('');
    // Clear immediately rather than after the response, so the box is ready for
    // the next word straight away and nothing typed during the request is lost.
    setInput('');
    try {
      const res = await fetch('/api/guess', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // `n` is this guess's number (repeats returned above), for the stats row the
        // server records if this guess solves the puzzle.
        body: JSON.stringify({ word, n: guesses.length + 1 }),
      });
      const data = await res.json();
      if (!res.ok) {
        // A word that is not in the vocabulary is cleared rather than put back: the
        // whole word is what was rejected, so there is nothing in it to edit, and
        // leaving it in the box means the next guess starts by deleting it. Every
        // other error is a typo the player can fix, so those keep the text. Name the
        // word in the notice when it is cleared — otherwise clearing the box throws
        // away the only record of what was refused.
        const unknown = data.error === 'unknown_word';
        setNotice(
          unknown
            ? `${word} — ${data.message ?? '아직 이 게임 어휘에 없는 단어예요.'}`
            : (data.message ?? '추측을 처리하지 못했어요.'),
        );
        if (!unknown) setInput(word);
        return;
      }
      // The server resolves the day per request. If it rolled over while this tab
      // was asleep, this similarity was measured against *today's* answer, and next
      // to yesterday's rows it is not merely unhelpful but contradictory — the
      // player's warmest words start disagreeing with each other. So drop it and
      // move the page onto the new day instead of mixing two answers in one table.
      if (data.puzzleNumber !== meta.puzzleNumber) {
        // Still a word worth guessing, just on the new puzzle.
        setInput(word);
        await rollOver();
        return;
      }
      const guess: Guess = data;
      setLatest(guess.word);
      // A new word always lands at the end of the board, so its number is the one
      // after the last — the same value `ordered` will derive for it.
      setAnnounce(announcement({ ...guess, order: guesses.length + 1 }));
      // Ignore the response if a rollover landed while it was in flight; `meta` here
      // is the day the guess was sent on.
      setBoard((prev) =>
        prev && prev.puzzleNumber === meta.puzzleNumber
          ? {
              ...prev,
              guesses: [...prev.guesses, guess],
              solved: prev.solved || guess.solved,
              // Present on the solving response only, so this is the one guess
              // that can seat the list.
              neighbours: (data.top10 as Neighbour[] | undefined) ?? prev.neighbours,
            }
          : prev,
      );
    } catch {
      setNotice('네트워크 오류예요. 다시 시도해 주세요.');
      setInput(word);
    } finally {
      setBusy(false);
      // Only refocus if focus actually left — clicking the 입력 button is the one
      // case. Calling focus() on an already-focused input drops the IME back to
      // Latin mode on macOS/Chrome, which would make the player re-press 한/영
      // after every single guess.
      if (document.activeElement !== inputRef.current) inputRef.current?.focus();
    }
  }, [meta, busy, solved, input, guesses, rollOver]);

  const giveUp = useCallback(async () => {
    if (!meta || solved || revealed) return;
    if (!window.confirm('정답을 확인하면 오늘 퍼즐은 종료됩니다. 계속할까요?')) return;
    try {
      const res = await fetch('/api/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ n: guesses.length }),
      });
      const data = await res.json();
      // Same day check as submit(), and here it matters more: printing today's
      // answer under "정답은 … 였어요" would hand it over before the player has
      // made a single guess on today's puzzle.
      if (data.puzzleNumber !== meta.puzzleNumber) {
        await rollOver();
        return;
      }
      setBoard((prev) =>
        prev && prev.puzzleNumber === meta.puzzleNumber
          ? {
              ...prev,
              revealed: data.answer as string,
              neighbours: (data.top10 as Neighbour[] | undefined) ?? null,
            }
          : prev,
      );
    } catch {
      setNotice('정답을 불러오지 못했어요.');
    }
  }, [meta, solved, revealed, guesses, rollOver]);

  // The board in the order it was played, each row carrying its own guess number.
  //
  // The ordinal is derived from position rather than stored on the guess, and that
  // is what makes it correct for free: `guesses` is append-only and submit() never
  // appends a word already on it, so index+1 IS the guess number by construction —
  // a repeat cannot advance it, and there is no second copy of the count to fall
  // out of step. It also means boards saved before this column existed get their
  // numbers back on load, with no migration.
  const ordered = useMemo<Row[]>(
    () => guesses.map((g, i) => ({ ...g, order: i + 1 })),
    [guesses],
  );

  // Sorted hottest-first, which is the view that helps you triangulate. The most
  // recent guess is highlighted in place rather than pinned, so you can see where
  // it landed relative to everything else.
  const sorted = useMemo(
    () => [...ordered].sort((a, b) => b.similarity - a.similarity),
    [ordered],
  );
  const best = sorted[0] ?? null;

  // The row `latest` names. Looked up rather than kept as its own copy of the
  // guess, so it cannot disagree with the table — and so re-guessing a word the
  // player already tried re-shows that word's score, which is the one useful
  // thing to do with a duplicate.
  const latestGuess = useMemo(
    () => (latest === null ? null : ordered.find((g) => g.word === latest) ?? null),
    [latest, ordered],
  );

  // Scaled against the day's own closest neighbour, so the bar means the same
  // thing daily. Shared by the table and the .latest readout — two copies of this
  // expression would eventually disagree, and the two bars sit 30px apart.
  const barPct = useCallback(
    (g: Guess) =>
      meta ? Math.max(2, Math.min(100, (g.similarity / Math.max(meta.ceiling, 1)) * 100)) : 2,
    [meta],
  );

  /**
   * What gets copied by 결과 공유. Invariant 3 still holds — no words, not even wrong
   * ones — so everything here is a count, a rank or a tier.
   *
   * It used to be three lines: number, outcome, strip. That says whether you won and
   * nothing about how, which makes every share look the same and gives a reader no
   * reason to care. The two facts that actually describe a game are how many guesses
   * it took and **how fast you got on the ladder** — the guess where a rank first
   * appeared is the moment the game turns from blind to solvable, and it is the one
   * number worth bragging about. For a game that ended in 포기, the equivalent is how
   * close you got before quitting.
   *
   * Deliberately not included: any similarity number (illegible next to a rank),
   * elapsed time (not tracked, and a clock is what invariant 5 rules out), and any
   * adjective grading the player. The numbers are the excitement.
   */
  const shareText = useMemo(() => {
    if (!meta) return '';
    const lines = [`온도 Ondo #${meta.puzzleNumber}`];

    // The guess a rank first appeared on, counted chronologically. `guesses` is
    // append-only, so index + 1 is the guess number for the same reason `ordered`
    // can derive 순번 that way.
    const ladderAt = guesses.findIndex((g) => g.rank !== null) + 1;

    if (solved) {
      lines.push(`${guesses.length}번째 추측에 정답 🎉`);
      // Redundant when the winning guess was also the first ranked one, which is
      // every 1-guess game and most 2-guess ones.
      if (ladderAt > 0 && ladderAt < guesses.length) {
        lines.push(`순위 진입 ${ladderAt}번째 추측`);
      }
    } else {
      lines.push(`포기 · ${guesses.length}번 추측`);
      const bestRank = guesses.reduce<number | null>(
        (acc, g) => (g.rank === null ? acc : acc === null ? g.rank : Math.min(acc, g.rank)),
        null,
      );
      // A rank if they ever got one, the hottest tier otherwise — "최고 온도 🧊 얼음"
      // is a truthful and quite funny line, and better than omitting the stat.
      if (bestRank !== null) lines.push(`최고 ${bestRank}위까지`);
      else if (best) lines.push(`최고 온도 ${best.tier.emoji} ${best.tier.label}`);
    }

    // Chronological tier strip, downsampled to at most 12 marks so a 200-guess
    // game still shares as one readable line — and it never reveals a word.
    const step = Math.max(1, Math.ceil(guesses.length / 12));
    lines.push(
      guesses
        .filter((_, i) => i % step === 0)
        .map((g) => g.tier.emoji)
        .join(''),
    );
    // Last, where a link belongs in a pasted share: without it every one of these
    // is a screenshot of a game nobody can find.
    lines.push('https://ondo.omnia-core.com');
    return lines.join('\n');
  }, [meta, solved, guesses, best]);

  const share = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(shareText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setNotice('클립보드에 복사하지 못했어요.');
    }
  }, [shareText]);

  const finished = solved || revealed !== null;

  // Put the player back at the top the moment the game ends, so the panel that now
  // renders there is actually in front of them. Solving usually happens scrolled
  // deep into a board taller than the viewport, and moving the panel up without
  // this would have traded "the news is below you" for "the news is above you".
  //
  // Latched on the transition, not run whenever `finished` is true: without the
  // ref, any later render — the countdown ticks once a second — would yank the page
  // back up while the player was scrolling down to re-read their guesses. Released
  // when `finished` goes false again, which is a rollover onto a fresh day.
  const jumpedToEnd = useRef(false);
  useEffect(() => {
    if (!finished) {
      jumpedToEnd.current = false;
      return;
    }
    if (jumpedToEnd.current) return;
    jumpedToEnd.current = true;
    // Not scrollIntoView on the panel: the header carries the puzzle number, and
    // aligning the panel to the viewport top would scroll it away for no gain.
    window.scrollTo({ top: 0 });
  }, [finished]);

  return (
    <main className="wrap">
      <header className="top">
        <h1 className="title">
          {/* Decorative: the wordmark immediately after it says the name already. Served
              from /public rather than inlined so it is cached once instead of re-sent in
              the markup, and so app/icon.svg — which Next hashes into a metadata route,
              out of reach of a plain link — has an addressable twin. */}
          <img className="mark" src="/logo.svg" alt="" width={18} height={18} />
          Ondo
          {meta && <span className="no num">#{meta.puzzleNumber}</span>}
        </h1>
        <span className="count num">{guesses.length > 0 && `추측 ${guesses.length}회`}</span>
      </header>

      {/* The end of the game, above everything it is about. The board is sorted
          hottest-first and is usually taller than the viewport, so when this sat
          under the table a player who solved from thirty guesses deep saw the form
          vanish and nothing else — the one line that says the game is over was a
          screen and a half below where they were looking. Directly after the
          header, in the space the form occupies during play: the two are mutually
          exclusive, so nothing jumps around.

          The countdown and the neighbour list come with it rather than staying
          behind. They are the same thing — what happens now that it is over — and
          splitting them would mean reading the outcome, scrolling past your own
          board, and finding the rest of the outcome. */}
      {finished && (
        <div className="solved">
          <h2>
            {solved
              ? `정답! ${guesses[guesses.length - 1]?.word ?? ''}`
              : `정답은 ${revealed} 였어요`}
          </h2>
          <p>
            {solved ? `${guesses.length}번의 추측으로 맞혔습니다. ` : ''}
            {countdown !== null && (
              <>
                다음 단어까지 <span className="num">{formatCountdown(countdown)}</span>
              </>
            )}
          </p>
          {/* The answer's own neighbourhood, closest first — the only answer the
              game has to "why was everything I tried cold?". Rendered from state
              that can only have been filled by a response that ended the puzzle,
              so it cannot appear mid-game; `finished` gates the whole panel. */}
          {neighbours && (
            <section className="near">
              <h3>정답과 가까운 단어</h3>
              <ol>
                {neighbours.map((n) => (
                  <li key={n.word}>
                    <span className="word">{n.word}</span>
                    <span className="num">{n.similarity.toFixed(2)}</span>
                  </li>
                ))}
              </ol>
            </section>
          )}
          <div className="row-actions">
            <button className="ghost" onClick={share}>
              {copied ? '복사했어요' : '결과 공유'}
            </button>
          </div>
        </div>
      )}

      {!finished && (
        <form
          className="guess"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            // Hangul is assembled by the IME across several keystrokes. Without
            // these guards, Enter mid-composition submits a half-formed syllable
            // (e.g. "ㅂ" or "바" while typing 바다) and burns a guess.
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              if (composing.current || e.nativeEvent.isComposing) {
                e.preventDefault();
              }
            }}
            placeholder="추측 입력..."
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            inputMode="text"
            maxLength={12}
            aria-label="추측할 단어"
            // Deliberately never disabled. Disabling a focused input makes the
            // browser blur it and tear down the IME context, so it returns in
            // Latin mode — the player would have to re-press 한/영 every guess.
            // submit() guards on `busy` instead.
            autoFocus
          />
          <button
            type="submit"
            // Keep focus in the input when the button is clicked. Without this the
            // button takes focus, and handing it back with focus() resets the IME.
            onMouseDown={(e) => e.preventDefault()}
            disabled={busy || !meta || !input.trim()}
          >
            입력
          </button>
        </form>
      )}

      <div className="notice" role="status" aria-live="polite">
        {notice}
      </div>

      {/* The result of a guess, for people who are not reading the table. Read as
          one atomic sentence so the word, the number and the temperature arrive
          together rather than as three fragments. */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announce}
      </p>

      {/* The guess just made, next to the box it was typed into. The table is
          sorted hottest-first, so a cold guess — most of them — lands near the
          bottom of a list that is taller than the viewport, and the answer to the
          only question the game asks ("how close was that?") ends up below the
          fold. This line is that answer, and it is deliberately a duplicate: the
          row stays where it sorted, still marked `.fresh`, so the player can also
          see where the word landed relative to everything else.

          Sticky rather than merely first, because at thirty guesses the player is
          usually scrolled into the table with the input off-screen, and "readable
          without scrolling" has to hold there too. Not aria-live: `announce`
          above already speaks this, and two live regions carrying the same text
          would make a screen reader say it twice. */}
      {latestGuess && !finished && (
        <div className="latest">
          {/* Carries the 순번 cell purely so the four readings to its right stay in
              their table columns. Re-guessing a word shows that word's original
              number here, which is the honest answer to "when did I try this?". */}
          <span className="seq num">{latestGuess.order}</span>
          <span className="who">
            <span className="lede">방금</span>
            <span className="word">{latestGuess.word}</span>
          </span>
          <span className="sim num">{latestGuess.similarity.toFixed(2)}</span>
          <span className={`rank num${latestGuess.rank === null ? ' none' : ''}`}>
            {latestGuess.rank === null ? '—' : `${latestGuess.rank}위`}
          </span>
          <span className="bar">
            <span>
              <i
                className={`bg-${latestGuess.tier.key}`}
                style={{ width: `${barPct(latestGuess)}%` }}
              />
            </span>
          </span>
          <span className={`tier t-${latestGuess.tier.key}`}>
            <span aria-hidden="true">{latestGuess.tier.emoji}</span> {latestGuess.tier.label}
          </span>
        </div>
      )}

      {guesses.length === 0 && !finished && (
        <p className="empty">
          아무 단어나 입력해 보세요.
          <br />
          뜻이 가까울수록 온도가 올라갑니다.
        </p>
      )}

      {guesses.length > 0 && (
        <table>
          <thead>
            <tr>
              <th className="seq">순번</th>
              <th className="word">단어</th>
              <th className="sim">유사도</th>
              <th className="rank">순위</th>
              <th className="bar" />
              <th className="tier">온도</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((g) => {
              const pct = barPct(g);
              return (
                <tr key={g.word} className={g.word === latest ? 'fresh' : undefined}>
                  {/* Which guess this was. The table is sorted by temperature, so
                      without this the order the words were tried in — the one thing
                      the player actually did — is not recoverable from the board. */}
                  <td className="seq num">{g.order}</td>
                  <td className="word">{g.word}</td>
                  <td className="sim num">{g.similarity.toFixed(2)}</td>
                  <td className={`rank num${g.rank === null ? ' none' : ''}`}>
                    {g.rank === null ? '—' : `${g.rank}위`}
                  </td>
                  <td className="bar">
                    <span>
                      <i className={`bg-${g.tier.key}`} style={{ width: `${pct}%` }} />
                    </span>
                  </td>
                  <td className={`tier t-${g.tier.key}`}>
                    {/* The emoji is decoration; the Korean label is the text. Left
                        readable, a screen reader says "얼음 큐브 얼음". The label
                        also keeps the temperature off colour alone. */}
                    <span aria-hidden="true">{g.tier.emoji}</span> {g.tier.label}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {best && !finished && (
        <p className="best">
          가장 가까운 추측: <b>{best.word}</b>{' '}
          <span className="num">({best.similarity.toFixed(2)})</span>
          {best.rank !== null && <span className="num"> · {best.rank}위</span>}
        </p>
      )}

      {!finished && guesses.length > 0 && (
        <div className="row-actions" style={{ marginTop: 18 }}>
          <button className="ghost" onClick={giveUp}>
            포기하고 정답 보기
          </button>
        </div>
      )}

      <footer>
        {/* Open by default. A first-time player has to know that this is scored on
            meaning rather than spelling, and that a rank appearing is the signal — a
            collapsed <details> below the fold means the rules are technically present
            and practically unread. It stays a <details> so anyone who knows the game
            can fold it away, and the browser remembers nothing either way. */}
        <details open>
          <summary>게임 방법</summary>
          <ul>
            <li>매일 자정(KST)에 새 단어가 하나 출제됩니다.</li>
            <li>
              추측한 단어와 정답의 <b>뜻이 얼마나 가까운지</b>를 유사도로 알려줍니다. 글자
              모양이 아니라 의미가 기준입니다.
            </li>
            {/* Rank and temperature now cross the same line, so say so. */}
            <li>
              정답과 가장 가까운 {meta?.ladderSize ?? statics.ladderSize}개 단어에 들면 <b>순위</b>가 함께
              표시됩니다. 순위가 보이기 시작하면 온도도 <b>따뜻함</b>까지 올라갑니다.
            </li>
            {/* ONDO-5. This used to end "순위가 보이기 시작하면 거의 다 온 겁니다", which is
                false and expensively so: the ladder's tail is nearly flat (on #500,
                #1 = 69.3 and #1000 = 29.8, so the bottom nine hundred places span 7.7
                similarity points), and a player who read 662위 as "almost there" spent
                fifteen guesses on the wrong category. Saying a rank appeared is not the
                same as saying it means much, so the two claims are now two bullets.

                900 and 90 are illustrative, not the scale. The one real boundary this
                names is 뜨거움, named by *label* rather than by number so it cannot go
                stale against TIER_MAX_RANK — the scale list directly below prints its
                rank, from the server, and that is the only place a number belongs.

                The second sentence is the other end of the same problem: scoreGuess()
                gives a correct guess a synthetic rank 1, and the ladder's own rank 1 is
                a different word, so a player can reach 1위 and not have won. Since
                ONDO-29 that word is always a genuine nearest neighbour, which is what
                makes this sentence honest enough to print. */}
            <li>
              순위는 <b>낮을수록</b> 강한 신호입니다. 900위와 90위는 전혀 다릅니다. 세 자리
              순위는 방향이 맞았다는 뜻일 뿐이고, 정답 근처라는 신호는 <b>뜨거움</b>부터입니다.
              1위도 정답이 아니라 정답에 가장 가까운 <b>다른</b> 단어입니다.
            </li>
            {/* The scale is explained nowhere else, and without it the order of six
                Korean words has to be guessed. Now that the <details> is open by
                default this is on screen for every new player, which is the point.

                Drawn as rows rather than the sentence it used to be. That sentence
                packed six emoji, six Korean labels and five ranks between `·`
                separators into ~130 characters on one line, where it wrapped
                mid-tier on a phone and split a label from its own number — so the
                only question a reader brings to it ("which is hotter, and how close
                do I have to get?") had to be parsed out of prose. One tier per row
                puts the ramp in the vertical order it describes, with the labels in
                their tier colours down one edge and the ranks down the other.

                Everything here comes from meta rather than being written out.
                It used to read "8만 단어 중 ... 3만위 ... 1만위", and growing the
                vocabulary made all three wrong in one commit with nothing to catch
                it — the footer is the only place the scale is stated, so a stale
                one teaches the player the wrong game. The labels are server-side
                too now, so the row and its bound cannot be paired wrongly here. */}
            <li>
              온도는 {krApprox(meta?.vocabSize ?? statics.vocabSize)} 단어 중{' '}
              <b>몇 번째로 가까운지</b>로 정해집니다.
              <ul className="scale">
                {(meta?.scale ?? statics.scale).map((step) => (
                  <li key={step.key}>
                    <span className={`tier t-${step.key}`}>
                      {/* Decoration, as in the table: the Korean label is the text. */}
                      <span aria-hidden="true">{step.emoji}</span> {step.label}
                    </span>
                    <span className="num">
                      {/* 얼음 is everything past 차가움 rather than a band of its own,
                          and "그 밖 전부" says so without inventing a number for it. */}
                      {step.maxRank === null ? '그 밖 전부' : `${krRank(step.maxRank)}위 안`}
                    </span>
                  </li>
                ))}
              </ul>
            </li>
            <li>추측 횟수 제한도, 시간 제한도 없습니다. 탭을 열어두고 천천히 좁혀가세요.</li>
          </ul>
        </details>
      </footer>
    </main>
  );
}
