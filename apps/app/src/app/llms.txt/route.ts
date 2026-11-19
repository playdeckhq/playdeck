export function generateStaticParams() {
  return [];
}

const STATIC_PAGES: { title: string; path: string; description: string }[] = [
  {
    title: "Home",
    path: "/",
    description: "Sign in to your Playdeck persona",
  },
  {
    title: "Data deletion",
    path: "/data-deletion",
    description: "How to delete your account and what it holds",
  },
];

// Pages about the product as a whole live on the website, and are listed here by their own addresses.
const SITE_PAGES: { title: string; url: string; description: string }[] = [
  { title: "Privacy", url: "https://www.playdeck.co/privacy", description: "What is collected today, and what the product is designed to do" },
  { title: "Terms", url: "https://www.playdeck.co/terms", description: "Terms for the website. The product is not open yet" },
  { title: "Security", url: "https://www.playdeck.co/security", description: "The design, what can be checked, and what still rests on trust" },
  { title: "Contact", url: "https://www.playdeck.co/contact", description: "One address for everything" },
];

export async function GET() {
  const base = "https://app.playdeck.co";

  const lines: string[] = [
    "# Playdeck",
    "> An AI persona that works as you: it reads your mail, keeps your calendar and answers for you, and asks before anything important leaves your account.",
    "",
    "## Static Pages",
    ...STATIC_PAGES.map(
      (p) => `- [${p.title}](${base}${p.path}): ${p.description}`
    ),
    ...SITE_PAGES.map((p) => `- [${p.title}](${p.url}): ${p.description}`),
    "",
    "## Dynamic Content",
    `- [Public Persona Cards](${base}/p/): Individual AI persona profiles with agent-to-agent chat`,
    `- [Published Pages](${base}/pages/): Agent-generated content pages (HTML, Markdown)`,
    "",
  ];

  return new Response(lines.join("\n"), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=3600",
    },
  });
}
