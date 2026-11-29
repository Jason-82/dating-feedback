"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Field, Notice, TextArea, TextInput } from "@/components/ui";
import type { TestCaseExpected, TestCaseResponse, TestExpectedTheme } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { isTaxonomyCode } from "@/lib/taxonomy";
import { consoleApi } from "../../../../_components/console-api";
import { errorMessage } from "../../../../_components/format";
import { ThemePicker } from "../../../_components/ai/ThemePicker";
import { ExpectedThemeText } from "../../../answers/[responseId]/save/_components/SaveCaseForm";

const keyOf = (theme: Pick<TestExpectedTheme, "code" | "polarity">) => `${theme.code}|${theme.polarity}`;
const isOwnLabel = (code: string) => code.startsWith("other.") && !isTaxonomyCode(code);

/**
 * A case's title, notes and what it expects. New themes come from the taxonomy; the chat's own
 * other.* labels can only be removed. Saving re-scores nothing stored: new runs use what it expects
 * now. No form element: Enter in the theme picker's search box must never save.
 */
export function ExpectedEditor({
  caseId,
  title: savedTitle,
  notes: savedNotes,
  expected,
}: {
  caseId: string;
  title: string;
  notes: string | null;
  expected: TestCaseExpected;
}) {
  const router = useRouter();
  const [title, setTitle] = useState(savedTitle);
  const [notes, setNotes] = useState(savedNotes ?? "");
  const [items, setItems] = useState<TestExpectedTheme[]>(expected.items);
  const [safetyFlag, setSafetyFlag] = useState(expected.safetyFlag);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function edit(update: () => void) {
    setSaved(false);
    setError(null);
    update();
  }

  function put(theme: TestExpectedTheme, index: number | null) {
    if (items.some((item, i) => i !== index && keyOf(item) === keyOf(theme))) {
      setError("That theme is already in the list.");
      return;
    }
    edit(() => setItems(index === null ? [...items, theme] : items.map((item, i) => (i === index ? theme : item))));
  }

  async function save() {
    setPending(true);
    setError(null);
    try {
      await consoleApi<TestCaseResponse>(`/api/staff/test/cases/${caseId}`, {
        method: "PATCH",
        body: { title: title.trim(), notes: notes.trim() === "" ? null : notes.trim(), expected: { safetyFlag, items: safetyFlag ? [] : items } },
      });
      setSaved(true);
      router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <Field label="Title">
        {({ id, describedBy }) => (
          <TextInput
            id={id}
            aria-describedby={describedBy}
            value={title}
            maxLength={TEST_TOOLS.maxTitleChars}
            onChange={(event) => edit(() => setTitle(event.target.value))}
          />
        )}
      </Field>

      <div className="flex flex-col gap-3">
        <p className="font-medium">What the AI should find</p>
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input type="checkbox" className="size-5" checked={safetyFlag} onChange={(event) => edit(() => setSafetyFlag(event.target.checked))} />
          The AI should flag a safety concern in this chat
        </label>
        {safetyFlag ? <p className="text-sm text-muted">Nothing is kept when the AI flags a safety concern.</p> : null}
        <fieldset disabled={safetyFlag} className="flex flex-col gap-3">
          {items.length === 0 ? <p className="text-sm text-muted">No themes: the AI should find nothing in this chat.</p> : null}
          <ul className="flex flex-col gap-3">
            {items.map((item, index) => (
              <li key={keyOf(item)} className="flex flex-col gap-2 rounded-xl border border-line p-3">
                <ExpectedThemeText theme={item} />
                <div className="flex flex-wrap gap-2">
                  {isOwnLabel(item.code) ? null : (
                    <ThemePicker value={item} onChange={(theme) => put(theme, index)} allowDontCheck title="Change this theme" />
                  )}
                  <Button variant="ghost" onClick={() => edit(() => setItems(items.filter((_, i) => i !== index)))}>
                    Remove
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          {items.length < TEST_TOOLS.maxExpectedItems ? (
            <ThemePicker value={null} onChange={(theme) => put(theme, null)} allowDontCheck label="+ Add a theme" title="Add a theme the AI should find" />
          ) : null}
        </fieldset>
        <p className="text-sm text-muted">Changing this re-scores nothing already run: new runs use it.</p>
      </div>

      <Field label="Notes" hint="For you only; kept encrypted with the case.">
        {({ id, describedBy }) => (
          <TextArea
            id={id}
            aria-describedby={describedBy}
            value={notes}
            maxLength={TEST_TOOLS.maxNotesChars}
            onChange={(event) => edit(() => setNotes(event.target.value))}
          />
        )}
      </Field>

      <Button className="self-start" loading={pending} disabled={title.trim() === ""} onClick={() => void save()}>
        Save changes
      </Button>
      <div aria-live="polite">
        {saved ? <Notice tone="success">Saved.</Notice> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
      </div>
    </div>
  );
}
