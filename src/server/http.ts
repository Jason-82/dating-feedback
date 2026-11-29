import { z } from "zod";
import { isDeployed } from "./config";
import { getAppContext, type AppContext } from "./context";
import { AppError, isAppError } from "./errors";
import { errorFields } from "./logger";

/**
 * Helpers for Next.js route handlers (src/app/api/**). Handlers stay thin: parse and validate input,
 * check auth, call a service with the AppContext, and return JSON. Uses only the Web Request/Response
 * types so handlers can be exercised in tests without a Next.js server.
 */

const NO_STORE = { "Cache-Control": "no-store" };

export function json(data: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE, ...init.headers },
  });
}

export function noContent(headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 204, headers: { ...NO_STORE, ...headers } });
}

/** Error body shape for every API error: { error: { code, message, ...details } }. */
export function errorResponse(error: unknown, ctx?: Pick<AppContext, "logger">, routeName?: string): Response {
  if (isAppError(error)) {
    const headers: Record<string, string> = {};
    const retryAfter = error.details?.retryAfterSeconds;
    if (typeof retryAfter === "number") headers["Retry-After"] = String(Math.ceil(retryAfter));
    return json({ error: { code: error.code, message: error.message, ...error.details } }, { status: error.status, headers });
  }
  ctx?.logger.error("unhandled_route_error", { route: routeName, ...errorFields(error) });
  return json({ error: { code: "internal", message: "Something went wrong. Please try again." } }, { status: 500 });
}

/**
 * The request body as UTF-8 text, refusing one over `maxBytes` (payload_too_large). The stream is
 * read chunk by chunk and cancelled at the first chunk past the cap, so a chunked body with no
 * Content-Length (Next.js puts no limit on route handler bodies) can't fill memory before it is
 * refused; a declared Content-Length over the cap is refused unread.
 */
export async function readBodyText(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw payloadTooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Not awaited: cancelling waits on the body's source, which a client can keep hanging.
      void reader.cancel().catch(() => undefined);
      throw payloadTooLarge();
    }
    chunks.push(value);
  }
  // Decoded once at the end, so a character split across two chunks still decodes whole.
  return new TextDecoder().decode(Buffer.concat(chunks, total));
}

/** Reads and validates a JSON body. Bodies over `maxBytes` are refused before they are fully read or parsed. */
export async function readJson<T>(request: Request, schema: z.ZodType<T>, maxBytes = 16_384): Promise<T> {
  const raw = await readBodyText(request, maxBytes);
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? {} : JSON.parse(raw);
  } catch {
    throw new AppError("bad_request", "Request body must be JSON.");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    // Report which fields failed, never the submitted values.
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".") || "(body)"))].join(", ");
    throw new AppError("bad_request", `Invalid request: ${fields}.`);
  }
  return result.data;
}

function payloadTooLarge(): AppError {
  return new AppError("payload_too_large", "Request is too large.");
}

/**
 * CSRF defense for cookie-authenticated, state-changing requests: the Origin header (or, failing
 * that, Referer) must match APP_URL. Combined with SameSite=Lax cookies.
 *
 * The message names APP_URL, which is public: someone who opened the app at another of its
 * addresses (a Vercel deployment's own URL, say) then knows where it works.
 */
export function assertSameOrigin(request: Request, appUrl: string): void {
  const origin = request.headers.get("origin");
  if (origin) {
    if (origin !== appUrl) throw crossSiteError(appUrl);
    return;
  }
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      if (new URL(referer).origin === appUrl) return;
    } catch {
      // fall through
    }
  }
  throw crossSiteError(appUrl);
}

/**
 * For a GET whose answer is a file of chat content to save: refuses a request the browser says
 * another site started (Sec-Fetch-Site cross-site, or same-site for a neighbouring subdomain). That
 * site can't read the file, but it could make a signed-in staff member's browser save one, and log a
 * read they never chose. The app's own pages, an address typed in or a bookmark ("same-origin",
 * "none"), and clients that send no Sec-Fetch-Site go through. A top-level GET carries no Origin, and
 * the app sends no Referer, so this header is what a browser says about where it came from.
 */
export function assertNotFromAnotherSite(request: Request, appUrl: string): void {
  const site = request.headers.get("sec-fetch-site");
  if (site === "cross-site" || site === "same-site") throw crossSiteError(appUrl);
}

