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

/**
 * Whether this build is the test environment's (APP_ENV=staging), read as src/server/config.ts reads
 * it: APP_ENV, else NODE_ENV, each trimmed, blank counting as unset. This file can't import that
 * module, whose own imports it can't load.
 */
export function buildsTestEnvironment(env: Record<string, string | undefined> = process.env): boolean {
  return (env.APP_ENV?.trim() || env.NODE_ENV?.trim()) === "staging";
}

/**
 * The file extensions Next turns into pages and routes. The test panel and its API are written as
 * page.staging.tsx and route.staging.ts, so only the test environment's own build has them. Every
 * other build leaves them out entirely: their paths are unknown URLs there, for every method,
 * header and spelling of the path, and no response can show they exist. The routes and services
 * still refuse by themselves outside the test environment (stagingOnly, assertStaging).
 *
 * Decided at build time: each Vercel project builds with its own variables, so the test project
 * needs APP_ENV=staging there as well as at run time (Vercel gives a build the project's variables).
 */
export function pageExtensions(env: Record<string, string | undefined> = process.env): string[] {
  const standard = ["tsx", "ts", "jsx", "js"];
  return buildsTestEnvironment(env) ? ["staging.tsx", "staging.ts", ...standard] : standard;
}

const nextConfig: NextConfig = {
  pageExtensions: pageExtensions(),
  poweredByHeader: false,
  // `next dev` would add a block of its own to AGENTS.md; ours is written by hand and points to CLAUDE.md.
  agentRules: false,
  // The cache `next dev` keeps between runs can leave a page reloading itself without end: on 16.4.6 that
  // hit 9 of 24 starts, and none of 32 with the cache off. `next build` has its own cache and keeps it.
  experimental: { turbopackFileSystemCacheForDev: false },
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
