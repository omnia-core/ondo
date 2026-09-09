import { LADDER_SIZE, tierScale, vocabSize } from '../lib/puzzle.mjs';
import Game from './game';

/**
 * A server component whose entire job is to hand the game the three numbers that do
 * not depend on the day, so they are in the HTML rather than waited for.
 *
 * The game itself is a client component (app/game.tsx) and stays one: the board, the
 * input and the countdown are all state. But `ladderSize`, `vocabSize` and the tier
 * scale are global constants, and until now the help text read `0 단어` with an empty
 * tier list until /api/puzzle resolved. Googlebot runs JavaScript and saw the real
 * copy; Naver's Yeti largely does not, so the crawler-visible page was 317 characters
 * that stated the one number it stated *wrongly*.
 *
 * No `force-dynamic` and no fetch: this evaluates once at build time, which is exactly
 * right, because all three values can only change when data/ or lib/ changes and that
 * means a new build anyway. /api/puzzle still sends them per request, so a stale
 * prerender corrects itself on hydration rather than persisting.
 */
export default function Page() {
  return (
    <Game
      statics={{
        ladderSize: LADDER_SIZE,
        vocabSize: vocabSize(),
        scale: tierScale(),
      }}
    />
  );
}
