// End-to-end smoke test of the whole ask-first flow on a production build, in a phone-sized browser.
//
//   npm run build
//   npm run e2e
//
// It starts `next start` on a free port with a throwaway embedded database, the scripted interviewer
// and console email, then drives three browsers (requester, responder, a second device) with
// Playwright. The production CSP is active, so any blocked script or style fails the run.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

const PORT = Number(process.env.E2E_PORT ?? 3311);
const BASE = `http://localhost:${PORT}`;
const PHONE = { viewport: { width: 375, height: 667 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true };

/**
 * The server's environment: the development defaults (fake LLM, console email, dev key) on a
 * production build, over a throwaway embedded database in `dataDir`. Next fills in from .env.local
 * only the variables the process doesn't have, so every database variable is set empty here, the
 * Supabase integration's included, and VERCEL too: a .env.local from `vercel env pull` would
 * otherwise put this server, its job queue included, on a real database. The providers and the key
 * ring are pinned the same way, so such a file can't make the run send real email (it waits for the
 * console's sign-in link) or call the real model.
 *
 * @param {Record<string, string | undefined>} base the environment to start from
 * @param {{ appUrl: string, dataDir: string }} options
 * @returns {Record<string, string | undefined>}
 */
export function serverEnv(base, { appUrl, dataDir }) {
  return {
    ...base,
    APP_ENV: "development",
    APP_URL: appUrl,
    PGLITE_DATA_DIR: path.join(dataDir, "db"),
    RUN_JOBS_IN_PROCESS: "true",
    DATABASE_URL: "",
    DATABASE_MIGRATION_URL: "",
    POSTGRES_URL: "",
    POSTGRES_URL_NON_POOLING: "",
    VERCEL: "",
    ANTHROPIC_API_KEY: "",
    LLM_PROVIDER: "fake",
    EMAIL_PROVIDER: "console",
    RESEND_API_KEY: "",
    FIELD_ENCRYPTION_KEYS: "",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

function loadPlaywright() {
  try {
    return require("playwright");
  } catch {
    // Fall back to a globally installed Playwright (as in CI images and this repo's dev container).
    const { execSync } = require("node:child_process");
    const globalRoot = execSync("npm root -g").toString().trim();
    return require(path.join(globalRoot, "playwright"));
  }
}

const failures = [];
const passes = [];
function check(name, ok, detail = "") {
  (ok ? passes : failures).push(detail ? `${name}: ${detail}` : name);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` (${detail})` : ""}`);
}

async function main() {
  const { chromium } = loadPlaywright();
  const dataDir = mkdtempSync(path.join(tmpdir(), "dating-feedback-e2e-"));
  const serverLog = [];
  // Start Next directly (not through npx) in its own process group, so it can be stopped cleanly.
  const server = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "start", "-p", String(PORT)], {
    detached: true,
    env: serverEnv(process.env, { appUrl: BASE, dataDir }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => serverLog.push(chunk.toString()));
  server.stderr.on("data", (chunk) => serverLog.push(chunk.toString()));

  const browser = await chromium.launch();
  try {
    await waitForHealth();
    await run(browser, serverLog);
  } finally {
    await browser.close();
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill("SIGTERM");
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(`\n${passes.length} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log(failures.map((f) => `  - ${f}`).join("\n"));
    process.exit(1);
  }
}

async function waitForHealth() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not become healthy");
}

/** Records console errors and CSP violations for a page. */
function watch(page, label, problems) {
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`${label}: ${msg.text().slice(0, 200)}`);
  });
  page.on("pageerror", (err) => problems.push(`${label}: ${String(err).slice(0, 200)}`));
}

