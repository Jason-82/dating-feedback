import { randomUUID } from "node:crypto";
import { desc } from "drizzle-orm";
import type { AppConfig } from "../config";
import type { Clock } from "../clock";
import type { AppContext } from "../context";
import type { Db } from "../db/client";
import { testOutbox } from "../db/schema";
import { assertStaging } from "../staging/environment";
import type { EmailSender } from "./types";

/**
 * The test environment's sender (APP_ENV=staging; config refuses it anywhere else): each email is
 * stored in test_outbox instead of being sent, and the test panel lists them. The founder signs up
 * pretend people whose addresses may belong to someone real, so nothing there may reach an inbox.
 *
 * It writes through the app's own connection, outside whatever transaction its caller may hold (the
 * no-reply reminder sends while it holds its date's row lock). On Postgres, which the test environment
 * always runs on, that is just another pooled connection; on embedded PGlite, whose one connection
 * the open transaction holds, it would wait forever, so tests send through it only outside one.
 */
export function createOutboxEmailSender(deps: { config: Pick<AppConfig, "env">; db: Db; clock: Clock }): EmailSender {
  // A second guard beside config's: whatever builds a sender, outside staging this one can't exist.
  if (deps.config.env !== "staging") throw new Error("The email outbox exists only in the test environment (APP_ENV=staging)");
  return {
    async send(message) {
      const id = randomUUID();
      await deps.db
        .insert(testOutbox)
        .values({ id, toAddress: message.to, subject: message.subject, text: message.text, createdAt: deps.clock.now() });
      return { id };
    },
  };
}

export interface OutboxEmail {
  id: string;
  to: string;
  subject: string;
  text: string;
  /** Test time, ISO. */
  sentAt: string;
}

/** The newest emails first, for the test panel. Staging only. */
export async function listOutboxEmails(ctx: Pick<AppContext, "config" | "db">, limit = OUTBOX_PAGE_SIZE): Promise<OutboxEmail[]> {
  assertStaging(ctx);
  const rows = await ctx.db.select().from(testOutbox).orderBy(desc(testOutbox.createdAt), desc(testOutbox.id)).limit(limit);
  return rows.map((row) => ({ id: row.id, to: row.toAddress, subject: row.subject, text: row.text, sentAt: row.createdAt.toISOString() }));
}

/** How many emails the test panel shows. */
export const OUTBOX_PAGE_SIZE = 100;
