import { Card } from "@/components/ui";
import type { TestGradingSummary } from "@/lib/contracts";
import { formatShare, plural } from "../../_components/ai/format";

/**
 * The founder's grading so far, in sentences: "Graded 23 of 41 chats: 15 good, 6 need work, 2 wrong.
 * Themes you checked: 81% correct, 12% partly, 7% wrong; you added 9 it missed. Interviewer: 18
 * natural, 4 okay, 1 awkward; 6% of its questions were the script's."
 */
export function GradingSummary({ summary }: { summary: TestGradingSummary }) {
  return (
    <Card>
      <p className="text-sm">{gradingSummaryText(summary)}</p>
    </Card>
  );
}

export function gradingSummaryText(summary: TestGradingSummary): string {
  if (summary.chats === 0) return "No chats yet, so nothing to grade.";
  const { verdicts, marks, ratings } = summary;
  const sentences = [
    summary.graded === 0
      ? `Graded 0 of ${plural(summary.chats, "chat")}.`
      : `Graded ${summary.graded} of ${plural(summary.chats, "chat")}: ${verdicts.good} good, ${verdicts.needsWork} ${verdicts.needsWork === 1 ? "needs" : "need"} work, ${verdicts.wrong} wrong.`,
  ];
  const marked = marks.correct + marks.partly + marks.wrong;
  const added = `you added ${summary.missed} it missed`;
  if (marked > 0) {
    sentences.push(
      `Themes you checked: ${formatShare(marks.correct, marked)} correct, ${formatShare(marks.partly, marked)} partly, ${formatShare(marks.wrong, marked)} wrong; ${added}.`,
    );
  } else if (summary.missed > 0) {
    sentences.push(`No themes checked yet; ${added}.`);
  }
  const rated = ratings.natural + ratings.okay + ratings.awkward;
  const scriptShare =
    summary.interviewerQuestions > 0 ? `${formatShare(summary.scriptQuestions, summary.interviewerQuestions)} of its questions were the script's` : null;
  if (rated > 0 || scriptShare) {
    const ratingText = rated > 0 ? `${ratings.natural} natural, ${ratings.okay} okay, ${ratings.awkward} awkward` : null;
    sentences.push(`Interviewer: ${[ratingText, scriptShare].filter(Boolean).join("; ")}.`);
  }
  if (summary.badQuestions > 0) sentences.push(`You marked ${plural(summary.badQuestions, "question")} as bad.`);
  return sentences.join(" ");
}
