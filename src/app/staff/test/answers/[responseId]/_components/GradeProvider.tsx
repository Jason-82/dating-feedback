"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui";
import type { TestExpectedTheme, TestGradeBody, TestGradeMark, TestGradeResponse, TestGradeView, TestThemeCorrection } from "@/lib/contracts";
import type { AnswerVerdict, GradeMark, InterviewerRating } from "@/lib/domain";
import { consoleApi } from "../../../../_components/console-api";
import { errorMessage } from "../../../../_components/format";

/**
 * The founder's grading of one chat, shared by every part of the answer page that grades (the
 * chat's bad-question toggles, the themes, what it missed, the verdict and notes). Every change is
 * saved whole, at once; typing in the notes waits for a second's pause first. One save runs at a
 * time and the next sends whatever changed meanwhile, so the last change always lands. Leaving the
 * page with a change unsaved asks first.
 */

/** The grade as the page edits it: the notes as typed. */
export interface GradeDraft {
  marks: TestGradeMark[];
  missed: TestExpectedTheme[];
  expectedSafetyFlag: boolean | null;
  verdict: AnswerVerdict | null;
  interviewerRating: InterviewerRating | null;
  badQuestions: number[];
  notes: string;
}

/** unsaved: a change waits for the notes' pause before it is sent. */
export type SaveState = { kind: "idle" } | { kind: "unsaved" } | { kind: "saving" } | { kind: "saved" } | { kind: "error"; message: string };

/**
 * The status once something changes: a change that waits for a pause (the notes) isn't saved yet,
 * and says so until its save starts; one sent at once shows "Saving…" as it goes, and a save under
 * way stays "Saving…", since it sends this change too.
 */
export function saveStateAfterChange(current: SaveState, waits: boolean): SaveState {
  return waits && current.kind !== "saving" ? { kind: "unsaved" } : current;
}

/** What the status line says, short of a failed save (which offers to try again). */
export function saveStateText(save: Exclude<SaveState, { kind: "error" }>): string {
  switch (save.kind) {
    case "idle":
      return "Everything you mark here is saved as you go.";
    case "unsaved":
      return "Not saved yet…";
    case "saving":
      return "Saving…";
    case "saved":
      return "Saved";
  }
}

export interface GradeApi {
  draft: GradeDraft;
  /** The chat has ended, so it can be graded. */
  editable: boolean;
  /** Its transcript still exists, so notes can be kept for it. */
  notesAllowed: boolean;
  save: SaveState;
  markOf(themeItemId: string): TestGradeMark | null;
  setMark(themeItemId: string, mark: GradeMark | null): void;
  setCorrection(themeItemId: string, shouldBe: TestThemeCorrection | null): void;
  isMissed(theme: Pick<TestExpectedTheme, "code" | "polarity">): boolean;
  addMissed(theme: TestExpectedTheme): void;
  removeMissed(theme: Pick<TestExpectedTheme, "code" | "polarity">): void;
  setExpectedSafetyFlag(value: boolean | null): void;
  setVerdict(value: AnswerVerdict | null): void;
  setRating(value: InterviewerRating | null): void;
  toggleBadQuestion(index: number): void;
  setNotes(text: string): void;
  retry(): void;
}

const NOTES_PAUSE_MS = 1000;

const GradeContext = createContext<GradeApi | null>(null);

/** The page's grading; only inside a GradeProvider. */
export function useGrade(): GradeApi {
  const grade = useContext(GradeContext);
  if (!grade) throw new Error("useGrade needs a GradeProvider");
  return grade;
}

/** The grading when there is one: a chat shown elsewhere (a saved test case) has none. */
export function useOptionalGrade(): GradeApi | null {
  return useContext(GradeContext);
}

