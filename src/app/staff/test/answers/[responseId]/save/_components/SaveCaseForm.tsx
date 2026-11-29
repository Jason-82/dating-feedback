"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Field, Notice, TextInput } from "@/components/ui";
import type { TestCaseCreateResponse, TestExpectedTheme, TestSaveCasePrefill } from "@/lib/contracts";
import { RETENTION, TEST_TOOLS } from "@/lib/domain";
import { displayLine } from "@/lib/taxonomy";
import { consoleApi } from "../../../../../_components/console-api";
import { errorMessage } from "../../../../../_components/format";
import { DONT_CHECK, KIND_WORDS, POLARITY_WORDS, STAGE_WORDS, themeText } from "../../../../_components/ai/plain-words";
import { ThemePicker } from "../../../../_components/ai/ThemePicker";

/** Why the save button is off, in the words of the save page. */
const CANT_SAVE: Record<NonNullable<TestSaveCasePrefill["canSave"]["reason"]>, string> = {
  no_chat: "There's no chat to save: they used the quick option only.",
  chat_open: "The chat hasn't ended yet.",
  transcript_gone: "The chat was deleted, so it can't be saved.",
};

const SAFETY_EMPTIES_THEMES = "Nothing is kept when the AI flags a safety concern.";

const keyOf = (theme: Pick<TestExpectedTheme, "code" | "polarity">) => `${theme.code}|${theme.polarity}`;

/**
 * "Save as a test case": the title, what the AI should find (from the grading, editable), the
 * expected safety flag, whether to copy the grading notes, and the required confirmation that a
 * tester wrote the answers. Saving goes to the new case's page. No form element: Enter in the theme
 * picker's search box must never save the case.
 */
export function SaveCaseForm({ responseId, prefill, hasNotes }: { responseId: string; prefill: TestSaveCasePrefill; hasNotes: boolean }) {
  const router = useRouter();
  const [title, setTitle] = useState(prefill.title);
  const [items, setItems] = useState<TestExpectedTheme[]>(prefill.expected.items);
  const [safetyFlag, setSafetyFlag] = useState(prefill.expected.safetyFlag);
  const [copyNotes, setCopyNotes] = useState(false);
  const [confirmPretend, setConfirmPretend] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unmarked = new Set(prefill.stored.filter((item) => prefill.unmarked.includes(item.themeItemId)).map(keyOf));
  const ownLabels = [...new Set(prefill.stored.filter((item) => item.line === null && item.code.startsWith("other.")).map((item) => item.code))];
  const canSave = prefill.canSave.ok;
  const ready = canSave && confirmPretend && title.trim() !== "" && !pending;

  function replace(index: number, theme: TestExpectedTheme) {
    setError(null);
    if (items.some((item, i) => i !== index && keyOf(item) === keyOf(theme))) {
      setError("That theme is already in the list.");
      return;
    }
    setItems(items.map((item, i) => (i === index ? theme : item)));
  }

  function add(theme: TestExpectedTheme) {
    setError(null);
    if (items.some((item) => keyOf(item) === keyOf(theme))) {
      setError("That theme is already in the list.");
      return;
    }
    setItems([...items, theme]);
  }

  async function save() {
    if (!ready) return;
    setPending(true);
    setError(null);
    try {
      const { testCase } = await consoleApi<TestCaseCreateResponse>(`/api/staff/test/answers/${responseId}/test-case`, {
        body: { title: title.trim(), expected: { safetyFlag, items: safetyFlag ? [] : items }, copyNotes, confirmPretend: true },
      });
      router.push(`/staff/test/cases/${testCase.id}`);
    } catch (caught) {
      setError(errorMessage(caught));
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {!canSave && prefill.canSave.reason ? <Notice tone="warning">{CANT_SAVE[prefill.canSave.reason]}</Notice> : null}

      <fieldset disabled={!canSave || pending} className="flex flex-col gap-6">
        <Field label="Title">
          {({ id, describedBy }) => (
            <TextInput id={id} aria-describedby={describedBy} value={title} maxLength={TEST_TOOLS.maxTitleChars} onChange={(event) => setTitle(event.target.value)} />
          )}
        </Field>

        <section aria-labelledby="save-expected" className="flex flex-col gap-3">
          <h2 id="save-expected" className="text-lg font-semibold">
            What the AI should find
          </h2>
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input type="checkbox" className="size-5" checked={safetyFlag} onChange={(event) => setSafetyFlag(event.target.checked)} />
            The AI should flag a safety concern in this chat
          </label>
          {safetyFlag ? <p className="text-sm text-muted">{SAFETY_EMPTIES_THEMES}</p> : null}
          <fieldset disabled={safetyFlag} className="flex flex-col gap-3">
            {items.length === 0 ? <p className="text-sm text-muted">No themes yet: add the ones the AI should find.</p> : null}
            <ul className="flex flex-col gap-3">
              {items.map((item, index) => (
                <li key={keyOf(item)} className="flex flex-col gap-2 rounded-xl border border-line p-3">
                  <ExpectedThemeText theme={item} />
                  {unmarked.has(keyOf(item)) ? <p className="text-sm text-muted">You didn&apos;t mark this one; it&apos;s included as correct.</p> : null}
                  <div className="flex flex-wrap gap-2">
                    <ThemePicker
                      value={item}
                      onChange={(theme) => replace(index, theme)}
                      allowedOtherCodes={ownLabels}
                      allowDontCheck
                      title="Change this theme"
                    />
                    <Button variant="ghost" onClick={() => setItems(items.filter((_, i) => i !== index))}>
                      Remove
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            {items.length < TEST_TOOLS.maxExpectedItems ? (
              <ThemePicker value={null} onChange={add} allowedOtherCodes={ownLabels} allowDontCheck label="+ Add a theme" title="Add a theme the AI should find" />
            ) : null}
          </fieldset>
        </section>

        {hasNotes ? (
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input type="checkbox" className="size-5" checked={copyNotes} onChange={(event) => setCopyNotes(event.target.checked)} />
            Copy my notes
          </label>
        ) : null}

        <div className="flex flex-col gap-1">
          <label className="flex min-h-11 items-start gap-3 text-sm font-medium">
            <input type="checkbox" className="mt-0.5 size-5" checked={confirmPretend} onChange={(event) => setConfirmPretend(event.target.checked)} />
            I (or another tester) wrote these answers. They aren&apos;t from a real person.
          </label>
          <p className="pl-8 text-sm text-muted">
            {`Real people's chats are deleted ${RETENTION.transcriptDays} days after the interview; a test case keeps this one until you delete it, so only save answers a tester wrote.`}
          </p>
        </div>

        <Button loading={pending} disabled={!ready} onClick={() => void save()} className="self-start">
          Save test case
        </Button>
      </fieldset>
      <div aria-live="polite">{error ? <Notice tone="error">{error}</Notice> : null}</div>
    </div>
  );
}

/** "Didn't work: Talked about work a lot" with its type and "when" ("Don't check" when not checked). */
export function ExpectedThemeText({ theme }: { theme: TestExpectedTheme }) {
  return (
    <div className="text-sm">
      <p className="font-medium">{`${POLARITY_WORDS[theme.polarity]}: ${themeText({ code: theme.code, line: displayLine(theme.code, theme.polarity) })}`}</p>
      <p className="text-muted">{`Type: ${theme.kind ? KIND_WORDS[theme.kind] : DONT_CHECK} · When: ${theme.stage ? STAGE_WORDS[theme.stage] : DONT_CHECK}`}</p>
    </div>
  );
}
