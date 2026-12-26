import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LLM_EFFORTS } from "@/lib/domain";
import { CACHE_WRITE_PRICE_MULTIPLIER, DEFAULT_MODEL, loadConfig, modelSpec, TEST_MODEL_CATALOG } from "@/server/config";
import { checkableModel, modelLabel, requireCatalogEffort, requireCatalogModel, serverSideFallbackFor, testModelOptions } from "@/server/staging/ai/models";

/**
 * The models the AI testing tools compare (src/server/config.ts), and guardrail G9: model ids and
 * prices live only in that file. Everything else, tests included, reads them from the catalog.
 */

describe("the model catalog", () => {
  it("starts with the default model and lists four, each once", () => {
    expect(TEST_MODEL_CATALOG[0]?.id).toBe(DEFAULT_MODEL);
    expect(modelSpec(DEFAULT_MODEL)).toBeDefined();
    expect(TEST_MODEL_CATALOG).toHaveLength(4);
    expect(new Set(TEST_MODEL_CATALOG.map((spec) => spec.id)).size).toBe(4);
    expect(new Set(TEST_MODEL_CATALOG.map((spec) => spec.label)).size).toBe(4);
  });

  it("has exactly one model without the server-side refusal fallback, and one that needs data retention", () => {
    expect(TEST_MODEL_CATALOG.filter((spec) => !spec.serverSideFallback)).toHaveLength(1);
    expect(TEST_MODEL_CATALOG.filter((spec) => spec.needsDataRetention)).toHaveLength(1);
  });

  it("prices every model above zero, cache reads below input, and a long-prompt card dearer than the base", () => {
    expect(CACHE_WRITE_PRICE_MULTIPLIER).toBeGreaterThan(1);
    for (const spec of TEST_MODEL_CATALOG) {
      const { inputPerMTok, outputPerMTok, cacheReadPerMTok } = spec.price;
      for (const price of [inputPerMTok, outputPerMTok, cacheReadPerMTok]) expect(price, spec.id).toBeGreaterThan(0);
      expect(cacheReadPerMTok, spec.id).toBeLessThan(inputPerMTok);
      expect(outputPerMTok, spec.id).toBeGreaterThan(inputPerMTok);
      if (spec.longPromptPrice) {
        expect(spec.longPromptPrice.aboveInputTokens).toBeGreaterThan(0);
        expect(spec.longPromptPrice.inputPerMTok).toBeGreaterThan(inputPerMTok);
        expect(spec.longPromptPrice.outputPerMTok).toBeGreaterThan(outputPerMTok);
        expect(spec.longPromptPrice.cacheReadPerMTok).toBeGreaterThan(cacheReadPerMTok);
      }
    }
  });

  it("finds catalog models only", () => {
    for (const spec of TEST_MODEL_CATALOG) expect(modelSpec(spec.id)).toBe(spec);
    expect(modelSpec("not-a-model")).toBeUndefined();
    expect(modelSpec("")).toBeUndefined();
  });

  it("checks the configured efforts against LLM_EFFORTS", () => {
    for (const effort of LLM_EFFORTS) {
      expect(loadConfig({ APP_ENV: "test", LLM_INTERVIEW_EFFORT: effort, LLM_EXTRACTION_EFFORT: effort }).llm).toMatchObject({
        interviewEffort: effort,
        extractionEffort: effort,
      });
    }
    expect(() => loadConfig({ APP_ENV: "test", LLM_EXTRACTION_EFFORT: "max" })).toThrow(`LLM_EXTRACTION_EFFORT must be one of ${LLM_EFFORTS.join(", ")}`);
  });
});

