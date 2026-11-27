import { randomUUID } from "node:crypto";
import type { AppContext } from "@/server/context";
import { hashToken, LINK_TOKEN_BYTES, randomToken } from "@/server/crypto/tokens";
import { addDays } from "@/server/clock";
import {
  dates,
  interviews,
  requests,
  responderSessions,
  responses,
  staffUsers,
  themeItems,
  users,
} from "@/server/db/schema";
import type { DateOutcome, Kind, MetVia, Polarity, Pronoun, ResponderContext, Stage, TemplateId } from "@/lib/domain";
import { kindForCode } from "@/lib/taxonomy";

/**
 * Direct-insert fixtures for tests. They bypass services on purpose, so a test of one module can
 * set up state without depending on another module's code. Times default to ctx.clock.now().
 */

export async function makeUser(
  ctx: AppContext,
  overrides: Partial<{
    id: string;
    email: string;
    firstName: string | null;
    pronoun: Pronoun | null;
    status: "active" | "suspended" | "banned";
    onboarded: boolean;
    createdAt: Date;
  }> = {},
) {
  const id = overrides.id ?? randomUUID();
  const now = overrides.createdAt ?? ctx.clock.now();
  const onboarded = overrides.onboarded ?? true;
  const row = {
    id,
    email: overrides.email ?? `user-${id.slice(0, 8)}@example.com`,
    authProvider: "email" as const,
    firstName: overrides.firstName === undefined ? (onboarded ? "Alex" : null) : overrides.firstName,
    pronoun: overrides.pronoun === undefined ? (onboarded ? ("they" as const) : null) : overrides.pronoun,
    status: overrides.status ?? "active",
    ageConfirmedAt: onboarded ? now : null,
    onboardedAt: onboarded ? now : null,
    createdAt: now,
  };
  await ctx.db.insert(users).values(row);
  return row;
}

export async function makeStaff(ctx: AppContext, overrides: Partial<{ email: string; role: "moderator" | "admin" }> = {}) {
  const row = {
    id: randomUUID(),
    email: overrides.email ?? `staff-${randomUUID().slice(0, 8)}@example.com`,
    role: overrides.role ?? "moderator",
    createdAt: ctx.clock.now(),
  };
  await ctx.db.insert(staffUsers).values(row);
  return row;
}

export async function makeDate(
  ctx: AppContext,
  userId: string,
  overrides: Partial<{
    id: string;
    label: string;
    dateOfDate: string;
    metVia: MetVia;
    outcome: DateOutcome | null;
    askedOn: string | null;
    createdAt: Date;
  }> = {},
) {
  const id = overrides.id ?? randomUUID();
  const now = overrides.createdAt ?? ctx.clock.now();
  const outcome = overrides.outcome === undefined ? "no" : overrides.outcome;
  const label = overrides.label ?? "Sam, Nov 1";
  const row = {
    id,
    userId,
    labelEnc: ctx.crypto.encrypt(label, { table: "dates", column: "label", id }),
    dateOfDate: overrides.dateOfDate ?? now.toISOString().slice(0, 10),
    metVia: overrides.metVia ?? "app",
    outcome,
    askedOn: overrides.askedOn === undefined ? (outcome === "waiting" ? now.toISOString().slice(0, 10) : null) : overrides.askedOn,
    outcomeAt: outcome ? now : null,
    createdAt: now,
  };
  await ctx.db.insert(dates).values(row);
  return { ...row, label };
}

/** Inserts a feedback link and returns the raw token (only the hash is stored). */
export async function makeRequest(
  ctx: AppContext,
  date: { id: string; userId: string },
  overrides: Partial<{
    templateId: TemplateId;
    createdAt: Date;
    status: "live" | "expired" | "stopped" | "wrong_person" | "withdrawn";
    context: ResponderContext;
  }> = {},
) {
  const id = randomUUID();
  const token = randomToken(LINK_TOKEN_BYTES);
  const createdAt = overrides.createdAt ?? ctx.clock.now();
  const row = {
    id,
    dateId: date.id,
    userId: date.userId,
    templateId: overrides.templateId ?? "after_no",
    context: overrides.context ?? "single_date",
    tokenHash: hashToken(token),
    createdAt,
    expiresAt: addDays(createdAt, 7),
    status: overrides.status ?? "live",
  };
  await ctx.db.insert(requests).values(row);
  return { ...row, token };
}

