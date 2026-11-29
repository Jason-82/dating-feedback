import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every form posts unless it is one of the two that are meant to GET. The app's forms send JSON from
 * a script; submitted before the script runs (a slow phone, an Enter pressed early), a form without
 * a method would GET its own page with every named field in the URL, where browser history and the
 * host's request logs keep it: a date's label, a first name, a moderator's note. A post puts them in
 * the body, and the page just renders again.
 */

/**
 * Forms that GET on purpose: their fields are a date range, or only the allowed requester page to
 * come back to after signing in (next), or none at all.
 */
const GET_FORMS = new Map([
  ["src/app/staff/metrics/page.tsx", 1],
  ["src/app/login/page.tsx", 1],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Each `<form ...>` opening tag in a file, however many lines it spans (an arrow function's `=>` doesn't end it). */
function formTags(source: string): string[] {
  return source.match(/<form\b(?:=>|[^>])*>/g) ?? [];
}

describe("forms", () => {
  const files = [...sourceFiles("src/app"), ...sourceFiles("src/components")];

  it("all post, except the two that GET on purpose", () => {
    let forms = 0;
    for (const file of files) {
      const tags = formTags(readFileSync(file, "utf8"));
      forms += tags.length;
      const gets = tags.filter((tag) => /\smethod="get"/.test(tag)).length;
      expect(gets, file).toBe(GET_FORMS.get(file) ?? 0);
      for (const tag of tags) expect(tag, file).toMatch(/\smethod="(post|get)"/);
    }
    // The check found the app's forms (sign-in, dates, onboarding, settings, reports, responder, console).
    expect(forms).toBeGreaterThanOrEqual(17);
  });
});
