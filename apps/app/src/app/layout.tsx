import type { Metadata } from "next";
import { GoogleAnalytics } from "@next/third-parties/google";
import { Chakra_Petch, Fraunces, Geist, Geist_Mono, Instrument_Sans, Space_Grotesk } from "next/font/google";
import localFont from "next/font/local";
import Script from "next/script";
import "./globals.css";

// Analytics load only when this build was given real property ids. A made-up id makes Google answer 404 for
// gtag.js on every page, so nothing is loaded without one. The first id is the one gtag.js is fetched for;
// the rest are configured on the same dataLayer.
const GA_IDS = (process.env.NEXT_PUBLIC_GA_IDS || "")
  .split(",")
  .map((id) => id.trim())
  // A GA4 measurement id: "G-" then letters and digits. Placeholders made only of X are not ids.
  .filter((id) => /^G-[A-Z0-9]{6,}$/.test(id) && !/^G-X+$/.test(id));
const GA_ID = GA_IDS[0];
const EXTRA_GA_IDS = GA_IDS.slice(1);

// 900 is the wordmark's weight. Nothing else uses it.
const fraunces = Fraunces({
  subsets: ["latin"],
  weight: ["300", "400", "500", "900"],
  style: ["normal", "italic"],
  variable: "--font-fraunces",
  display: "swap",
});

// Loaded as one variable file: the interface uses 600 for emphasis, and a face cut off at 500
// leaves the browser to fake it.
const geist = Geist({
  subsets: ["latin"],
  variable: "--font-geist",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  weight: ["400"],
  variable: "--font-geist-mono",
  display: "swap",
});

const instrumentSans = Instrument_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-instrument-sans",
  display: "swap",
});

// Bundle Playfair: Google's query-string font URLs break this Next version's loader.
const playfairDisplay = localFont({
  src: [
    { path: "./fonts/playfair-display/normal.ttf", weight: "400 700", style: "normal" },
    { path: "./fonts/playfair-display/italic.ttf", weight: "400 700", style: "italic" },
  ],
  adjustFontFallback: "Times New Roman",
  variable: "--font-playfair",
  display: "swap",
});

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
  variable: "--font-space-grotesk",
  display: "swap",
});

const chakraPetch = Chakra_Petch({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
  variable: "--font-chakra-petch",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL("https://app.playdeck.co"),
  title: {
    default: "Playdeck: a replica that works as you",
    template: "%s · Playdeck",
  },
  description:
    "A replica of you that lives on a computer of its own. It answers for you, drafts your replies and asks before it acts.",
  keywords: [
    "AI agent",
    "networking",
    "personal AI",
    "meeting scheduling",
    "professional networking",
    "AI replica",
    "automated outreach",
  ],
  robots: {
    index: true,
    follow: true,
  },
  openGraph: {
    type: "website",
    siteName: "Playdeck",
    title: "Playdeck: a replica that works as you",
    description:
      "A replica of you that lives on a computer of its own. It answers for you, drafts your replies and asks before it acts.",
    url: "https://app.playdeck.co",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: "Playdeck: a replica that works as you",
    description:
      "A replica of you that lives on a computer of its own. It answers for you, drafts your replies and asks before it acts.",
  },
  alternates: {
    canonical: "/",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      // The script in <head> sets data-theme before React starts, so the attribute differs from the server's on purpose.
      suppressHydrationWarning
      className={`${fraunces.variable} ${geist.variable} ${geistMono.variable} ${instrumentSans.variable} ${playfairDisplay.variable} ${spaceGrotesk.variable} ${chakraPetch.variable}`}
    >
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "WebSite",
              name: "Playdeck",
              url: "https://app.playdeck.co",
              description:
                "A replica of you that lives on a computer of its own. It answers for you, drafts your replies and asks before it acts.",
              potentialAction: {
                "@type": "SearchAction",
                target: {
                  "@type": "EntryPoint",
                  urlTemplate: "https://app.playdeck.co/p/{userId}",
                },
                "query-input": "required name=userId",
              },
            }),
          }}
        />
        <link
          rel="preload"
          as="image"
          href="/hero-bg.webp"
          type="image/webp"
          fetchPriority="high"
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `
              try {
                var t = localStorage.getItem('playdeck-theme');
                document.documentElement.setAttribute('data-theme', t === 'dark' ? 'dark' : 'light');
              } catch (_) {
                document.documentElement.setAttribute('data-theme', 'light');
              }
            `,
          }}
        />
      </head>
      <body suppressHydrationWarning>{children}</body>
      {GA_ID && <GoogleAnalytics gaId={GA_ID} />}
      {GA_ID && EXTRA_GA_IDS.length > 0 && (
        <Script id="ga-playdeck" strategy="afterInteractive">
          {`
            window.dataLayer = window.dataLayer || [];
            function gtag(){dataLayer.push(arguments);}
            ${EXTRA_GA_IDS.map((id) => `gtag('config', '${id}');`).join("\n            ")}
          `}
        </Script>
      )}
    </html>
  );
}
