// Per-puzzle outcome rows: one per solve or give-up, so each answer's difficulty
// (solve rate, guesses to solve) is measurable. The Hobby plan keeps runtime logs for
// about an hour and has no Analytics custom events, so a log line would never add up
// to anything — the row goes to a webhook instead (a Google Sheets Apps Script in the
// README, but anything that accepts a JSON POST works).
//
// Unset ONDO_STATS_URL and this is a no-op, which is what every test and every fresh
// clone runs with.
//
// What a row holds is the whole privacy story: puzzle number, outcome, guess count.
// Never a word — guesses are player input, and the answer must not leave the server
// on a path that ends anywhere but the player who just finished (invariant 1). No IP,
// no user agent.

import { after } from 'next/server';

/** A client-reported guess count, or null when it is not a plausible one. */
export function guessCount(raw) {
  return Number.isInteger(raw) && raw >= 0 && raw <= 10000 ? raw : null;
}

/**
 * Queue one row to be sent after the response has gone out, so the player never
 * waits on the webhook and a failing webhook never fails a guess.
 */
export function recordOutcome(puzzle, outcome, guesses) {
  const url = process.env.ONDO_STATS_URL;
  if (!url) return;
  after(async () => {
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ at: new Date().toISOString(), puzzle, outcome, guesses }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      console.error('stats webhook failed:', err?.message ?? err);
    }
  });
}
