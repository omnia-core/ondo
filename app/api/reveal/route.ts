import { NextResponse } from 'next/server';
import { getPuzzle, neighbours, puzzleNumberAt } from '../../../lib/puzzle.mjs';
import { guessCount, recordOutcome } from '../../../lib/stats.mjs';

export const runtime = 'nodejs';

/**
 * Give up: reveals today's answer and its ten nearest words.
 *
 * This is intentionally unauthenticated. Any client-side gate would be trivial
 * to bypass, and a player determined to read the answer can already just call
 * this endpoint — so the only real protection is that using it forfeits the
 * puzzle, which is the same bargain Semantle makes.
 */
export async function POST(req: Request) {
  const puzzle = getPuzzle(puzzleNumberAt());
  // The body is optional — the guess count only feeds the stats row, so a bare POST
  // (an older client, curl) still gets its answer.
  const body: unknown = await req.json().catch(() => null);
  recordOutcome(puzzle.number, 'gave_up', guessCount((body as { n?: unknown } | null)?.n));
  return NextResponse.json(
    {
      puzzleNumber: puzzle.number,
      answer: puzzle.answer,
      top10: neighbours(puzzle),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