describe("the models the AI testing tools offer (staging/ai/models.ts)", () => {
  const configured = (interviewModel: string, extractionModel: string) => ({ llm: { ...loadConfig({ APP_ENV: "test" }).llm, interviewModel, extractionModel } });
  const outside = "a-configured-model";

  it("offers the catalog in its order, marked with what the app uses each for", () => {
    const options = testModelOptions(configured(DEFAULT_MODEL, TEST_MODEL_CATALOG[1]!.id));
    expect(options.map((option) => option.id)).toEqual(TEST_MODEL_CATALOG.map((spec) => spec.id));
    expect(options[0]).toMatchObject({ label: TEST_MODEL_CATALOG[0]!.label, efforts: [...LLM_EFFORTS], usedFor: { interview: true, extraction: false } });
    expect(options[1]?.usedFor).toEqual({ interview: false, extraction: true });
    expect(options[0]?.price).toEqual(TEST_MODEL_CATALOG[0]!.price);
  });

  it("adds a configured model the catalog doesn't list, once, with no price", () => {
    const options = testModelOptions(configured(outside, outside));
    expect(options).toHaveLength(TEST_MODEL_CATALOG.length + 1);
    expect(options.at(-1)).toEqual({
      id: outside,
      label: outside,
      efforts: [...LLM_EFFORTS],
      serverSideFallback: true,
      needsDataRetention: false,
      price: null,
      usedFor: { interview: true, extraction: true },
    });
  });

  it("takes catalog models and efforts only for runs, and configured models too for a check", () => {
    for (const spec of TEST_MODEL_CATALOG) expect(requireCatalogModel(spec.id)).toBe(spec);
    for (const bad of [outside, "", 3, null]) expect(() => requireCatalogModel(bad)).toThrow(expect.objectContaining({ code: "bad_request", message: "Pick one of the listed models." }));
    for (const effort of LLM_EFFORTS) expect(requireCatalogEffort(effort)).toBe(effort);
    expect(() => requireCatalogEffort("max")).toThrow(expect.objectContaining({ code: "bad_request" }));
    expect(checkableModel(configured(outside, DEFAULT_MODEL), outside)).toBe(outside);
    expect(checkableModel(configured(DEFAULT_MODEL, DEFAULT_MODEL), TEST_MODEL_CATALOG[2]!.id)).toBe(TEST_MODEL_CATALOG[2]!.id);
    expect(() => checkableModel(configured(DEFAULT_MODEL, DEFAULT_MODEL), outside)).toThrow(expect.objectContaining({ code: "bad_request" }));
  });

  it("names a model by its label, and gives the server-side fallback to all but the catalog's exception", () => {
    for (const spec of TEST_MODEL_CATALOG) {
      expect(modelLabel(spec.id)).toBe(spec.label);
      expect(serverSideFallbackFor(spec.id)).toBe(spec.serverSideFallback);
    }
    expect(modelLabel(outside)).toBe(outside);
    expect(serverSideFallbackFor(outside)).toBe(true);
  });
});

describe("model ids", () => {
  const MODEL_ID = /claude-(?:opus|sonnet|haiku|fable|mythos)-\d/;
  const ROOTS = ["src", "docs", "scripts", "e2e", "tests", "test-set", "README.md", "CLAUDE.md", "AGENTS.md", ".env.example"];

  /** Every file at or under `path` (relative to the repository), or none if it isn't there. */
  function filesUnder(path: string): string[] {
    if (!existsSync(path)) return [];
    if (statSync(path).isFile()) return [path];
    return readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  }

  it("are written in src/server/config.ts and nowhere else: not in code, comments, docs, copy or tests", () => {
    const files = ROOTS.flatMap(filesUnder).filter((file) => file !== join("src", "server", "config.ts"));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter((file) => /\.(ts|tsx|mts|mjs|js|md|json|example|css|sql)$/.test(file) && MODEL_ID.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
    expect(MODEL_ID.test(readFileSync(join("src", "server", "config.ts"), "utf8"))).toBe(true);
  });

  // A model's name goes stale with the catalog just as its id does: comments and copy say "<model label>".
  it("and their names are written there only too", () => {
    const MODEL_NAME = /\bClaude (?:Opus|Sonnet|Haiku|Fable|Mythos)\b/;
    const files = ROOTS.flatMap(filesUnder).filter((file) => file !== join("src", "server", "config.ts"));
    const offenders = files.filter((file) => {
      if (!/\.(ts|tsx|mts|mjs|js|md|json|example|css|sql)$/.test(file)) return false;
      const text = readFileSync(file, "utf8");
      return MODEL_NAME.test(text) || TEST_MODEL_CATALOG.some((spec) => text.includes(spec.label));
    });
    expect(offenders).toEqual([]);
    for (const spec of TEST_MODEL_CATALOG) expect(readFileSync(join("src", "server", "config.ts"), "utf8")).toContain(spec.label);
  });
});
