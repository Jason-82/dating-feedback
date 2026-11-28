import type { NextConfig } from "next";

// Security headers that don't need a per-request nonce live here.
// The Content-Security-Policy (with a per-request nonce) is set in src/proxy.ts.
const securityHeaders = [
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Next 16 writes an AGENTS.md on `next dev`; this repo keeps its agent guidance in CLAUDE.md.
  agentRules: false,
  // Dev request logging prints full URLs; responder URLs carry link tokens, which must never be logged.
  // (Production access logs are the host's: configure them to drop or redact /r/ and /api/r/ paths.)
  logging: {
    incomingRequests: { ignore: [/^\/r\//, /^\/api\/r\//, /^\/auth\/verify/, /^\/staff\/verify/] },
  },
  // PGlite ships WASM and data files; pg has optional native bindings. Load both from node_modules at runtime.
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      {
        // Responder pages: never indexed, never cached, never leak the token in a Referer.
        source: "/r/:path*",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
      { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "no-store" }] },
    ];
  },
};

export default nextConfig;
