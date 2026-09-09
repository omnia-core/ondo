import type { Metadata, Viewport } from 'next';
import { Analytics } from '@vercel/analytics/next';
import { SpeedInsights } from '@vercel/speed-insights/next';
import './globals.css';

const SITE = 'https://ondo.omnia-core.com';

// One sentence, reused by <meta description>, og:description and the JSON-LD below.
// Three copies of it drifting apart is how a search result ends up describing a
// different game than the structured data does.
const BLURB =
  '숨은 단어를 뜻의 거리로 찾아가는 한국어 단어 맞추기 게임. 꼬맨틀·시맨틀처럼 의미 유사도로 온도를 알려주고, 매일 자정(KST)에 새 단어가 하나 출제됩니다. 가입도 설치도 없습니다.';

export const metadata: Metadata = {
  // Pinned, not inferred. Next otherwise falls back to VERCEL_URL — the per-deployment
  // hostname — so the og:image in a shared link would point at a URL that Deployment
  // Protection gates and that dies the moment the next deploy supersedes it.
  // app/opengraph-image.png and app/icon.svg are wired in by filename, not from here.
  metadataBase: new URL(SITE),
  // Korean first, and the genre in the title rather than only the name. Nobody
  // searches for "Ondo" — they search 단어 맞추기 게임 or 꼬맨틀 비슷한 게임, and a title
  // of just the brand matches none of it. The English name stays because the URL,
  // the wordmark and the share text all say Ondo.
  title: '온도 Ondo — 매일 하나의 단어, 한국어 단어 맞추기 게임',
  description: BLURB,
  applicationName: '온도 Ondo',
  // Ignored by Google, still read by Naver and Daum — which is most of the Korean
  // search market, so this is not the dead tag it is in an English-only project.
  // Written as the phrases people actually type, including the two games players
  // arrive here by comparison with.
  keywords: [
    '온도 게임',
    '단어 맞추기 게임',
    '꼬맨틀',
    '시맨틀',
    '한국어 단어 게임',
    '의미 유사도 게임',
    '매일 단어 게임',
    '하루 한 단어',
    '단어 추측 게임',
    '한국어 워드 게임',
    'semantle 한국어',
    'ondo',
  ],
  // Explicit, because `metadataBase` alone leaves the canonical unset and this game
  // is one page that will be linked with tracking parameters (?utm_source=…) from
  // every share. Without it each variant is a separate URL to a crawler.
  alternates: { canonical: '/' },
  openGraph: {
    title: '온도 Ondo — 매일 하나의 단어',
    description: BLURB,
    url: SITE,
    siteName: '온도 Ondo',
    locale: 'ko_KR',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: '온도 Ondo — 매일 하나의 단어',
    description: BLURB,
  },
  robots: {
    index: true,
    follow: true,
    googleBot: { index: true, follow: true, 'max-image-preview': 'large', 'max-snippet': -1 },
  },
  // Both are opt-in via env var and omitted when unset: Search Console and Naver
  // Search Advisor hand out a per-site token, so hard-coding one here would be a
  // token in git that only works for whoever owns this domain today.
  verification: {
    google: process.env.GOOGLE_SITE_VERIFICATION,
    other: process.env.NAVER_SITE_VERIFICATION
      ? { 'naver-site-verification': process.env.NAVER_SITE_VERIFICATION }
      : {},
  },
  category: 'game',
};

