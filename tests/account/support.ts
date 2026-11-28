import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { addDays } from "@/server/clock";
import { hashToken, randomToken } from "@/server/crypto/tokens";
import { rowsOf } from "@/server/db/client";
import {
  allTimeViews,
  authMagicLinks,
  authSessions,
  jobs,
  moderationActions,
  moderationFlags,
  reports,
  requesterEvents,
  responses,
  safetyReports,
  staffAccessLog,
  userIdentities,
} from "@/server/db/schema";
import type { ReportContent } from "@/lib/contracts";
import { makeDate, makeRequest, makeResponderSession, makeResponse, makeUser } from "../helpers/fixtures";
import { makeInterview, makeItem, PARAPHRASE_TEXT, TRANSCRIPT_TEXT } from "../retention/support";

/**
 * One requester with a row in every table that can hold something of theirs: sign-in plumbing, the
 * date log and links, responder devices, a pooled response with an interview and theme items, a
 * second device's shadow response, a link of a deleted date, a released report and the all-time view,
 * the event log, moderation records, a safety report, staff access-log entries and queued jobs.
 */
export interface SeededAccount {
  userId: string;
  email: string;
  label: string;
  /** Every id of a row that belongs to the account (and so must go with it). */
  ownIds: string[];
  dateIds: string[];
  requestIds: string[];
  responseIds: string[];
  interviewId: string;
  itemIds: string[];
  responderSessionIds: string[];
  reportId: string;
  safetyReportId: string;
  /** Token hashes and raw link tokens: never exported. */
  tokens: string[];
  /** Responder and moderation text: never exported. */
  secrets: string[];
}

export const SAFETY_DETAILS = "He kept texting after I said stop";

export function reportContent(period: string, extra: Record<string, unknown> = {}): ReportContent & Record<string, unknown> {
  return {
    version: 1,
    period,
    nResponses: 3,
    sections: {
      works: [
        { code: "positive.easy_to_talk_to", polarity: "positive", kind: "fixable", line: "Easy to talk to", stage: null, stageLabel: null, count: 2, of: 3 },
      ],
      workOn: [],
      fit: [],
      other: [],
    },
    interestChanged: [{ stage: "during", label: "during the date", count: 2 }],
    notShown: { total: 1, fixable: 1, fit: 0 },
    ...extra,
  };
}

