import { NextResponse } from 'next/server';
import { getPuzzle, neighbours, puzzleNumberAt, scoreGuess } from '../../../lib/puzzle.mjs';
import { guessCount, recordOutcome } from '../../../lib/stats.mjs';

// Needs the Node runtime: the similarity engine reads vectors.bin off disk.
export const runtime = 'nodejs';

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }

  const raw = (body as { word?: unknown })?.word;
  if (typeof raw !== 'string') {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }

  // Normalise before lookup. NFC matters for Korean: the same syllable can
  // arrive decomposed into jamo (NFD) from macOS clipboards and IMEs, and would
  // then miss the vocabulary despite looking identical.
  const word = raw.normalize('NFC').trim().replace(/\s+/g, '');

  if (!word) {
    return NextResponse.json({ error: 'empty' }, { status: 400 });
  }
  if (word.length > 12) {
    return NextResponse.json({ error: 'too_long' }, { status: 400 });
  }
  if (!/^[가-힣]+$/.test(word)) {
    return NextResponse.json(
      { error: 'not_korean', message: '한글 단어만 입력할 수 있어요.' },
      { status: 400 },
    );
  }

  const puzzle = getPuzzle(puzzleNumberAt());
  const result = scoreGuess(puzzle, word);
  if (result?.solved) {
    recordOutcome(puzzle.number, 'solved', guessCount((body as { n?: unknown }).n));
  }

  if (!result) {
    // The wording is load-bearing, not decoration. This used to read `사전에 없는
    // 단어예요` — "that word is not in the dictionary" — which is a claim about the
    // Korean language, and for an ordinary word it is simply false: the pool is one
    // curated 143,754-word slice, so a rejection means our list is short, not that
    // the player made something up. Invariant 1 calls that the worse failure because
    // it makes the player distrust every later rejection, and ONDO-21/29 were both
    // reports of exactly it (전문가, 소아과, 무인도; 만약, 다시, 우리).
    //
    // So the sentence names the game's vocabulary as the thing that is missing the
    // word, and `아직` says the list is still growing — true, it has been widened
    // three times. The status stays 404 and the code stays `unknown_word`: clients
    // branch on the code, and only the human-readable half changed.
    return NextResponse.json(
      { error: 'unknown_word', message: '아직 이 게임 어휘에 없는 단어예요.' },
      { status: 404 },
    );
  }

  return NextResponse.json(
    {
      puzzleNumber: puzzle.number,
      ...result,
      // The neighbour list rides along only on the response that ends the puzzle,
      // which is the same gate /api/reveal applies: ten words this close to the
      // answer would spell it out mid-game. Decided here rather than in the
      // client, so a patched browser cannot ask for them early.
      ...(result.solved ? { top10: neighbours(puzzle) } : {}),
    },
    // A guess is per-player state; never let a CDN cache it.
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
