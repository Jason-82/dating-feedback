import { NextResponse, type NextRequest } from "next/server";
import { RETURN_PATH_HEADER, requesterReturnPath } from "@/lib/return-path";

/**
 * Sets a strict, per-request Content-Security-Policy with a nonce (Next.js applies the nonce to its
 * own scripts automatically). Spec (Security): no third-party scripts on responder pages, so the
 * policy allows scripts from this origin only, for every page. Other security headers are static
 * and live in next.config.ts. It also tells the page which requester page was asked for, so a
 * signed-out visitor can be brought back to it after signing in (setReturnPath).
 */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isDev = process.env.NODE_ENV === "development";
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' ${isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    // Forms post to our own API. Chrome also applies form-action to redirects after a form post,
    // so allow the OAuth providers in case a sign-in button is a form that redirects to them.
    "form-action 'self' https://appleid.apple.com https://accounts.google.com",
    "frame-ancestors 'none'",
    // Only when the app is served over https: on plain-http localhost it would break every asset load.
    ...(!isDev && (process.env.APP_URL ?? "").startsWith("https://") ? ["upgrade-insecure-requests"] : []),
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  setReturnPath(requestHeaders, request.nextUrl.pathname);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

/**
 * Decision 9: always overwritten or removed, so the page reads the URL's own path, never a value the
 * browser sent. Prefetches skip the proxy (the matcher below); requirePageRequester checks the header
 * again, so a forged one there can only ever name an allowed requester page.
 */
function setReturnPath(headers: Headers, pathname: string): void {
  const returnPath = requesterReturnPath(pathname);
  if (returnPath) headers.set(RETURN_PATH_HEADER, returnPath);
  else headers.delete(RETURN_PATH_HEADER);
}

export const config = {
  matcher: [
    {
      // Pages only: skip API routes (JSON), static files and image optimization.
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
