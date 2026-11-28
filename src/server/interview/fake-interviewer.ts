import { registerDefaultFakeHandler, type FakeHandler } from "../llm/fake";
import { isVagueAnswer } from "./answers";
import { lastResponderText, readInterviewStateBlock, readSubjectFromSystemPrompt, type InterviewerReply } from "./prompt";
import { LAST_TOPIC, fixedQuestion, nextTopic, scriptFollowUp } from "./script";

/**
 * A scripted interviewer, so `npm run dev` runs a realistic chat without an API key. It reads only
 * what the real model would see (the system prompt, the <interview_state> block, the transcript)
 * and behaves like a careful interviewer: one neutral follow-up on a vague answer when the server
 * allows one, otherwise the next topic's script question, and the end after topic 7. It never sets
 * a flag: in development the keyword screen is what catches safety disclosures.
 */
export const fakeInterviewerHandler: FakeHandler = (request) => {
  const user = request.messages.at(-1)?.content ?? "";
  const state = readInterviewStateBlock(user);
  const subject = readSubjectFromSystemPrompt(request.system);
  if (!state || !subject) {
    return { ok: false, reason: "provider_error", latencyMs: 0, detail: "fake_interviewer_unreadable_prompt" };
  }

  const answer = lastResponderText(user) ?? "";
  // A careful interviewer follows up at most once per topic, even where the server would allow two.
  if (state.followUpAllowed && state.followUpsOnTopic === 0 && isVagueAnswer(answer)) {
    const followUp = scriptFollowUp(state.topic, subject);
    if (followUp) return reply({ message: followUp, topic: state.topic, is_probe: true });
  }
  const next = nextTopic(state.topic);
  if (next === null) return reply({ message: "Thanks, that covers everything.", topic: LAST_TOPIC, end: true });
  return reply({ message: fixedQuestion(next, subject), topic: next });
};

function reply(fields: Pick<InterviewerReply, "message" | "topic"> & Partial<InterviewerReply>): string {
  const body: InterviewerReply = {
    is_probe: false,
    end: false,
    safety_flag: false,
    self_harm_flag: false,
    minor_flag: false,
    ...fields,
  };
  return JSON.stringify(body);
}

registerDefaultFakeHandler("interview_turn", fakeInterviewerHandler);
