/**
 * A deliberately narrow structured logger. Spec (Security): never write transcripts,
 * paraphrases or theme text to application logs or error tracking.
 *
 * Callers pass an event name and a flat bag of primitive fields. Any field whose name looks like
 * it could hold content or personal data is dropped before anything is written, and string
 * values are length-capped. Do not log request bodies, labels, emails, tokens or model output.
 */
export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Record<string, LogValue>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

const BLOCKED_FIELD =
  /(transcript|paraphrase|label|detail|text|message|body|content|email|token|secret|password|answer|prompt|name|phone|address|cookie|authorization|(^|_)ip($|_))/i;
const ALLOWED_FIELDS = new Set(["error_name", "job_kind", "template_id", "route", "method", "status", "code"]);
const MAX_STRING = 200;

export function scrubFields(fields: LogFields | undefined): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!fields) return out;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (BLOCKED_FIELD.test(key) && !ALLOWED_FIELDS.has(key)) continue;
    out[key] = typeof value === "string" && value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  return out;
}

/**
 * Error objects can carry content in their message (for example a database error echoing a value).
 * Log only the error class name and a stable code, never the message or stack, in production.
 */
export function errorFields(err: unknown): LogFields {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return { error_name: err.name, code: typeof code === "string" ? code : undefined };
  }
  return { error_name: typeof err };
}

function write(level: "info" | "warn" | "error", event: string, fields?: LogFields) {
  const line = JSON.stringify({ level, event, at: new Date().toISOString(), ...scrubFields(fields) });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const consoleLogger: Logger = {
  info: (event, fields) => write("info", event, fields),
  warn: (event, fields) => write("warn", event, fields),
  error: (event, fields) => write("error", event, fields),
};

/** For tests: records scrubbed entries in memory. */
export function createMemoryLogger(): Logger & { entries: { level: string; event: string; fields: LogFields }[] } {
  const entries: { level: string; event: string; fields: LogFields }[] = [];
  const push = (level: string) => (event: string, fields?: LogFields) => {
    entries.push({ level, event, fields: scrubFields(fields) });
  };
  return { entries, info: push("info"), warn: push("warn"), error: push("error") };
}

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
