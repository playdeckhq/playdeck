import path from "node:path";

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // A build also leaves a folder that runs with plain Node and carries only the files it needs. The hosting
  // image (infra/host/app.Dockerfile) is made from that folder. `next dev` is not affected.
  output: "standalone",
  // Each build carries its own id. A page left open across a deploy then notices the new build on its next
  // navigation and loads it whole, instead of mixing its old code with the new build's chunks, which fails with
  // "module factory is not available". The image build sets the id; a local build without one works as before.
  deploymentId: process.env.NEXT_DEPLOYMENT_ID || undefined,
  // The repository root, where the lockfile is. Files are traced from here, so the standalone folder keeps the
  // repository's layout and the server ends up at apps/app/server.js inside it.
  outputFileTracingRoot: path.join(__dirname, "../.."),
  transpilePackages: ['react-markdown', 'remark-gfm', 'vfile', 'unified', 'mdast-util-from-markdown', 'mdast-util-to-string', 'micromark', 'decode-named-character-reference'],
  allowedDevOrigins: ['app.playdeck.co'],
  experimental: {
    // With scope hoisting on, the production build of this Next version leaves three modules of
    // @concordium/web-sdk out of every chunk while the SDK's chunk still asks for them, so loading the SDK
    // (Verify with your Concordium wallet, proofs, the off switch) fails with "module factory is not
    // available" on every page load. Off, every module is emitted. Check a build with
    // apps/app/scripts/missing-modules.py before turning it back on.
    turbopackScopeHoisting: false,
  },

  // Security headers for agent-published pages. script-src is disabled
  // because the content is user/agent-generated HTML.
  async headers() {
    return [
      {
        source: "/pages/:slug*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: (
              "default-src 'self'; " +
              "script-src 'self'; " +
              "style-src 'self' 'unsafe-inline'; " +
              "img-src 'self' data: https:; " +
              "font-src 'self' https:; " +
              "connect-src 'self'; " +
              "object-src 'none'; " +
              "base-uri 'self'; " +
              "frame-ancestors 'none';"
            ),
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