function crossSiteError(appUrl: string): AppError {
  return new AppError("forbidden", `Cross-site request blocked. Use the app at ${appUrl} and try again.`);
}

export function getCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      return undefined; // a malformed cookie is treated as absent, never as a server error
    }
  }
  return undefined;
}

export interface CookieOptions {
  maxAgeSeconds?: number;
  path?: string;
  /**
   * Defaults to Lax: sent on top-level navigations (a link tapped in a text message), not on cross-site POSTs.
   * "None" (always with Secure) is only for cookies a provider's cross-site POST must carry back, such as
   * Sign in with Apple's form_post callback.
   */
  sameSite?: "Lax" | "Strict" | "None";
  secure: boolean;
}

export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  const sameSite = options.sameSite ?? "Lax";
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path ?? "/"}`, "HttpOnly", `SameSite=${sameSite}`];
  // Browsers reject SameSite=None without Secure (http://localhost is treated as secure by modern browsers).
  if (options.secure || sameSite === "None") parts.push("Secure");
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  return parts.join("; ");
}

export function clearCookie(name: string, options: Omit<CookieOptions, "maxAgeSeconds">): string {
  return serializeCookie(name, "", { ...options, maxAgeSeconds: 0 });
}

/**
 * Whether the app's cookies are Secure: wherever it is deployed (production and the test environment,
 * which both require an https APP_URL), and whenever else it is served over https. Every cookie the
 * app sets, sessions and the responder's alike, follows this one rule.
 */
export function cookiesAreSecure(ctx: Pick<AppContext, "config">): boolean {
  return isDeployed(ctx.config) || ctx.config.appUrl.startsWith("https://");
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface RouteOptions {
  /** Skips the Origin check: for requests a browser page doesn't make (OAuth callbacks, cron). */
  skipOriginCheck?: boolean;
  /**
   * Only in the test environment (APP_ENV=staging): anywhere else the route answers 404, before the
   * Origin check or anything else, as if it didn't exist. Its services check again. This is the
   * second layer: every other build leaves the test environment's route files out (they are
   * route.staging.ts, see pageExtensions in next.config.ts), so their paths reach no route there.
   */
  stagingOnly?: boolean;
  /** Also for GET: refuses a request another site started (assertNotFromAnotherSite). For downloads of chat content. */
  refuseOtherSites?: boolean;
}

/**
 * Wraps a route handler: resolves the AppContext (its clock up to date, see getAppContext), answers
 * 404 outside the test environment for `stagingOnly` routes, enforces the same-origin check on
 * state-changing methods (unless `skipOriginCheck`) and, with `refuseOtherSites`, refuses any
 * request another site started, and maps errors to JSON.
 */
export function route<P = Record<string, never>>(
  name: string,
  handler: (request: Request, ctx: AppContext, params: P) => Promise<Response>,
  options: RouteOptions = {},
): (request: Request, routeContext: { params: Promise<P> }) => Promise<Response> {
  return async (request, routeContext) => {
    let ctx: AppContext | undefined;
    try {
      ctx = await getAppContext();
      if (options.stagingOnly && !ctx.config.staging) throw new AppError("not_found", "Not found.");
      if (options.refuseOtherSites) assertNotFromAnotherSite(request, ctx.config.appUrl);
      if (!options.skipOriginCheck && !SAFE_METHODS.has(request.method)) assertSameOrigin(request, ctx.config.appUrl);
      const params = (await routeContext?.params) ?? ({} as P);
      return await handler(request, ctx, params);
    } catch (error) {
      return errorResponse(error, ctx, name);
    }
  };
}

/**
 * The client IP, only for keying the rate limits and the self-answering check, which store nothing but
 * keyed hashes of it. Never store or log it.
 *
 * Which header to trust depends on the host. Set CLIENT_IP_HEADER to the header your platform sets and
 * overwrites (for example "x-real-ip", "fly-client-ip", "cf-connecting-ip"). Without it, the right-most
 * X-Forwarded-For entry is used: that is the hop added by the nearest proxy, which a client can't forge
 * the way it can forge the left-most entry.
 */
export function clientIp(request: Request, trustedHeader: string | null = null): string {
  if (trustedHeader) {
    const value = request.headers.get(trustedHeader);
    if (value) return value.split(",")[0]!.trim();
  }
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded.split(",").map((hop) => hop.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1]!;
  }
  return request.headers.get("x-real-ip") ?? "unknown";
}
