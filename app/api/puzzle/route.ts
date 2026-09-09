import { NextResponse } from 'next/server';
import {
  getPuzzle,
  puzzleNumberAt,
  msUntilRollover,
  LADDER_SIZE,
  tierScale,
  vocabSize,
} from '../../../lib/puzzle.mjs';

export const runtime = 'nodejs';

/**
 * Today's puzzle metadata. Deliberately excludes the answer and the neighbour
 * list — only the number, the ladder depth, the day's peak similarity (needed to
 * scale the progress bar) and the scale the footer explains go over the wire.
 *
 * `vocabSize` and `scale` are global constants, identical for every puzzle and
 * every player, so they carry nothing about the answer. They are here because the
 * footer used to hard-code "8만 단어 중 ... 3만위 안 ... 1만위 안", and growing the
 * vocabulary made all three wrong at once with nothing to catch it.
 */
export async function GET() {
  const number = puzzleNumberAt();
  const puzzle = getPuzzle(number);

  return NextResponse.json(
    {
      puzzleNumber: number,
      ladderSize: LADDER_SIZE,
      vocabSize: vocabSize(),
      // Label, emoji and upper rank per tier, hottest first — enough for the help
      // text to draw the whole ramp without pairing two arrays by index itself.
      scale: tierScale(),
      ceiling: Math.round(puzzle.ceiling * 10000) / 100,
      msUntilRollover: msUntilRollover(),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
