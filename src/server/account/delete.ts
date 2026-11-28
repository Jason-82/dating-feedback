import { and, eq, sql } from "drizzle-orm";
import type { AppContext } from "../context";
import { authMagicLinks, dates, interviews, jobs, reports, requests, responses, staffAccessLog, themeItems, users } from "../db/schema";
import { accountDeletedEmail } from "../email/templates";
import { errorFields } from "../logger";

/**
 * DELETE /api/account (spec: Edge cases > Requester deletes their account; acceptance criterion
 * "Deleting an account removes all of that requester's data").
 *
 * One transaction deletes the user row, and foreign keys cascade to everything tied to the account:
 * identities, sessions, dates, links, responder sessions, responses, interviews and transcripts,
 * theme items, reports, the all-time view, the event log, moderation flags and actions, and the
 * self-answering check's signals. Safety reports stay with moderation until they close: their
 * user_id and request_id are set to null. Rate-limit buckets belong to no account (anyone can make
 * one for any address or network, and they hold only keyed hashes); each goes when its window ends.
 *
 * Three kinds of row refer to the account without a foreign key, so they are deleted explicitly in
 * the same transaction:
 * - sign-in links for the account's email (they hold the address itself, and an unused one would
 *   otherwise sign a new account up);
 * - jobs whose payload names the account or one of its dates, reports or interviews;
 * - staff access-log entries about the account or about objects deleted with it. Entries about safety
 *   reports stay, with the cases they audit.
 *
 * The goodbye email goes out after the commit, best-effort: the deletion stands whether or not it
 * can be sent.
 */
export async function deleteAccount(ctx: AppContext, userId: string): Promise<{ deleted: boolean }> {
  if (!UUID_PATTERN.test(userId)) return { deleted: false };
  const email = await ctx.db.transaction((tx) => deleteAccountRows({ db: tx }, userId));
  if (email === null) return { deleted: false };
  ctx.logger.info("account_deleted", { user_id: userId });
  await sendGoodbye(ctx, email);
  return { deleted: true };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Tx = Pick<AppContext, "db">;

/** Returns the account's email (captured before the row goes), or null if there is no such account. */
async function deleteAccountRows(tx: Tx, userId: string): Promise<string | null> {
  const [user] = await tx.db.select({ email: users.email }).from(users).where(eq(users.id, userId)).for("update");
  if (!user) return null;
  // These read the account's dates, reports and interviews, so they run before the cascade.
  await deleteJobsAbout(tx, userId);
  await deleteAccessLogAbout(tx, userId);
  await tx.db
    .delete(authMagicLinks)
    .where(and(eq(authMagicLinks.purpose, "requester"), sql`lower(${authMagicLinks.email}) = lower(${user.email})`));
  await tx.db.delete(users).where(eq(users.id, userId));
  return user.email;
}

/**
 * Queued, running and finished jobs that name the account or something of it (payload keys as
 * documented in jobs/queue.ts). A queued one would only find its row gone, but the payload is a
 * reference to the account all the same.
 */
async function deleteJobsAbout(tx: Tx, userId: string): Promise<void> {
  await tx.db.execute(sql`
    delete from ${jobs}
    where ${jobs.payload}->>'userId' = ${userId}
       or ${jobs.payload}->>'dateId' in (select ${dates.id}::text from ${dates} where ${dates.userId} = ${userId})
       or ${jobs.payload}->>'reportId' in (select ${reports.id}::text from ${reports} where ${reports.userId} = ${userId})
       or ${jobs.payload}->>'interviewId' in (select ${interviews.id}::text ${interviewsOf(userId)})
  `);
}

/**
 * Access-log entries follow their object: entries about the account, its interview transcripts or
 * its theme items go with them. Ids are UUIDs, so matching the object id alone can't touch an entry
 * about anything else; safety reports keep theirs.
 */
async function deleteAccessLogAbout(tx: Tx, userId: string): Promise<void> {
  await tx.db.execute(sql`
    delete from ${staffAccessLog}
    where ${staffAccessLog.objectId} = ${userId}
       or ${staffAccessLog.objectId} in (select ${interviews.id} ${interviewsOf(userId)})
       or ${staffAccessLog.objectId} in (
         select ${themeItems.id} from ${themeItems}
         join ${responses} on ${responses.id} = ${themeItems.responseId}
         where ${responses.userId} = ${userId}
       )
  `);
}

/** FROM clause for every interview on the account's links (an interview belongs to a link, and so to its owner). */
function interviewsOf(userId: string) {
  return sql`from ${interviews} join ${requests} on ${requests.id} = ${interviews.requestId} where ${requests.userId} = ${userId}`;
}

async function sendGoodbye(ctx: AppContext, email: string): Promise<void> {
  try {
    await ctx.email.send(accountDeletedEmail({ to: email, appName: ctx.config.appName }));
  } catch (error) {
    ctx.logger.warn("account_deleted_email_failed", { error_name: errorFields(error).error_name });
  }
}
