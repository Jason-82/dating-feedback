import { setAppContext, type AppContext } from "@/server/context";

/**
 * Calls Next.js route handlers directly in tests, without a server. Handlers built with `route()`
 * from src/server/http.ts resolve the context through getAppContext(), so install the test context first:
 *
 *   beforeAll(async () => { t = await createTestContext(); useContextForRoutes(t.ctx); });
 *   const res = await callRoute(POST, { method: "POST", path: "/api/dates", body: {...}, cookies: { sid } });
 */
export function useContextForRoutes(ctx: AppContext): void {
  setAppContext(ctx);
}

type Handler<P> = (request: Request, routeContext: { params: Promise<P> }) => Promise<Response>;

export interface CallOptions<P> {
  method?: string;
  path: string;
  body?: unknown;
  /** Raw body (for form posts or malformed JSON tests). Overrides `body`. */
  rawBody?: string;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  params?: P;
  /** Defaults to the test APP_URL origin; pass null to omit the Origin header (cross-site tests). */
  origin?: string | null;
}

export async function callRoute<P = Record<string, never>>(handler: Handler<P>, options: CallOptions<P>) {
  const method = options.method ?? (options.body === undefined && options.rawBody === undefined ? "GET" : "POST");
  const headers = new Headers(options.headers);
  if (options.body !== undefined && options.rawBody === undefined) headers.set("content-type", "application/json");
  const origin = options.origin === undefined ? "http://localhost:3000" : options.origin;
  if (origin) headers.set("origin", origin);
  if (options.cookies) {
    headers.set(
      "cookie",
      Object.entries(options.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join("; "),
    );
  }
  const request = new Request(`http://localhost:3000${options.path}`, {
    method,
    headers,
    body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  });
  const response = await handler(request, { params: Promise.resolve((options.params ?? {}) as P) });
  const text = await response.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  // Tests assert on response shapes ad hoc, so the body is loosely typed on purpose.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, json: json as any, text };
}

/** Parses Set-Cookie headers into name -> value (attributes dropped) plus the raw header lines. */
export function cookiesFrom(headers: Headers): { values: Record<string, string>; raw: string[] } {
  const raw = headers.getSetCookie();
  const values: Record<string, string> = {};
  for (const line of raw) {
    const [pair] = line.split(";");
    const idx = pair!.indexOf("=");
    values[pair!.slice(0, idx).trim()] = decodeURIComponent(pair!.slice(idx + 1));
  }
  return { values, raw };
}
