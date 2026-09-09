import type { MetadataRoute } from 'next';

// Generated rather than a static public/robots.txt so the sitemap URL and the host
// cannot drift from metadataBase in layout.tsx — a robots.txt pointing at the wrong
// hostname is worse than none, because a crawler caches it.
export default function robots(): MetadataRoute.Robots {
  const site = 'https://ondo.omnia-core.com';
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        // The endpoints are POST-only, so no crawler can reach them by following a
        // link — but /api/reveal answers with the day's word, and "no crawler sends
        // POST" is a property of crawlers today, not a guarantee. Cheap to state.
        disallow: '/api/',
      },
      {
        // Answer engines, named explicitly. They are already allowed by the rule
        // above; saying so is a policy statement, not a permission change — the
        // point of /llms.txt and the FAQ JSON-LD is to be quoted accurately by
        // these crawlers, and an unnamed allow reads as an oversight.
        userAgent: [
          'GPTBot',
          'OAI-SearchBot',
          'ChatGPT-User',
          'ClaudeBot',
          'Claude-User',
          'PerplexityBot',
          'Google-Extended',
          'Applebot-Extended',
          'Bingbot',
          'Yeti', // Naver
          'Daumoa', // Daum
        ],
        allow: '/',
        disallow: '/api/',
      },
    ],
    sitemap: `${site}/sitemap.xml`,
    host: site,
  };
}
