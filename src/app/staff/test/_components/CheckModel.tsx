"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Field, Notice, Select } from "@/components/ui";
import type { TestCallView, TestModelCheckResponse, TestModelOption } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { consoleApi } from "../../_components/console-api";
import { errorMessage } from "../../_components/format";
import { formatLatency } from "./ai/format";
import { configProblemText, providerErrorText } from "./ai/plain-words";

export const CHECK_MODEL_HINT = "Makes one tiny call (counted in the hourly limit); sends no chat.";

/**
 * "Check the model now": one tiny call to the chosen model (the ones the app is configured with come
 * first), its result said inline, then the status above reloads with it.
 */
export function CheckModel({ models }: { models: readonly TestModelOption[] }) {
  const router = useRouter();
  const [model, setModel] = useState(models[0]?.id ?? "");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function check() {
    setPending(true);
    setResult(null);
    setError(null);
    try {
      const { call } = await consoleApi<TestModelCheckResponse>("/api/staff/test/model-check", { body: { model } });
      setResult(checkResultText(call, models));
      router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Field label="Model to check" hint={CHECK_MODEL_HINT}>
        {({ id, describedBy }) => (
          <Select id={id} value={model} onChange={(event) => setModel(event.target.value)} aria-describedby={describedBy}>
            {models.map((option) => (
              <option key={option.id} value={option.id}>
                {modelOptionText(option)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Button variant="secondary" loading={pending} disabled={model === ""} onClick={() => void check()} className="self-start">
        Check the model now
      </Button>
      <p aria-live="polite" className="text-sm">
        {result}
      </p>
      {error ? <Notice tone="error">{error}</Notice> : null}
    </div>
  );
}

/** "<model label> (chats and extraction)". */
export function modelOptionText(option: Pick<TestModelOption, "label" | "usedFor">): string {
  const { interview, extraction } = option.usedFor;
  const use = interview && extraction ? "chats and extraction" : interview ? "chats" : extraction ? "extraction" : null;
  return use ? `${option.label} (${use})` : option.label;
}

/**
 * "Checked <model label> just now: it answered in 0.9 s." or, when it didn't, what went wrong; for a
 * model the app doesn't use, that the status above doesn't go by it.
 */
export function checkResultText(call: TestCallView, models: readonly Pick<TestModelOption, "id" | "needsDataRetention" | "usedFor">[]): string {
  const option = models.find((candidate) => candidate.id === call.model);
  const checked = `Checked ${call.modelLabel} just now`;
  const result =
    call.outcome === "ok"
      ? `${checked}: it answered in ${formatLatency(call.latencyMs)}.`
      : `${checked}. ${checkProblemText(call.outcome, call, option?.needsDataRetention === true)}`;
  const unused = option !== undefined && !option.usedFor.interview && !option.usedFor.extraction;
  return unused ? `${result} ${UNUSED_MODEL_TEXT}` : result;
}

export const UNUSED_MODEL_TEXT = "The app doesn't use this model, so the status above doesn't go by this check.";

function checkProblemText(outcome: Exclude<TestCallView["outcome"], "ok">, call: TestCallView, needsDataRetention: boolean): string {
  switch (outcome) {
    case "config_error":
      return configProblemText(call.configProblem, call.modelLabel);
    case "over_budget":
      return "It wasn't sent: the test tools' share of this hour's model calls is used up (test time). Try again next hour.";
    case "timeout":
      return `It didn't answer within ${Math.round(TEST_TOOLS.modelCheckTimeoutMs / 1000)} s.`;
    case "refusal":
      return "The model declined. That's about what was asked, not the setup.";
    case "max_tokens":
      return "Its reply was cut off: it ran out of room.";
    case "empty":
      return "Its reply was empty.";
    case "provider_error":
      return providerErrorText(call.httpStatus, needsDataRetention);
  }
}
