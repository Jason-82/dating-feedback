/**
 * A console page to go back to after signing in (`?next=` on the sign-in page and its link), or
 * null. Only plain paths inside the console: letters, digits, dashes and underscores between
 * slashes, so a crafted link can never send anyone off the site or anywhere outside /staff.
 */
export function consoleReturnPath(value: unknown): string | null {
  return typeof value === "string" && /^\/staff(?:\/[A-Za-z0-9_-]+)*$/.test(value) ? value : null;
}
