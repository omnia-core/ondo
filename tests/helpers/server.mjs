// Boots a real Next.js server for the API and UI tests.
//
// Tests run against HTTP rather than importing the route handlers directly,
// because the failures worth catching here are integration failures: a route
// that forgets `runtime = 'nodejs'`, a data file missing from the bundle, a
// header that doesn't survive NextResponse. Calling the exported POST() in
// isolation would pass in all of those cases.
//
// Set ONDO_BASE_URL to point the tests at a server you already have running —
// that skips the ~15s cold compile while iterating locally:
//   ONDO_PUZZLE=500 npm run dev
//   ONDO_BASE_URL=http://localhost:3000 npm run test:api

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Every test pins the puzzle so assertions never depend on the current date.
// A far-future number keeps the answer out of the range a player will reach for
// the next couple of years, so a failing test dump can't spoil today's puzzle.
// Which word it maps to is not stable: the play order is generated, so a rebuild
// moves every unpublished slot including this one. No test may assume the word here,
// or its distance from any other word — resolve both from the puzzle (ONDO-14).
export const TEST_PUZZLE = 500;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForReady(baseUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'no attempt made';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/puzzle`, { cache: 'no-store' });
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err.message;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`server never became ready at ${baseUrl} (last error: ${lastErr})`);
}

/**
 * Start `next dev` on a free port with the puzzle pinned.
 * Returns { baseUrl, stop }. Always call stop() in an `after` hook.
 */
export async function startServer({ puzzle = TEST_PUZZLE, timeoutMs = 120000 } = {}) {
  if (process.env.ONDO_BASE_URL) {
    const baseUrl = process.env.ONDO_BASE_URL.replace(/\/$/, '');
    await waitForReady(baseUrl, 10000);
    return { baseUrl, stop: async () => {}, reused: true };
  }

  const port = await freePort();
  // Resolve next's CLI and run it with this Node rather than going through
  // `npx`: on Windows npx is a .cmd, which child_process.spawn cannot execute
  // without a shell, so the spawn fails with ENOENT before next ever starts.
  const nextBin = fileURLToPath(import.meta.resolve('next/dist/bin/next'));
  const child = spawn(process.execPath, [nextBin, 'dev', '-p', String(port)], {
    cwd: ROOT,
    // ONDO_PUZZLE only applies outside production, which is what we want here:
    // it also proves the override is wired up.
    //
    // ONDO_DIST_DIR keeps this server's compiled output out of .next/, so a
    // `next dev` you already have open can't overwrite the chunks underneath it
    // mid-run. When that happened the tests failed with "Unexpected token '<'"
    // — the dev server answering with an HTML error page — which reads like a
    // broken change rather than two servers colliding.
    env: {
      ...process.env,
      ONDO_PUZZLE: String(puzzle),
      ONDO_DIST_DIR: '.next-test',
      FORCE_COLOR: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Buffer output so a startup failure reports why instead of just timing out.
  let log = '';
  const collect = (chunk) => {
    log += chunk;
    if (log.length > 20000) log = log.slice(-20000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  let exited = null;
  child.on('exit', (code) => {
    exited = code;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForReady(baseUrl, timeoutMs);
  } catch (err) {
    child.kill('SIGKILL');
    throw new Error(
      `${err.message}\nexit code: ${exited}\n--- next dev output ---\n${log}`,
    );
  }

  const stop = async () => {
    if (exited !== null) return;
    child.kill('SIGTERM');
    // next dev spawns a child of its own; give it a moment, then insist.
    await new Promise((r) => setTimeout(r, 500));
    if (exited === null) child.kill('SIGKILL');
  };

  return { baseUrl, stop, reused: false };
}

/** POST a guess, returning { status, body }. */
export async function guess(baseUrl, word) {
  const res = await fetch(`${baseUrl}/api/guess`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ word }),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}
