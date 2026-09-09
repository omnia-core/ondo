import type { MetadataRoute } from 'next';

const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

// One page, so the value here is `lastModified`, not the list. It is the most recent
// KST midnight rather than the build time, which is the honest answer for a game whose
// content changes at midnight Seoul time and not when it happens to be deployed: a
// crawler that saw yesterday's copy learns there is something new.
//
// `force-dynamic` for the same reason — prerendered at build, the date would freeze on
// the day of the last deploy and every day after would claim to be unchanged. The
// route is a few hundred bytes of string building; there is nothing to cache.
export const dynamic = 'force-dynamic';

export default function sitemap(): MetadataRoute.Sitemap {
  const now = Date.now();
  const kstMidnight = Math.floor((now + KST_OFFSET_MS) / DAY_MS) * DAY_MS - KST_OFFSET_MS;
  return [
    {
      // No trailing slash, because that is what `alternates: { canonical: '/' }` in
      // layout.tsx resolves to once Next normalises it against metadataBase. Google
      // folds the two spellings together, but a sitemap that disagrees with the
      // canonical it points at is a question in Search Console's URL inspector that
      // nobody should have to answer — so the test compares the two strings rather
      // than checking either one against a literal.
      url: 'https://ondo.omnia-core.com',
      lastModified: new Date(kstMidnight),
      changeFrequency: 'daily',
      priority: 1,
    },
  ];
}
