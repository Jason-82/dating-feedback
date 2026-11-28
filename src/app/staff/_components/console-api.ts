import { api, ApiError } from "@/lib/api-client";

/**
 * api() for the signed-in console. A 401 there means the staff session ended (it lasts 12 hours
 * from sign-in, however much it's used) or access was removed, so the browser goes to the sign-in
 * page rather than showing an error nobody can act on. Not for the sign-in pages themselves, where a
 * 401 means the link expired.
 */
export async function consoleApi<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  try {
    return await api<T>(path, init);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) window.location.replace("/staff/login");
    throw error;
  }
}
