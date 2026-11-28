import type { ReactNode } from "react";

/**
 * A radio group drawn as tappable rows (44px+ each), with an optional hint under each label and
 * content (such as "Day you asked") revealed under the chosen row. Use from Client Components.
 */
export interface Choice<V extends string> {
  value: V;
  label: string;
  hint?: string;
  /** Shown under the row while it is chosen. */
  detail?: ReactNode;
}

export function ChoiceList<V extends string>({
  name,
  legend,
  description,
  choices,
  value,
  onChange,
  disabled,
}: {
  name: string;
  legend: string;
  description?: ReactNode;
  choices: Choice<V>[];
  value: V | null;
  onChange: (value: V) => void;
  disabled?: boolean;
}) {
  const descriptionId = description ? `${name}-description` : undefined;
  return (
    <fieldset className="flex flex-col gap-2" aria-describedby={descriptionId} disabled={disabled}>
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      {description ? (
        <p id={descriptionId} className="-mt-1 mb-1 text-sm text-muted">
          {description}
        </p>
      ) : null}
      {choices.map((choice) => {
        const checked = value === choice.value;
        const hintId = choice.hint ? `${name}-${choice.value}-hint` : undefined;
        return (
          <div key={choice.value} className="flex flex-col gap-2">
            <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-line bg-surface px-3 py-2.5 transition-colors hover:bg-surface-2 has-[:checked]:border-accent has-[:checked]:bg-accent-soft">
              <input
                type="radio"
                name={name}
                value={choice.value}
                checked={checked}
                onChange={() => onChange(choice.value)}
                aria-describedby={hintId}
                className="mt-1 size-4 shrink-0 accent-accent"
              />
              <span className="flex flex-col">
                <span className="font-medium">{choice.label}</span>
                {choice.hint ? (
                  <span id={hintId} className="text-sm text-muted">
                    {choice.hint}
                  </span>
                ) : null}
              </span>
            </label>
            {checked && choice.detail ? <div className="pl-3">{choice.detail}</div> : null}
          </div>
        );
      })}
    </fieldset>
  );
}
