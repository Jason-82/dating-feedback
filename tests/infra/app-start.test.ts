import { describe, expect, it } from "vitest";
import { loadConfig } from "@/server/config";
import { createAppContext } from "@/server/context";
import { createMemoryLogger } from "@/server/logger";

describe("starting the app", () => {
  it("logs which step failed and the error's code, never the database address or password", async () => {
    // Port 1 on this machine refuses the connection at once: nothing leaves the machine.
    const config = loadConfig({ APP_ENV: "test", DATABASE_URL: "postgres://app_user_sentinel:pw-sentinel-123@127.0.0.1:1/app" });
    const logger = createMemoryLogger();

    await expect(createAppContext(config, { logger })).rejects.toThrow();

    const failed = logger.entries.filter((entry) => entry.event === "app_start_failed");
    expect(failed).toHaveLength(1);
    // The ORM wraps the driver's error; its code is the cause's.
    const fields = failed[0]!.fields;
    expect(failed[0]!.level).toBe("error");
    expect(fields.step).toBe("database");
    expect(fields.code ?? fields.cause_code).toBe("ECONNREFUSED");
    const logged = JSON.stringify(logger.entries);
    for (const secret of ["pw-sentinel-123", "app_user_sentinel", "127.0.0.1"]) expect(logged).not.toContain(secret);
  });
});
