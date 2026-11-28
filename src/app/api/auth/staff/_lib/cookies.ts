import { json } from "@/server/http";

/**
 * json() plus Set-Cookie headers. json() takes a plain header record, which can carry only one
 * Set-Cookie; a Headers object keeps each cookie on its own header line.
 */
export function jsonWithCookies(data: unknown, setCookies: readonly string[]): Response {
  const response = json(data);
  const headers = new Headers(response.headers);
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(response.body, { status: response.status, headers });
}
