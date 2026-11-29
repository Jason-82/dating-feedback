"use client";

import { useId, useRef, useState } from "react";
import { Button, Field, Select, TextInput, cx } from "@/components/ui";
import { QUICK_GROUP_LABELS } from "@/lib/copy";
import type { TestExpectedTheme } from "@/lib/contracts";
import { KINDS, POLARITIES, STAGES, type Kind, type Polarity, type Stage } from "@/lib/domain";
import { displayLine, kindForCode, TAXONOMY_GROUPS, TAXONOMY_V1, type TaxonomyGroup } from "@/lib/taxonomy";
import { DONT_CHECK, KIND_WORDS, ownLabelText, POLARITY_WORDS, STAGE_WORDS, TAXONOMY_GROUP_WORDS, themeText } from "./plain-words";

/** One pickable theme on one side: a taxonomy code with a line on that side, or one of this chat's own labels. */
interface ThemeOption {
  code: string;
  polarity: Polarity;
  text: string;
}

/**
 * Picks a theme: a taxonomy code on a side it has a line for (searchable, grouped as the taxonomy
 * is), or one of `allowedOtherCodes` (the AI's own labels from this chat), then its type and "when".
 * The type starts at the code's usual one; with `allowDontCheck` either can be "Don't check" (null),
 * which "when" starts at. A bottom sheet on phones, a dialog on larger screens.
 */