export async function makeResponderSession(ctx: AppContext, requestId: string) {
  const resumeToken = randomToken();
  const row = {
    id: randomUUID(),
    requestId,
    consentVersion: "responder-consent-v1",
    ageConfirmedAt: ctx.clock.now(),
    resumeTokenHash: hashToken(resumeToken),
    createdAt: ctx.clock.now(),
  };
  await ctx.db.insert(responderSessions).values(row);
  return { ...row, resumeToken };
}

export interface ItemSpec {
  code: string;
  polarity: Polarity;
  kind?: Kind;
  stage?: Stage;
  source?: "quick" | "interview";
  specificity?: 0 | 1 | 2;
  confidence?: number;
}

/**
 * A finished response with theme items, ready for pooling. `completedAt` defaults to now.
 * Items with source "interview" get an interview row created for them.
 */
export async function makeResponse(
  ctx: AppContext,
  request: { id: string; userId: string },
  spec: {
    items?: ItemSpec[];
    completedAt?: Date | null;
    turningPointStage?: Stage | null;
    safetyFlag?: boolean;
    minorFlag?: boolean;
    excludedReason?: "safety" | "self_harm" | "minor" | null;
    hasContent?: boolean;
    reportId?: string | null;
  } = {},
) {
  const id = randomUUID();
  const now = ctx.clock.now();
  const completedAt = spec.completedAt === undefined ? now : spec.completedAt;
  const items = spec.items ?? [];
  await ctx.db.insert(responses).values({
    id,
    requestId: request.id,
    userId: request.userId,
    createdAt: completedAt ?? now,
    quickSubmittedAt: items.some((i) => (i.source ?? "quick") === "quick") ? (completedAt ?? now) : null,
    completedAt,
    turningPointStage: spec.turningPointStage ?? null,
    hasContent: spec.hasContent ?? (items.length > 0 || spec.turningPointStage != null),
    safetyFlag: spec.safetyFlag ?? false,
    minorFlag: spec.minorFlag ?? false,
    excludedReason: spec.excludedReason ?? null,
    reportId: spec.reportId ?? null,
  });

  let interviewId: string | null = null;
  if (items.some((i) => i.source === "interview")) {
    interviewId = randomUUID();
    await ctx.db.insert(interviews).values({
      id: interviewId,
      responseId: id,
      requestId: request.id,
      promptVersion: "test",
      context: "single_date" satisfies ResponderContext,
      startedAt: completedAt ?? now,
      endedAt: completedAt ?? now,
      endReason: "completed",
      turns: 6,
      state: {},
      transcriptEnc: null,
      turningPointStage: spec.turningPointStage ?? null,
      extractionStatus: "done",
    });
  }

  for (const item of items) {
    const source = item.source ?? "quick";
    await ctx.db.insert(themeItems).values({
      id: randomUUID(),
      responseId: id,
      interviewId: source === "interview" ? interviewId : null,
      source,
      code: item.code,
      polarity: item.polarity,
      kind: item.kind ?? kindForCode(item.code),
      stage: item.stage ?? "unspecified",
      specificity: item.specificity ?? (source === "quick" ? 1 : 2),
      confidence: item.confidence ?? 1,
      createdAt: completedAt ?? now,
    });
  }
  return { id, interviewId, completedAt };
}

/** Convenience: user + date + link + finished response in one call. */
export async function makeAnsweredLink(
  ctx: AppContext,
  userId: string,
  spec: Parameters<typeof makeResponse>[2] & { linkCreatedAt?: Date } = {},
) {
  const date = await makeDate(ctx, userId, { outcome: "no" });
  const request = await makeRequest(ctx, date, { createdAt: spec.linkCreatedAt });
  const response = await makeResponse(ctx, request, spec);
  return { date, request, response };
}
