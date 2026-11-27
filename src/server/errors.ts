/**
 * Expected failures carry a stable machine code, an HTTP status and a message that is safe
 * to show to the caller. Messages must never contain responder content, labels or emails.
 */
export type AppErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "gone"
  | "rate_limited"
  | "limit_reached"
  | "not_allowed_yet"
  | "payload_too_large"
  | "unavailable"
  | "internal";

const STATUS: Record<AppErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  gone: 410,
  rate_limited: 429,
  limit_reached: 429,
  not_allowed_yet: 409,
  payload_too_large: 413,
  unavailable: 503,
  internal: 500,
};

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly status: number;
  /** Optional structured, non-sensitive details for the client (e.g. retryAfterSeconds). */
  readonly details?: Record<string, string | number | boolean | null>;

  constructor(code: AppErrorCode, message: string, details?: Record<string, string | number | boolean | null>) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export const badRequest = (message = "Invalid request.") => new AppError("bad_request", message);
export const unauthorized = (message = "Please sign in.") => new AppError("unauthorized", message);
export const forbidden = (message = "Not allowed.") => new AppError("forbidden", message);
export const notFound = (message = "Not found.") => new AppError("not_found", message);
export const conflict = (message: string) => new AppError("conflict", message);
export const gone = (message: string) => new AppError("gone", message);

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
