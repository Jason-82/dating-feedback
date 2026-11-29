"use client";

import { Fragment, useId, useMemo, useState } from "react";
import { Button, Notice, ToggleChip, cx } from "@/components/ui";
import { QUICK_QUESTIONS, QUICK_SAFETY_NUDGE } from "@/lib/copy";
import { QUICK_WHEN_OPTIONS, type QuickWhen, type ResponderContext } from "@/lib/domain";
import { Frame, SafetyHeaderLink, ScreenHeading, useFlow } from "./flow";
import {
  asksWhen,
  didntWorkGroups,
  directPicks,
  MAX_DIDNT_WORK,
  MAX_WORKED,
  showsSafetyNudge,
  stepCount,
  togglePick,
  workedOptions,
  type QuickGroup,
  type QuickGroupKey,
  type QuickOption,
} from "./quick-options";
import type { ResponderTransport } from "./transport";

type Step = "worked" | "didntWork" | "when";

const NOTHING_PICKED = "Pick at least one option to send.";

/**
 * The quick option (spec: Responder: quick option): one question per screen with Skip and Next
 * pinned at the bottom, each step sized to fit a 375 x 667 screen without scrolling, except a
 * "didn't work" group the responder opens. Nothing is sent until the last step.
 */
export function QuickFlow({
  context,
  transport,
  onSent,
  onBack,
  onFailure,
}: {
  context: ResponderContext;
  transport: ResponderTransport;
  onSent: () => void;
  onBack: () => void;
  onFailure: (error: unknown) => string | null;
}) {
  const [step, setStep] = useState<Step>("worked");
  const [worked, setWorked] = useState<string[]>([]);
  const [didntWork, setDidntWork] = useState<string[]>([]);
  const [when, setWhen] = useState<QuickWhen | null>(null);
  const [openGroup, setOpenGroup] = useState<QuickGroupKey | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const total = stepCount(context, step === "worked", didntWork);
  const number = step === "worked" ? 1 : step === "didntWork" ? 2 : 3;
  const isLast = step === "when" || (step === "didntWork" && !asksWhen(context, didntWork));

  function goTo(next: Step) {
    setStep(next);
    setError(null);
    window.scrollTo(0, 0);
  }

  async function send(answers: { worked: string[]; didntWork: string[]; when: QuickWhen | null }) {
    if (answers.worked.length + answers.didntWork.length === 0) {
      setError(NOTHING_PICKED);
      return;
    }
    setSending(true);
    setError(null);
    try {
      await transport.sendQuick({ ...answers, when: asksWhen(context, answers.didntWork) ? answers.when : null });
      onSent();
    } catch (failure) {
      setError(onFailure(failure));
      setSending(false);
    }
  }

  function advance(answers = { worked, didntWork, when }) {
    if (step === "worked") return goTo("didntWork");
    if (step === "didntWork" && asksWhen(context, answers.didntWork)) return goTo("when");
    void send(answers);
  }

  function skip() {
    if (step === "worked") {
      setWorked([]);
      return goTo("didntWork");
    }
    if (step === "didntWork") {
      // Skipping here sends: with nothing picked on step 1 there would be nothing to send, so the
      // picks on this step stay as they are rather than being cleared for nothing.
      if (worked.length === 0) return setError(NOTHING_PICKED);
      setDidntWork([]);
      setOpenGroup(null);
      return void send({ worked, didntWork: [], when: null });
    }
    setWhen(null);
    void send({ worked, didntWork, when: null });
  }

  function back() {
    if (step === "worked") return onBack();
    goTo(step === "when" ? "didntWork" : "worked");
  }

  const answered = step === "worked" ? worked.length > 0 : step === "didntWork" ? didntWork.length > 0 : when !== null;
  const canGoOn = answered || (isLast && worked.length + didntWork.length > 0);

  return (
    <Frame
      header={
        <>
          <button type="button" onClick={back} className="-ml-2 min-h-11 rounded-lg px-2 text-sm text-muted hover:text-foreground">
            ← Back
          </button>
          <span className="text-sm text-muted">
            <span className="sr-only">Question </span>
            {number} of {total}
          </span>
          <SafetyHeaderLink />
        </>
      }
      footer={
        <>
          {error ? (
            <Notice tone="error" className="mb-3">
              {error}
            </Notice>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <Button variant="secondary" size="lg" disabled={sending} onClick={skip}>
              Skip
            </Button>
            <Button size="lg" loading={sending} disabled={!canGoOn} onClick={() => advance()}>
              {isLast ? "Send" : "Next"}
            </Button>
          </div>
        </>
      }
    >
      {step === "worked" ? (
        <WorkedStep worked={worked} didntWork={didntWork} onChange={setWorked} />
      ) : step === "didntWork" ? (
        <DidntWorkStep
          context={context}
          worked={worked}
          didntWork={didntWork}
          openGroup={openGroup}
          onOpenGroup={setOpenGroup}
          onChange={setDidntWork}
        />
      ) : (
        <WhenStep when={when} onChange={setWhen} />
      )}
    </Frame>
  );
}

function PickCount({ count, max }: { count: number; max: number }) {
  return (
    <p className="mt-1 text-sm text-muted" aria-live="polite">
      {count === 0 ? `Pick up to ${max}, or skip.` : `${count} of ${max} picked`}
    </p>
  );
}

function WorkedStep({ worked, didntWork, onChange }: { worked: string[]; didntWork: string[]; onChange: (next: string[]) => void }) {
  // The same code can't be both something that worked and something that didn't.
  const options = useMemo(() => workedOptions().filter((option) => !didntWork.includes(option.code)), [didntWork]);
  const full = worked.length >= MAX_WORKED;
  return (
    <>
      <ScreenHeading size="step" className="mt-2">
        {QUICK_QUESTIONS.worked}
      </ScreenHeading>
      <PickCount count={worked.length} max={MAX_WORKED} />
      <div className="mt-3 flex flex-wrap gap-1.5">
        {options.map((option) => (
          <ToggleChip
            key={option.code}
            selected={worked.includes(option.code)}
            disabled={full}
            onToggle={() => onChange(togglePick(worked, option.code, MAX_WORKED))}
          >
            {option.label}
          </ToggleChip>
        ))}
      </div>
    </>
  );
}

function DidntWorkStep({
  context,
  worked,
  didntWork,
  openGroup,
  onOpenGroup,
  onChange,
}: {
  context: ResponderContext;
  worked: string[];
  didntWork: string[];
  openGroup: QuickGroupKey | null;
  onOpenGroup: (key: QuickGroupKey | null) => void;
  onChange: (next: string[]) => void;
}) {
  const { openSafety } = useFlow();
  const groups = useMemo(
    () => didntWorkGroups(context).map((group) => ({ ...group, options: group.options.filter((option) => !worked.includes(option.code)) })),
    [context, worked],
  );
  const full = didntWork.length >= MAX_DIDNT_WORK;
  const toggle = (code: string) => onChange(togglePick(didntWork, code, MAX_DIDNT_WORK));
  const rows: QuickGroup[][] = [];
  for (let i = 0; i < groups.length; i += 2) rows.push(groups.slice(i, i + 2));

  return (
    <>
      <ScreenHeading size="step" className="mt-2">
        {QUICK_QUESTIONS.didntWork}
      </ScreenHeading>
      <PickCount count={didntWork.length} max={MAX_DIDNT_WORK} />
      <div aria-live="polite">
        {openSafety && showsSafetyNudge(didntWork) ? (
          <button
            type="button"
            onClick={openSafety}
            className="mt-2 w-full rounded-xl bg-warning-soft px-3 py-2 text-left text-sm underline underline-offset-4"
          >
            {QUICK_SAFETY_NUDGE}
          </button>
        ) : null}
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2">
        {rows.map((row) => {
          // An open group's lines appear right under its row, across both columns.
          const open = row.find((group) => group.key === openGroup);
          return (
            <Fragment key={row.map((group) => group.key).join("+")}>
              {row.map((group) => (
                <GroupTile
                  key={group.key}
                  group={group}
                  picked={group.options.filter((option) => didntWork.includes(option.code)).length}
                  open={group.key === openGroup}
                  onToggle={() => onOpenGroup(group.key === openGroup ? null : group.key)}
                />
              ))}
              {open ? <GroupPanel group={open} picks={didntWork} full={full} onToggle={toggle} /> : null}
            </Fragment>
          );
        })}
        {directPicks().map((option) => (
          <PickTile key={option.code} option={option} selected={didntWork.includes(option.code)} full={full} onToggle={toggle} />
        ))}
      </div>
    </>
  );
}

function panelId(key: QuickGroupKey): string {
  return `quick-group-${key}`;
}

function GroupTile({ group, picked, open, onToggle }: { group: QuickGroup; picked: number; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={panelId(group.key)}
      onClick={onToggle}
      className={cx(
        "flex min-h-12 items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-left text-sm transition-colors",
        picked > 0 ? "border-accent bg-accent-soft" : "border-line bg-surface hover:bg-surface-2",
        open && "border-accent",
      )}
    >
      <span>
        <span className="block font-medium">{group.label}</span>
        {picked > 0 ? <span className="block text-xs text-muted">{picked} picked</span> : null}
      </span>
      <svg
        aria-hidden
        viewBox="0 0 20 20"
        className={cx("size-4 shrink-0 text-muted transition-transform", open && "rotate-180")}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      >
        <path d="M5 8l5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

function GroupPanel({
  group,
  picks,
  full,
  onToggle,
}: {
  group: QuickGroup;
  picks: string[];
  full: boolean;
  onToggle: (code: string) => void;
}) {
  return (
    <div id={panelId(group.key)} role="group" aria-label={group.label} className="col-span-2 flex flex-wrap gap-2 rounded-xl bg-surface-2 p-3">
      {group.options.map((option) => (
        <ToggleChip key={option.code} selected={picks.includes(option.code)} disabled={full} onToggle={() => onToggle(option.code)}>
          {option.label}
        </ToggleChip>
      ))}
    </div>
  );
}

function PickTile({ option, selected, full, onToggle }: { option: QuickOption; selected: boolean; full: boolean; onToggle: (code: string) => void }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={full && !selected}
      onClick={() => onToggle(option.code)}
      className={cx(
        "col-span-2 flex min-h-12 items-center gap-3 rounded-xl border px-3 py-1.5 text-left text-sm transition-colors disabled:opacity-40",
        selected ? "border-accent bg-accent text-accent-foreground" : "border-line bg-surface hover:bg-surface-2",
      )}
    >
      <span
        aria-hidden
        className={cx(
          "flex size-5 shrink-0 items-center justify-center rounded-full border",
          selected ? "border-accent-foreground" : "border-line",
        )}
      >
        {selected ? (
          <svg viewBox="0 0 20 20" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M5 10.5l3 3 7-7" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : null}
      </span>
      <span className="font-medium">{option.label}</span>
    </button>
  );
}

function WhenStep({ when, onChange }: { when: QuickWhen | null; onChange: (next: QuickWhen) => void }) {
  const id = useId();
  return (
    <>
      <ScreenHeading id={`${id}-question`} size="step" className="mt-2">
        {QUICK_QUESTIONS.when}
      </ScreenHeading>
      <p className="mt-1 text-sm text-muted">Pick one, or skip.</p>
      <div role="radiogroup" aria-labelledby={`${id}-question`} className="mt-4 grid gap-2">
        {QUICK_WHEN_OPTIONS.map((option) => (
          <label
            key={option.value}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 text-sm has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
          >
            <input
              type="radio"
              name={`${id}-when`}
              value={option.value}
              checked={when === option.value}
              onChange={() => onChange(option.value)}
              className="size-4 shrink-0 accent-accent"
            />
            {option.label}
          </label>
        ))}
      </div>
    </>
  );
}