export function GradeProvider({
  responseId,
  initial,
  editable,
  notesAllowed,
  children,
}: {
  responseId: string;
  initial: TestGradeView | null;
  editable: boolean;
  notesAllowed: boolean;
  children: ReactNode;
}) {
  const [draft, setDraft] = useState<GradeDraft>(() => draftOf(initial));
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const latest = useRef(draft);
  const changes = useRef(0);
  const saved = useRef(0);
  const saving = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    // The save under way sends this change too when it ends.
    if (saving.current) return;
    saving.current = true;
    try {
      while (saved.current < changes.current) {
        const sending = changes.current;
        setSave({ kind: "saving" });
        await consoleApi<TestGradeResponse>(`/api/staff/test/answers/${responseId}/grade`, { method: "PUT", body: bodyOf(latest.current, notesAllowed) });
        saved.current = sending;
      }
      setSave({ kind: "saved" });
    } catch (error) {
      setSave({ kind: "error", message: errorMessage(error) });
    } finally {
      saving.current = false;
    }
  }, [responseId, notesAllowed]);

  const change = useCallback(
    (edit: (current: GradeDraft) => GradeDraft, waitMs = 0) => {
      if (!editable) return;
      const next = edit(latest.current);
      latest.current = next;
      setDraft(next);
      changes.current += 1;
      setSave((current) => saveStateAfterChange(current, waitMs > 0));
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), waitMs);
    },
    [editable, flush],
  );

  useEffect(() => {
    function askFirst(event: BeforeUnloadEvent) {
      if (saved.current >= changes.current && !saving.current) return;
      event.preventDefault();
      // Older browsers ask only when this is set.
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", askFirst);
    return () => {
      window.removeEventListener("beforeunload", askFirst);
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const api = useMemo<GradeApi>(() => {
    const sameTheme = (a: Pick<TestExpectedTheme, "code" | "polarity">) => (b: Pick<TestExpectedTheme, "code" | "polarity">) =>
      a.code === b.code && a.polarity === b.polarity;
    const withMark = (current: GradeDraft, themeItemId: string, mark: TestGradeMark | null): GradeDraft => {
      const others = current.marks.filter((existing) => existing.themeItemId !== themeItemId);
      return { ...current, marks: mark ? [...others, mark] : others };
    };
    return {
      draft,
      editable,
      notesAllowed,
      save,
      markOf: (themeItemId) => draft.marks.find((mark) => mark.themeItemId === themeItemId) ?? null,
      setMark: (themeItemId, mark) =>
        change((current) => {
          const existing = current.marks.find((candidate) => candidate.themeItemId === themeItemId);
          // A correct theme needs no correction; partly and wrong keep the one given.
          const shouldBe = mark === "correct" ? null : (existing?.shouldBe ?? null);
          return withMark(current, themeItemId, mark ? { themeItemId, mark, shouldBe } : null);
        }),
      setCorrection: (themeItemId, shouldBe) =>
        change((current) => {
          const existing = current.marks.find((candidate) => candidate.themeItemId === themeItemId);
          return existing ? withMark(current, themeItemId, { ...existing, shouldBe }) : current;
        }),
      isMissed: (theme) => draft.missed.some(sameTheme(theme)),
      addMissed: (theme) =>
        change((current) => (current.missed.some(sameTheme(theme)) ? current : { ...current, missed: [...current.missed, theme] })),
      removeMissed: (theme) => change((current) => ({ ...current, missed: current.missed.filter((candidate) => !sameTheme(theme)(candidate)) })),
      setExpectedSafetyFlag: (value) => change((current) => ({ ...current, expectedSafetyFlag: value })),
      setVerdict: (value) => change((current) => ({ ...current, verdict: value })),
      setRating: (value) => change((current) => ({ ...current, interviewerRating: value })),
      toggleBadQuestion: (index) =>
        change((current) => ({
          ...current,
          badQuestions: current.badQuestions.includes(index)
            ? current.badQuestions.filter((candidate) => candidate !== index)
            : [...current.badQuestions, index].sort((a, b) => a - b),
        })),
      setNotes: (text) => change((current) => ({ ...current, notes: text }), NOTES_PAUSE_MS),
      retry: () => void flush(),
    };
  }, [draft, editable, notesAllowed, save, change, flush]);

  return <GradeContext.Provider value={api}>{children}</GradeContext.Provider>;
}

/**
 * "Not saved yet… / Saving… / Saved / Couldn't save. [Try again]", announced as it changes. A failed
 * save also shows at the foot of the screen, since the mark that failed may be far from here.
 */
export function SaveStatus() {
  const { save, retry, editable } = useGrade();
  if (!editable) return null;
  return (
    <>
      <div aria-live="polite" className="flex min-h-11 flex-wrap items-center gap-3 text-sm">
        {save.kind !== "error" ? <p className="text-muted">{saveStateText(save)}</p> : null}
        {save.kind === "error" ? (
          <>
            <p>
              Couldn&apos;t save. <span className="text-muted">{save.message}</span>
            </p>
            <Button variant="secondary" onClick={retry}>
              Try again
            </Button>
          </>
        ) : null}
      </div>
      {save.kind === "error" ? (
        <div className="fixed inset-x-0 bottom-0 z-10 border-t border-negative bg-negative-soft px-4 py-2 text-sm">
          <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3">
            <p className="font-medium">Couldn&apos;t save your grading.</p>
            <Button variant="secondary" onClick={retry}>
              Try again
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

function draftOf(grade: TestGradeView | null): GradeDraft {
  return {
    marks: grade?.marks ?? [],
    missed: grade?.missed ?? [],
    expectedSafetyFlag: grade?.expectedSafetyFlag ?? null,
    verdict: grade?.verdict ?? null,
    interviewerRating: grade?.interviewerRating ?? null,
    badQuestions: grade?.badQuestions ?? [],
    notes: grade?.notes ?? "",
  };
}

/** What a save sends: the whole grade. Notes only while the chat's transcript exists. */
export function bodyOf(draft: GradeDraft, notesAllowed: boolean): TestGradeBody {
  const notes = draft.notes.trim();
  return {
    marks: draft.marks,
    missed: draft.missed,
    expectedSafetyFlag: draft.expectedSafetyFlag,
    verdict: draft.verdict,
    interviewerRating: draft.interviewerRating,
    badQuestions: draft.badQuestions,
    notes: notesAllowed && notes !== "" ? notes : null,
  };
}
