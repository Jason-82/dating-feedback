"use client";

import type { ReactNode } from "react";
import { Field, Select } from "@/components/ui";
import type { TestEstimate, TestModelOption } from "@/lib/contracts";
import type { LlmEffort } from "@/lib/domain";
import { COST_HINT } from "./format";
import { EFFORT_LABELS, estimatePerRunText } from "./plain-words";

export interface ModelEffortChoice {
  model: string;
  effort: LlmEffort;
}

/**
 * A model and an effort from the server's options, with the matching estimate shown as the choice
 * changes. The estimates come with the page (one per model and effort), so nothing is fetched here.
 * `describe` words the estimate for the page (a re-run, a run of every case); by default "≈ $0.01 a run".
 */
export function ModelEffortPicker({
  models,
  estimates,
  value,
  onChange,
  describe = estimatePerRunText,
  disabled = false,
}: {
  models: readonly TestModelOption[];
  estimates: readonly TestEstimate[];
  value: ModelEffortChoice;
  onChange: (choice: ModelEffortChoice) => void;
  describe?: (estimate: TestEstimate, model: TestModelOption) => ReactNode;
  disabled?: boolean;
}) {
  const model = models.find((option) => option.id === value.model) ?? models[0];
  const efforts = model?.efforts ?? [];
  const estimate = estimates.find((candidate) => candidate.model === value.model && candidate.effort === value.effort);

  function pickModel(id: string) {
    const next = models.find((option) => option.id === id);
    if (!next) return;
    onChange({ model: next.id, effort: next.efforts.includes(value.effort) ? value.effort : (next.efforts[0] ?? value.effort) });
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Model">
          {({ id, describedBy }) => (
            <Select id={id} aria-describedby={describedBy} value={model?.id ?? ""} disabled={disabled} onChange={(event) => pickModel(event.target.value)}>
              {models.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                  {option.usedFor.interview || option.usedFor.extraction ? " (in use)" : ""}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Effort">
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              value={value.effort}
              disabled={disabled}
              onChange={(event) => onChange({ model: value.model, effort: event.target.value as LlmEffort })}
            >
              {efforts.map((effort) => (
                <option key={effort} value={effort}>
                  {EFFORT_LABELS[effort]}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      <p aria-live="polite" className="text-sm text-muted" title={COST_HINT}>
        {estimate && model ? describe(estimate, model) : "No estimate for this choice."}
      </p>
    </div>
  );
}
