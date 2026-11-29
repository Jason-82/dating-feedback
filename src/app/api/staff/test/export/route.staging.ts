import { TestExportQuery } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { parseBody } from "@/server/moderation/access-log";
import { buildExportPart } from "@/server/staging/ai/export";

/** Seconds the host gives one part: it reads up to a part's answers or cases, with what was recorded about each. */
export const maxDuration = 60;

/**
 * Test environment, staff: "Download test data (JSON)", one part (`?kind=answers|cases&page=N`) as a
 * file to save. It holds chats and what the AI made of them, so every download goes in the staff
 * access log first, and only the panel's own link (or the address typed in) starts one: another site
 * can't make a signed-in staff member's browser save a part. 404 anywhere else.
 */
export const GET = route(
  "GET /api/staff/test/export",
  async (request, ctx) => {
    const staff = await requireStaff(ctx, request);
    const params = new URL(request.url).searchParams;
    const query = parseBody(TestExportQuery, { kind: params.get("kind"), page: params.get("page") });
    const { filename, file } = await buildExportPart(ctx, staff, query);
    return json(file, { headers: { "Content-Disposition": `attachment; filename="${filename}"` } });
  },
  { stagingOnly: true, refuseOtherSites: true },
);