export async function seedAccount(ctx: AppContext, staffId: string, spec: { email?: string; label?: string } = {}): Promise<SeededAccount> {
  const now = ctx.clock.now();
  const user = await makeUser(ctx, { email: spec.email });
  const label = spec.label ?? `Sam ${randomUUID().slice(0, 4)}`;
  const own: string[] = [user.id];
  const tokens: string[] = [];

  const identityId = randomUUID();
  await ctx.db.insert(userIdentities).values({ id: identityId, userId: user.id, provider: "google", subject: `sub-${randomUUID()}`, createdAt: now });
  const sessionToken = randomToken();
  const authSessionId = randomUUID();
  await ctx.db.insert(authSessions).values({ id: authSessionId, tokenHash: hashToken(sessionToken), userId: user.id, createdAt: now, expiresAt: addDays(now, 30) });
  const magicLinkIds = [randomUUID(), randomUUID()];
  for (const [index, id] of magicLinkIds.entries()) {
    const token = randomToken();
    await ctx.db.insert(authMagicLinks).values({
      id,
      tokenHash: hashToken(token),
      // A stored address in other case must still be found.
      email: index === 0 ? user.email : user.email.toUpperCase(),
      purpose: "requester",
      expiresAt: addDays(now, 1),
      usedAt: index === 0 ? now : null,
      createdAt: now,
    });
    tokens.push(token, hashToken(token));
  }
  own.push(identityId, authSessionId, ...magicLinkIds);
  tokens.push(sessionToken, hashToken(sessionToken));

  // Date with a link, answered on two devices.
  const answeredDate = await makeDate(ctx, user.id, { label, outcome: "no" });
  const answeredLink = await makeRequest(ctx, answeredDate);
  const pooledDevice = await makeResponderSession(ctx, answeredLink.id);
  const pooled = await makeResponse(ctx, answeredLink, { items: [{ code: "positive.fun", polarity: "positive" }] });
  await ctx.db.execute(sql`update ${responses} set responder_session_id = ${pooledDevice.id} where id = ${pooled.id}`);
  const interview = await makeInterview(ctx, { id: pooled.id, requestId: answeredLink.id }, { startedAt: now, endedAt: now });
  const interviewItem = await makeItem(ctx, pooled.id, { interviewId: interview.id, paraphrasePurgeAfter: addDays(now, 90) });
  const shadowDevice = await makeResponderSession(ctx, answeredLink.id);
  const shadowId = randomUUID();
  await ctx.db.insert(responses).values({
    id: shadowId,
    requestId: answeredLink.id,
    userId: user.id,
    responderSessionId: shadowDevice.id,
    isShadow: true,
    createdAt: now,
    quickSubmittedAt: now,
  });
  tokens.push(answeredLink.token, answeredLink.tokenHash, pooledDevice.resumeToken, pooledDevice.resumeTokenHash);
  tokens.push(shadowDevice.resumeToken, shadowDevice.resumeTokenHash);

  // A date still waiting, with no link, and a reminder job queued for it.
  const waitingDate = await makeDate(ctx, user.id, { label: `${label} (2)`, dateOfDate: "2026-10-31", outcome: "waiting", askedOn: "2026-11-01" });

  // The link of a date the requester deleted: detached, withdrawn, its response still pooled.
  const deletedDate = await makeDate(ctx, user.id, { label: `${label} (deleted)` });
  const withdrawnLink = await makeRequest(ctx, deletedDate, { status: "withdrawn" });
  await ctx.db.execute(sql`update requests set date_id = null where id = ${withdrawnLink.id}`);
  await ctx.db.execute(sql`delete from dates where id = ${deletedDate.id}`);
  const withdrawnResponse = await makeResponse(ctx, withdrawnLink, { items: [{ code: "conversation.work_talk", polarity: "negative" }] });
  tokens.push(withdrawnLink.token, withdrawnLink.tokenHash);

  const itemRows = rowsOf<{ id: string }>(
    await ctx.db.execute(sql`select t.id from theme_items t join responses r on r.id = t.response_id where r.user_id = ${user.id}`),
  );

  // Released report and all-time view.
  const reportId = randomUUID();
  await ctx.db.insert(reports).values({ id: reportId, userId: user.id, period: "2026-11", nResponses: 3, content: reportContent("2026-11"), releasedAt: now, rating: 4, newInfo: true, feedbackAt: now });
  await ctx.db.insert(allTimeViews).values({ userId: user.id, nResponses: 3, content: reportContent("all-time"), updatedAt: now });
  await ctx.db.execute(sql`update ${responses} set report_id = ${reportId} where id = ${pooled.id}`);

  // Event log and moderation records.
  const eventIds = [randomUUID(), randomUUID(), randomUUID()];
  for (const [index, kind] of (["link_created", "link_stopped", "fast_answer"] as const).entries()) {
    await ctx.db.insert(requesterEvents).values({ id: eventIds[index]!, userId: user.id, kind, createdAt: now });
  }
  const flagId = randomUUID();
  await ctx.db.insert(moderationFlags).values({ id: flagId, userId: user.id, reason: "safety_report", createdAt: now });
  const actionId = randomUUID();
  await ctx.db.insert(moderationActions).values({ id: actionId, userId: user.id, action: "warn", reason: "Pattern of stops", staffId, createdAt: now });

  // A safety report about the requester, filed through the answered link.
  const safetyReportId = randomUUID();
  await ctx.db.insert(safetyReports).values({
    id: safetyReportId,
    requestId: answeredLink.id,
    userId: user.id,
    source: "form",
    category: "stalking_or_unwanted_contact",
    detailsEnc: ctx.crypto.encrypt(SAFETY_DETAILS, { table: "safety_reports", column: "details", id: safetyReportId }),
    status: "open",
    createdAt: now,
    contentPurgeAfter: addDays(now, 90),
  });

  // Staff reads: of the account, its transcript, one of its theme items, and the safety report.
  const accessIds = [randomUUID(), randomUUID(), randomUUID()];
  const objects = [
    ["user", user.id],
    ["interview_transcript", interview.id],
    ["taxonomy_other", interviewItem.id],
  ] as const;
  for (const [index, [objectType, objectId]] of objects.entries()) {
    await ctx.db.insert(staffAccessLog).values({ id: accessIds[index]!, staffId, objectType, objectId, reason: "Reviewing a flag", createdAt: now });
  }
  await ctx.db.insert(staffAccessLog).values({
    id: randomUUID(),
    staffId,
    objectType: "safety_report",
    objectId: safetyReportId,
    reason: "Safety review",
    createdAt: now,
  });

  // Jobs naming the account or its rows, queued and finished.
  const jobIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const jobSpecs = [
    ["send_moderation_notice", { userId: user.id, action: "warn" }, "queued", null],
    ["send_no_reply_reminder", { dateId: waitingDate.id }, "queued", `reminder:${waitingDate.id}`],
    ["send_report_ready", { reportId }, "done", `report-ready:${reportId}`],
    ["extract_interview", { interviewId: interview.id }, "done", null],
  ] as const;
  for (const [index, [kind, payload, status, dedupeKey]] of jobSpecs.entries()) {
    await ctx.db.insert(jobs).values({
      id: jobIds[index]!,
      kind,
      payload,
      runAt: now,
      status,
      attempts: status === "done" ? 1 : 0,
      dedupeKey,
      createdAt: now,
      finishedAt: status === "done" ? now : null,
    });
  }

  const dateIds = [answeredDate.id, waitingDate.id, deletedDate.id];
  const requestIds = [answeredLink.id, withdrawnLink.id];
  const responseIds = [pooled.id, shadowId, withdrawnResponse.id];
  const responderSessionIds = [pooledDevice.id, shadowDevice.id];
  const itemIds = itemRows.map((row) => row.id);
  own.push(...dateIds, ...requestIds, ...responseIds, interview.id, ...itemIds, ...responderSessionIds, reportId);
  own.push(...eventIds, flagId, actionId, ...accessIds, ...jobIds);

  return {
    userId: user.id,
    email: user.email,
    label,
    ownIds: own,
    dateIds,
    requestIds,
    responseIds,
    interviewId: interview.id,
    itemIds,
    responderSessionIds,
    reportId,
    safetyReportId,
    tokens,
    secrets: [TRANSCRIPT_TEXT, PARAPHRASE_TEXT, SAFETY_DETAILS, "Pattern of stops", "Reviewing a flag"],
  };
}

/** Every row of every table in the public schema, as JSON text, with its table name. */
export async function allRows(ctx: AppContext): Promise<{ table: string; row: string }[]> {
  const tables = rowsOf<{ tablename: string }>(
    await ctx.db.execute(sql`select tablename from pg_tables where schemaname = 'public' order by tablename`),
  );
  const out: { table: string; row: string }[] = [];
  for (const { tablename } of tables) {
    const rows = rowsOf<{ row: string }>(await ctx.db.execute(sql.raw(`select row_to_json(t)::text as row from "${tablename}" t`)));
    for (const { row } of rows) out.push({ table: tablename, row });
  }
  return out;
}