export function ThemePicker({
  value,
  onChange,
  allowedOtherCodes = [],
  allowDontCheck,
  label = "Choose a theme",
  title = "Pick a theme",
}: {
  value: TestExpectedTheme | null;
  onChange: (theme: TestExpectedTheme) => void;
  allowedOtherCodes?: readonly string[];
  allowDontCheck: boolean;
  /** The button's text while nothing is chosen. */
  label?: string;
  title?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<TestExpectedTheme | null>(value);
  const [isOpen, setIsOpen] = useState(false);
  // The list is built only while the dialog is open: a page has a picker per theme marked Partly or
  // Wrong and per dropped theme, and the whole taxonomy in each would make it heavy.
  const groups = isOpen ? optionGroups(query, allowedOtherCodes) : [];

  function open() {
    // Without "Don't check", a theme always has a type and a "when".
    setDraft(value && !allowDontCheck ? { ...value, kind: value.kind ?? kindForCode(value.code), stage: value.stage ?? "unspecified" } : value);
    setQuery("");
    setIsOpen(true);
    dialog.current?.showModal();
  }

  function pick(option: ThemeOption) {
    setDraft({ code: option.code, polarity: option.polarity, kind: kindForCode(option.code), stage: allowDontCheck ? null : "unspecified" });
  }

  function confirm() {
    if (draft) onChange(draft);
    dialog.current?.close();
  }

  return (
    <>
      <Button variant="secondary" onClick={open} className="justify-start text-left">
        {value ? `${POLARITY_WORDS[value.polarity]}: ${themeText({ code: value.code, line: displayLine(value.code, value.polarity) })}` : label}
      </Button>
      <dialog
        ref={dialog}
        onClose={() => setIsOpen(false)}
        aria-labelledby={headingId}
        className="m-0 mt-auto w-full max-w-none rounded-t-2xl border border-line bg-surface p-0 text-foreground backdrop:bg-black/40 sm:m-auto sm:max-w-lg sm:rounded-2xl"
      >
        <div className="flex max-h-[85dvh] flex-col">
          <div className="flex flex-col gap-3 border-b border-line p-4">
            <h2 id={headingId} className="text-lg font-semibold">
              {title}
            </h2>
            <Field label="Search">
              {({ id, describedBy }) => (
                <TextInput id={id} aria-describedby={describedBy} type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
              )}
            </Field>
          </div>

          <div className="flex-1 overflow-y-auto p-4">
            {isOpen && groups.length === 0 ? <p className="text-sm text-muted">No theme matches that.</p> : null}
            {groups.map(({ group, options }) => (
              <section key={group} className="mb-4 flex flex-col gap-2">
                <h3 className="text-sm font-medium text-muted">{TAXONOMY_GROUP_WORDS[group]}</h3>
                <ul className="flex flex-col gap-1">
                  {options.map((option) => {
                    const selected = draft?.code === option.code && draft.polarity === option.polarity;
                    return (
                      <li key={`${option.code}:${option.polarity}`}>
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() => pick(option)}
                          className={cx(
                            "min-h-11 w-full rounded-xl border px-3 py-2 text-left text-sm",
                            selected ? "border-accent bg-accent-soft" : "border-line hover:bg-surface-2",
                          )}
                        >
                          <span className="font-medium">{POLARITY_WORDS[option.polarity]}:</span> {option.text}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>

          {draft ? (
            <div className="grid gap-3 border-t border-line p-4 sm:grid-cols-2">
              <Field label="Type">
                {({ id, describedBy }) => (
                  <Select
                    id={id}
                    aria-describedby={describedBy}
                    value={draft.kind ?? ""}
                    onChange={(event) => setDraft({ ...draft, kind: (event.target.value || null) as Kind | null })}
                  >
                    {allowDontCheck ? <option value="">{DONT_CHECK}</option> : null}
                    {KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {KIND_WORDS[kind]}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="When">
                {({ id, describedBy }) => (
                  <Select
                    id={id}
                    aria-describedby={describedBy}
                    value={draft.stage ?? ""}
                    onChange={(event) => setDraft({ ...draft, stage: (event.target.value || null) as Stage | null })}
                  >
                    {allowDontCheck ? <option value="">{DONT_CHECK}</option> : null}
                    {STAGES.map((stage) => (
                      <option key={stage} value={stage}>
                        {STAGE_WORDS[stage]}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2 border-t border-line p-4">
            <Button variant="ghost" onClick={() => dialog.current?.close()}>
              Cancel
            </Button>
            <Button onClick={confirm} disabled={!draft}>
              Use this theme
            </Button>
          </div>
        </div>
      </dialog>
    </>
  );
}

/**
 * The pickable themes matching `query`, grouped as the taxonomy is; the chat's own labels go under
 * Other. A theme matches when every word searched for starts a word of its line, its code, or its
 * group's name here or in the quick option ("Texting after"), each word taken without an -ing, -ed
 * or -s ending, so "texting" finds "Texted too much afterward".
 */
export function optionGroups(query: string, allowedOtherCodes: readonly string[]): { group: TaxonomyGroup; options: ThemeOption[] }[] {
  const needles = searchWords(query);
  return TAXONOMY_GROUPS.map((group) => {
    const groupWords = [TAXONOMY_GROUP_WORDS[group], group in QUICK_GROUP_LABELS ? QUICK_GROUP_LABELS[group as keyof typeof QUICK_GROUP_LABELS] : ""].join(" ");
    const matches = (option: ThemeOption) => {
      const words = searchWords(`${option.text} ${option.code} ${groupWords}`);
      return needles.every((needle) => words.some((word) => word.startsWith(needle)));
    };
    const options: ThemeOption[] = [];
    for (const entry of TAXONOMY_V1.filter((candidate) => candidate.group === group)) {
      for (const polarity of POLARITIES) {
        const line = polarity === "positive" ? entry.positiveLine : entry.negativeLine;
        if (line) options.push({ code: entry.code, polarity, text: line });
      }
    }
    if (group === "other") {
      for (const code of allowedOtherCodes) {
        for (const polarity of POLARITIES) options.push({ code, polarity, text: ownLabelText(code) });
      }
    }
    return { group, options: options.filter(matches) };
  }).filter(({ options }) => options.length > 0);
}

/** The words of `text` for searching: lowercase letters and digits, without an -ing, -ed or -s ending. */
function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "")
    .map((word) => word.replace(/(?:ing|ed|es|s)$/, "") || word);
}