// What an answer engine gets to quote. Search crawlers read the page; LLM crawlers
// mostly read the structured data and /llms.txt, and neither can play a game to find
// out what it is — so the rules are stated here in prose rather than left implicit in
// a board they cannot see.
//
// Two graph nodes, both static: a VideoGame node for what this is, and an FAQPage for
// the five questions the footer answers. Nothing here is per-day, so no schedule, no
// puzzle number and above all no answer (invariant 1) can reach it — the whole object
// is a module constant, which is what keeps that true by construction.
const STRUCTURED_DATA = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'VideoGame',
      '@id': `${SITE}/#game`,
      name: '온도 Ondo',
      alternateName: ['Ondo', '온도 게임'],
      url: SITE,
      description: BLURB,
      inLanguage: 'ko',
      applicationCategory: 'GameApplication',
      genre: ['단어 게임', '퍼즐'],
      gamePlatform: 'Web browser',
      playMode: 'SinglePlayer',
      operatingSystem: 'Any',
      browserRequirements: '자바스크립트를 지원하는 최신 브라우저',
      isAccessibleForFree: true,
      isFamilyFriendly: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'KRW' },
    },
    {
      '@type': 'FAQPage',
      '@id': `${SITE}/#faq`,
      mainEntity: [
        {
          '@type': 'Question',
          name: '온도 게임은 어떻게 하나요?',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '매일 자정 한국시간에 정답 단어 하나가 출제됩니다. 아무 한국어 단어나 입력하면 정답과 뜻이 얼마나 가까운지를 0에서 100 사이의 유사도로 알려줍니다. 글자 모양이 아니라 의미가 기준이라, 더 가까운 뜻의 단어를 찾아가며 좁혀 나갑니다.',
          },
        },
        {
          '@type': 'Question',
          name: '꼬맨틀이나 시맨틀과 무엇이 다른가요?',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '같은 의미 유사도 방식이지만 온도는 유사도 대신 순위로 온도를 정합니다. 14만 개 단어 중 정답에 몇 번째로 가까운지를 기준으로 여섯 단계의 온도를 보여주기 때문에, 정답마다 체감이 달라지지 않습니다. 모르는 단어를 거절하는 일을 줄이려고 어휘도 계속 넓히고 있습니다.',
          },
        },
        {
          '@type': 'Question',
          name: '순위는 언제 표시되나요?',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '정답과 가장 가까운 1000개 단어에 들면 유사도와 함께 순위가 표시됩니다. 순위가 보이기 시작하면 온도도 따뜻함 이상으로 올라갑니다. 순위는 낮을수록 강한 신호이고, 세 자리 순위는 방향이 맞았다는 뜻일 뿐입니다. 정답 근처라는 신호는 뜨거움(100위 안)부터이며, 1위도 정답이 아니라 정답에 가장 가까운 다른 단어입니다.',
          },
        },
        {
          '@type': 'Question',
          name: '추측 횟수 제한이 있나요?',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '없습니다. 시간 제한도, 연속 기록 압박도 없습니다. 탭을 열어두고 일하다가 떠오를 때마다 한 단어씩 넣어도 되도록 만든 게임입니다.',
          },
        },
        {
          '@type': 'Question',
          name: '새 단어는 언제 바뀌나요?',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '한국 시간 자정마다 새 단어로 바뀝니다. 페이지가 남은 시간을 세고 있다가 자동으로 다음 단어로 넘어갑니다. 정답을 맞히거나 포기하면 그날의 퍼즐은 끝나고, 정답과 가까운 단어 목록을 볼 수 있습니다.',
          },
        },
      ],
    },
  ],
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Keep the browser chrome in step with the theme so the page does not sit in a
  // white frame on dark-mode mobile.
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fbfbfa' },
    { media: '(prefers-color-scheme: dark)', color: '#16161a' },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>
        {children}
        {/* In the body rather than the head: Next only hoists <script> out of a
            layout when it is a next/script, and a plain tag in <head> would be a
            hydration mismatch waiting to happen. Position is irrelevant to a
            crawler — it parses the whole document. */}
        <script
          type="application/ld+json"
          // The object is a module constant, so there is no interpolated input to
          // escape here — and JSON.stringify of it can never contain the day's
          // answer, which is the only string on this site that must not ship.
          dangerouslySetInnerHTML={{ __html: JSON.stringify(STRUCTURED_DATA) }}
        />
        {/* Both are Vercel's own, both cookieless and IP-anonymising, so no consent
            banner is required under PIPA/GDPR — which is the reason for this pair
            rather than gtag.js. Analytics gives visitors, pageviews, referrers,
            country and device; Speed Insights gives real-user LCP/INP/CLS from
            actual phones instead of a lab score.

            Neither ever sees a guess, a score or an answer: page views only, no
            custom events (they are a Pro-plan feature and this is a Hobby team).
            If that changes, note that guessed words are player input — send counts,
            not words. */}
        <Analytics />
        <SpeedInsights />
      </body>
    </html>
  );
}
