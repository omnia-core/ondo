import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // The test harness sets this to give its own `next dev` a private build
  // directory. Two dev servers sharing .next/ overwrite each other's compiled
  // chunks, and the loser starts serving HTML error pages to requests that
  // expect JSON — which surfaces as a pile of unrelated UI/API failures rather
  // than anything that looks like contention. See tests/helpers/server.mjs.
  distDir: process.env.ONDO_DIST_DIR || '.next',
  // There is a stray package-lock.json in the home directory, which makes Next
  // guess ~/ as the workspace root and trace the wrong files. Pin it.
  outputFileTracingRoot: here,
  // The similarity engine reads data/vectors.bin at runtime. Next's tracer only
  // follows static imports, so the data files have to be declared explicitly or
  // they are left out of the deployed serverless bundle and every guess 500s.
  outputFileTracingIncludes: {
    '/api/**/*': ['./data/vectors.bin', './data/vocab.json', './data/schedule.json'],
  },
  // The includes above name three files, but the trace comes back with all of
  // data/ — including data/raw/, which is 4.4 GB of FastText dumps. The path
  // loadVectors() reads is built at runtime (`path.join(process.cwd(), 'data')`),
  // and when the tracer cannot resolve a path statically it falls back to pulling
  // in the whole directory it can see.
  //
  // Deploys have survived this only because .vercelignore stops the dumps being
  // uploaded, so the tracer never finds them on Vercel — which means the 250 MB
  // function limit is being respected by accident, in a different file, for a
  // different reason. Saying it here makes it true of the build itself.
  outputFileTracingExcludes: {
    '/api/**/*': ['./data/raw/**'],
  },
};

export default nextConfig;
