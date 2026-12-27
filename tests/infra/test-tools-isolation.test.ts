import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type { Db } from "@/server/db/client";
import * as schema from "@/server/db/schema";
import { LIST_ACCESS_OBJECT_ID } from "@/server/moderation/access-log";
import { createMemoryLogger } from "@/server/logger";
import { assertTestToolsCaller, logTestToolsRead, TEST_TOOLS_ACCESS } from "@/server/staging/ai/guard";
import { recordQuietly, type TestRecorder } from "@/server/test-recorder";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";

/**
 * The AI testing tools stay in the test environment (final design guardrails G1 and G3, CLAUDE.md
 * invariants 1 and 5), read from the source: production modules reach them only through
 * src/server/test-recorder.ts (types and recordQuietly) and two dynamic imports; their tables are
 * touched only by their own code; and those tables have no column that could identify a responder.
 */

const SOURCE_FILES = readdirSync("src", { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
  .map((entry) => join(entry.parentPath, entry.name).split(sep).join("/"));
const source = (file: string) => readFileSync(file, "utf8");

/** Where the test environment's own code lives. */
const TEST_ENVIRONMENT_CODE = ["src/server/staging/", "src/app/staff/test/", "src/app/api/staff/test/"];
const inTestEnvironmentCode = (file: string) => TEST_ENVIRONMENT_CODE.some((dir) => file.startsWith(dir));

/** The only production modules that may load the tools, and only with import(): context.ts and the job handlers. */
const LOADERS = ["src/server/context.ts", "src/server/jobs/handlers.ts"];

const AI_TOOL_TABLES = {
  testLlmCalls: schema.testLlmCalls,
  testInterviewSteps: schema.testInterviewSteps,
  testExperiments: schema.testExperiments,
  testExtractionAttempts: schema.testExtractionAttempts,
  testGrades: schema.testGrades,
  testCases: schema.testCases,
  testCaseRuns: schema.testCaseRuns,
  testCaseResults: schema.testCaseResults,
};

describe("production code and the AI testing tools", () => {
  it("imports src/server/staging/ai statically only from the test environment's own code", () => {
    const staticImport = /(?:from\s+|import\s+)["'][^"']*staging\/ai(?:\/[^"']*)?["']/;
    expect(SOURCE_FILES.length).toBeGreaterThan(100);
    expect(SOURCE_FILES.filter((file) => !inTestEnvironmentCode(file) && staticImport.test(source(file)))).toEqual([]);
  });

  it("loads them with import() only in context.ts and the job handlers", () => {
    const dynamicImport = /import\(\s*["'][^"']*staging\/ai(?:\/[^"']*)?["']\s*\)/;
    const loaders = SOURCE_FILES.filter((file) => !inTestEnvironmentCode(file) && dynamicImport.test(source(file)));
    expect(loaders.filter((file) => !LOADERS.includes(file))).toEqual([]);
  });

  it("takes only types and recordQuietly from the seam file, outside the test environment's code", () => {
    const seamImport = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+["'][^"']*test-recorder["']/g;
    const valueImports: string[] = [];
    for (const file of SOURCE_FILES.filter((f) => !inTestEnvironmentCode(f))) {
      for (const [, typeOnly, names] of source(file).matchAll(seamImport)) {
        if (typeOnly) continue;
        for (const name of names!.split(",").map((part) => part.trim()).filter(Boolean)) {
          if (!name.startsWith("type ") && name !== "recordQuietly") valueImports.push(`${file}: ${name}`);
        }
      }
    }
    expect(valueImports).toEqual([]);
  });

  it("leaves the seam file itself free of the tools' code", () => {
    const imports = [...source("src/server/test-recorder.ts").matchAll(/(?:from\s+|import\(?\s*)["']([^"']+)["']/g)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((path) => path?.includes("staging"))).toEqual([]);
  });
});

describe("recordQuietly, production's one way to the recorder", () => {
  const recorder: TestRecorder = { interviewStep: async () => {}, extractionAttempt: async () => {}, purgeExpired: async () => {} };

  it("does nothing without a recorder, as everywhere but the test environment", async () => {
    const logger = createMemoryLogger();
    let called = false;
    await recordQuietly({ logger }, "purge", async () => {
      called = true;
    });
    expect(called).toBe(false);
    expect(logger.entries).toEqual([]);
  });

  it("hands the recorder over, and turns any fault into a warning with the error's class only", async () => {
    const logger = createMemoryLogger();
    const seen: TestRecorder[] = [];
    await recordQuietly({ testRecorder: recorder, logger }, "interview_step", async (r) => {
      seen.push(r);
    });
    expect(seen).toEqual([recorder]);
    class SecretError extends Error {
      name = "SecretError";
    }
    await expect(
      recordQuietly({ testRecorder: recorder, logger }, "extraction_attempt", async () => {
        throw new SecretError("a transcript the message must never carry");
      }),
    ).resolves.toBeUndefined();
    await recordQuietly({ testRecorder: recorder, logger }, "purge", () => {
      throw new Error("thrown before any promise");
    });
    expect(logger.entries).toEqual([
      { level: "warn", event: "test_recorder_failed", fields: { what: "extraction_attempt", error_name: "SecretError" } },
      { level: "warn", event: "test_recorder_failed", fields: { what: "purge", error_name: "Error" } },
    ]);
  });
});

describe("the AI testing tools' tables", () => {
  /** Where the tables may be used by name: their schema, the tools, and the daily emptying. */
  const allowed = (file: string) => file === "src/server/db/schema.ts" || file.startsWith("src/server/staging/") || file === "src/server/retention/test-tables.ts";

  it("are used only by the schema, the test environment's server code and the daily emptying", () => {
    const symbols = [...Object.keys(AI_TOOL_TABLES), "TEST_ENVIRONMENT_TABLES"];
    const uses = SOURCE_FILES.filter((file) => !allowed(file)).flatMap((file) => {
      const text = source(file);
      // A name followed by ":" is an object key or a type member (TestToolsOverview.testCases), not the table.
      return symbols.filter((symbol) => new RegExp(`\\b${symbol}\\b(?!\\s*\\??:)`).test(text)).map((symbol) => `${file}: ${symbol}`);
    });
    expect(uses).toEqual([]);
  });

  it("are, with the outbox and the settings, exactly the schema's test_* tables, children first", () => {
    const testTables = Object.values(schema as Record<string, unknown>)
      .filter((value): value is PgTable => is(value, PgTable))
      .map((table) => getTableConfig(table).name)
      .filter((name) => name.startsWith("test_"))
      .sort();
    const listed = schema.TEST_ENVIRONMENT_TABLES.map((table) => getTableConfig(table).name);
    expect([...listed].sort()).toEqual(testTables);
    // Each entry is a table drizzle deletes from, as the daily emptying does (checked when this compiles).
    const deletes: ((db: Db) => unknown)[] = schema.TEST_ENVIRONMENT_TABLES.map((table) => (db: Db) => db.delete(table));
    expect(deletes).toHaveLength(listed.length);
    expect(new Set(listed).size).toBe(listed.length);
    // Each table comes before every table it references, so deleting in this order never breaks a foreign key.
    listed.forEach((name, index) => {
      const table = schema.TEST_ENVIRONMENT_TABLES[index]!;
      for (const fk of getTableConfig(table).foreignKeys) {
        const referenced = getTableConfig(fk.reference().foreignTable).name;
        if (listed.includes(referenced)) expect(listed.indexOf(referenced), `${name} -> ${referenced}`).toBeGreaterThan(index);
      }
    });
  });

  it("have no column that could hold who a responder is", () => {
    const identifying = /(^|_)(ip|cookie|device|email|address|session|token_hash|user_agent|location|phone)(_|$)/;
    const columns = Object.values(AI_TOOL_TABLES).flatMap((table) => {
      const { name, columns: cols } = getTableConfig(table);
      return cols.map((column) => `${name}.${column.name}`);
    });
    expect(columns.length).toBeGreaterThan(80);
    expect(columns.filter((column) => identifying.test(column.split(".")[1]!))).toEqual([]);
  });

  it("keep no id of a person, response or link in the call log or the test cases", () => {
    const ids = (table: PgTable) => getTableConfig(table).columns.map((column) => column.name).filter((name) => name.endsWith("_id"));
    expect(ids(schema.testLlmCalls)).toEqual([]);
    expect(ids(schema.testCases)).toEqual(["created_by_staff_id"]);
    expect(ids(schema.testCaseRuns)).toEqual(["created_by_staff_id"]);
    expect(ids(schema.testCaseResults).sort()).toEqual(["case_id", "run_id"]);
  });

  it("hold content only in encrypted _enc columns: every text column is a code, an id or an envelope", () => {
    const plainText = Object.values(AI_TOOL_TABLES).flatMap((table) => {
      const { name, columns } = getTableConfig(table);
      return columns.filter((column) => column.getSQLType() === "text" && !column.name.endsWith("_enc")).map((column) => `${name}.${column.name}`);
    });
    // Codes and versions only: each is checked against a list, or is a model id, a version or a fingerprint.
    // The one name is source_file, a made-up chat's file in the public test set (test-set/).
    expect(plainText.sort()).toEqual(
      [
        "test_case_results.config_problem",
        "test_case_results.error",
        "test_case_results.outcome",
        "test_case_results.status",
        "test_case_runs.effort",
        "test_case_runs.extraction_version",
        "test_case_runs.model",
        "test_case_runs.prompt_fingerprint",
        "test_case_runs.scope",
        "test_case_runs.status",
        "test_case_runs.waiting",
        "test_cases.context",
        "test_cases.origin",
        "test_cases.source_extraction_version",
        "test_cases.source_file",
        "test_cases.source_interview_prompt_version",
        "test_cases.source_prompt_fingerprint",
        "test_experiments.config_problem",
        "test_experiments.effort",
        "test_experiments.extraction_version",
        "test_experiments.failure",
        "test_experiments.model",
        "test_experiments.prompt_fingerprint",
        "test_experiments.status",
        "test_experiments.waiting",
        "test_extraction_attempts.config_problem",
        "test_extraction_attempts.effort",
        "test_extraction_attempts.extraction_version",
        "test_extraction_attempts.model",
        "test_extraction_attempts.outcome",
        "test_extraction_attempts.prompt_fingerprint",
        "test_extraction_attempts.served_model",
        "test_extraction_attempts.turning_point_stage",
        "test_grades.interviewer_rating",
        "test_grades.verdict",
        "test_interview_steps.decision",
        "test_interview_steps.replaced",
        "test_llm_calls.config_problem",
        "test_llm_calls.effort",
        "test_llm_calls.error_class",
        "test_llm_calls.model",
        "test_llm_calls.outcome",
        "test_llm_calls.purpose",
        "test_llm_calls.served_model",
      ].sort(),
    );
  });
});

describe("the locks every AI testing tools service starts with (staging/ai/guard.ts)", () => {
  let staging: StagingTestContext;
  let other: TestContext;
  beforeAll(async () => {
    staging = await createStagingTestContext();
    other = await createTestContext();
  });
  beforeEach(async () => {
    await staging.reset();
    await other.reset();
  });
  afterAll(async () => {
    await staging.close();
    await other.close();
  });

  it("is not found outside the test environment, and refuses a disabled staff account", async () => {
    const staff = await makeStaff(other.ctx);
    expect(() => assertTestToolsCaller(other.ctx, staff)).toThrow(expect.objectContaining({ code: "not_found", message: "Not found." }));
    expect(() => assertTestToolsCaller(staging.ctx, { id: staff.id, disabledAt: staging.clock.now() })).toThrow(expect.objectContaining({ code: "forbidden" }));
    expect(assertTestToolsCaller(staging.ctx, { id: staff.id, disabledAt: null })).toBe(staging.ctx.config.staging);
  });

  it("records each read of chat content in the staff access log, with its fixed reason", async () => {
    const staff = await makeStaff(staging.ctx);
    for (const [kind, reason] of Object.entries(TEST_TOOLS_ACCESS) as [keyof typeof TEST_TOOLS_ACCESS, string][]) {
      await logTestToolsRead(staging.ctx, staff, kind, LIST_ACCESS_OBJECT_ID);
      expect(reason.length).toBeGreaterThanOrEqual(3);
    }
    const rows = await staging.ctx.db.select().from(schema.staffAccessLog);
    expect(rows.map((row) => [row.staffId, row.objectType, row.objectId, row.reason])).toEqual(
      Object.values(TEST_TOOLS_ACCESS).map((reason) => [staff.id, "interview_transcript", LIST_ACCESS_OBJECT_ID, reason]),
    );
  });

  it("records nothing outside the test environment", async () => {
    const staff = await makeStaff(other.ctx);
    await expect(logTestToolsRead(other.ctx, staff, "answer", LIST_ACCESS_OBJECT_ID)).rejects.toMatchObject({ code: "not_found" });
    expect(await other.ctx.db.select().from(schema.staffAccessLog)).toEqual([]);
  });
});
