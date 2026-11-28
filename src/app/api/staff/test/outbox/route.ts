import { requireStaff } from "@/server/auth";
import { listOutboxEmails } from "@/server/email/outbox";
import { json, route } from "@/server/http";

/** Test environment, staff: the emails it kept instead of sending, newest first. 404 anywhere else. */
export const GET = route(
  "GET /api/staff/test/outbox",
  async (request, ctx) => {
    await requireStaff(ctx, request);
    return json({ emails: await listOutboxEmails(ctx) });
  },
  { stagingOnly: true },
);