async function latestMagicLink(serverLog, email) {
  for (let i = 0; i < 40; i += 1) {
    const text = serverLog.join("");
    const blocks = text.split("[dev email]").filter((b) => b.includes(email));
    const last = blocks.at(-1);
    const match = last?.match(/https?:\/\/[^\s]+\/auth\/verify#t=[A-Za-z0-9_-]+/);
    if (match) return match[0];
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("no magic link email found");
}

async function run(browser, serverLog) {
  const problems = [];
  const started = Date.now();

  // ---- Requester: sign up, onboard, log a "no", make a link -------------------------------------
  const requester = await browser.newContext(PHONE);
  const rPage = await requester.newPage();
  watch(rPage, "requester", problems);
  await rPage.goto(`${BASE}/login`);
  const email = "e2e-requester@example.com";
  await rPage.getByLabel("Email").fill(email);
  await rPage.getByRole("button", { name: "Email me a sign-in link" }).click();
  await rPage.getByText(email).first().waitFor();
  const magicLink = await latestMagicLink(serverLog, email);
  check("magic link is emailed with the token in the URL fragment", magicLink.includes("/auth/verify#t="));

  await rPage.goto(magicLink);
  await rPage.getByRole("button", { name: "Sign in" }).click();
  await rPage.waitForURL(/\/onboarding/);
  await rPage.getByRole("checkbox").check();
  await rPage.getByLabel("First name").fill("Jordan");
  await rPage.getByLabel("Pronoun").selectOption("they");
  await rPage.getByRole("button", { name: "Continue" }).click();
  await rPage.getByRole("link", { name: "Go to my dashboard" }).click();
  await rPage.waitForURL(/\/dashboard/);
  check("onboarding lands on the dashboard", true);

  await rPage.goto(`${BASE}/dates/new`);
  await rPage.getByLabel("Label").fill("Sam, Nov 21");
  await rPage.getByLabel("How you met").selectOption("app");
  await rPage.getByLabel(/They said no/).check();
  await rPage.getByRole("button", { name: "Log date" }).click();
  await rPage.waitForURL(/\/dates\/[0-9a-f-]{36}$/);
  await rPage.getByRole("button", { name: "Get feedback link" }).click();
  await rPage.waitForURL(/\/dates\/[0-9a-f-]{36}\/link$/);
  await rPage.getByRole("button", { name: "Copy link" }).waitFor();
  const pageText = await rPage.locator("main").innerText();
  const linkMatch = pageText.match(/https?:\/\/[^\s]+\/r\/[A-Za-z0-9_-]{22}/);
  check("the link-ready screen shows the feedback link", Boolean(linkMatch));
  check("the link-ready screen shows the send-once guidance", pageText.includes("Send it once"));
  const elapsed = Math.round((Date.now() - started) / 1000);
  check("sign-up to a copyable link takes under 2 minutes (automated)", elapsed < 120, `${elapsed}s`);
  if (!linkMatch) throw new Error("no feedback link on the page");
  const feedbackLink = linkMatch[0];

  // ---- A second device opens the link before anyone answers ----------------------------------
  const second = await browser.newContext(PHONE);
  const sPage = await second.newPage();
  watch(sPage, "second device", problems);
  await sPage.goto(feedbackLink);
  const before = await sPage.locator("main").innerText();
  check("the landing names the requester and the date", before.includes("Jordan asked for anonymous feedback"));
  const stateBefore = await (await second.request.get(feedbackLink.replace("/r/", "/api/r/"))).json();

  // ---- Responder: quick option, then the chat ----------------------------------------------
  const responder = await browser.newContext(PHONE);
  const page = await responder.newPage();
  watch(page, "responder", problems);
  await page.goto(feedbackLink);
  await page.getByRole("checkbox").first().check();
  await page.getByRole("button", { name: /^Quick/ }).click();
  await page.getByRole("button", { name: "Easy to talk to" }).click();
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("button", { name: /^Conversation/ }).click();
  await page.getByRole("button", { name: "Talked about work a lot" }).click();
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("radio", { name: "Later in the date" }).check();
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("button", { name: "Start chat" }).waitFor();
  check("the quick option is sent and offers the chat", true);

  await page.getByRole("button", { name: "Start chat" }).click();
  await page.getByText("Hi, I'm an AI.").waitFor();
  const box = page.getByPlaceholder("Type your answer");
  await box.fill("Dinner was fun and we laughed a lot about our jobs");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForFunction(() => document.querySelectorAll('[role="log"] > *').length >= 4, null, { timeout: 30_000 });
  await box.fill("done");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText("Thanks, that's really helpful.").first().waitFor();
  check("the chat runs and ends with the fixed closing", true);

  // ---- The second device again: nothing has changed for it ---------------------------------
  const stateAfter = await (await second.request.get(feedbackLink.replace("/r/", "/api/r/"))).json();
  check(
    "a fresh device gets the same API answer after someone answered",
    JSON.stringify(stateBefore) === JSON.stringify(stateAfter),
  );
  await sPage.reload();
  const after = await sPage.locator("main").innerText();
  check("a fresh device sees the same landing after someone answered", after === before);
  check("nothing says the link was already answered", !/already|someone else/i.test(after));

  // ---- The requester opens their own link: preview ---------------------------------------
  await rPage.goto(feedbackLink);
  const ownerText = await rPage.locator("body").innerText();
  check("the owner gets the preview banner", ownerText.includes("This is your own feedback link"));

  // ---- The dashboard shows only "Link sent" ------------------------------------------------
  await rPage.goto(`${BASE}/dashboard`);
  const dashboard = await rPage.locator("main").innerText();
  check("the dashboard shows the link as sent", dashboard.includes("Link sent"));
  // The only answer-related wording allowed is the generic next-report line; nothing per date.
  const generic = dashboard.replace(/if enough people have answered by then\./g, "").replace(/No reply/g, "");
  check("the dashboard says nothing about answers", !/answered|response|replied|opened/i.test(generic), generic.slice(0, 300));
  const datesJson = await (await requester.request.get(`${BASE}/api/dates`)).json();
  const linkKeys = Object.keys(datesJson.dates[0].link).sort().join(",");
  check("the date API exposes only the link's status fields", linkKeys === "context,createdAt,expiresAt,status,templateId", linkKeys);

  // ---- The testing tools aren't in this build ------------------------------------------------
  const built = Object.keys(JSON.parse(readFileSync(new URL("../.next/server/app-paths-manifest.json", import.meta.url), "utf8")));
  const testOnly = built.filter((route) => route.includes("/staff/test"));
  check("the build has none of the test environment's pages and actions", built.length > 0 && testOnly.length === 0, testOnly.join(", "));
  const nowhere = [];
  for (const path of ["/staff/test", "/staff/test/cases", "/staff/test/cases/load"]) nowhere.push(await requester.request.get(`${BASE}${path}`));
  const load = { files: [{ name: "chat-001.json", text: "{}" }], confirmMadeUp: true };
  nowhere.push(await requester.request.post(`${BASE}/api/staff/test/cases`, { data: load, headers: { origin: BASE } }));
  const statuses = nowhere.map((res) => res.status()).join(",");
  check("the test panel, and the page and action that load written chats, answer 404", statuses === "404,404,404,404", statuses);

  // ---- Pages render under the production CSP with no errors ---------------------------------
  check("no console errors or CSP violations", problems.length === 0, problems.join(" | "));
  await requester.close();
  await responder.close();
  await second.close();
}

/** Whether this file is the script node was started with (npm run e2e), not a module a test imported for serverEnv. */
function runAsScript() {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href;
  } catch {
    return false;
  }
}

if (runAsScript()) {
  main().catch((error) => {
    console.error("E2E FAILED:", error);
    process.exit(1);
  });
}
